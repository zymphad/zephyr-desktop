// Lets the Silo app on a phone control Zephyr, as it controls Silo's TV apps.
//
// Off until it is turned on in Silo's admin panel (src/preload.js). While on,
// and while someone is signed in, Zephyr announces itself on the home network
// (mdns.js) and phones connect over an encrypted channel (tls.js). The phone
// has to use the same server (protocol.js), and plays with its own profile
// (guest.js); mpv/player.js then plays what it asks for. See docs/remote-control.md.
"use strict";

const { ipcMain } = require("electron");
const crypto = require("node:crypto");
const net = require("node:net");
const os = require("node:os");
const { Advertiser } = require("./mdns");
const { PskTlsSession } = require("./tls");
const { Guest } = require("./guest");
const { Controllers, serverKey } = require("./protocol");

const SERVICE = "_silocast._tcp";
/** Every Silo app has this key. It hides the messages, but lets anyone on the network connect. */
const KEY = { identity: "silo-cast", key: "silo-cast-v1" };
/** Always the same one if it is free, so that a firewall can let it through. */
const PORT = 47815;
const STATE_MS = 500;
const IDENTITY_MS = 5000;
const MAX_SOCKETS = 32;
/** Silo's player reports the position once more when it is left. */
const LAST_REPORT_MS = 5000;

const defaultName = () => `Zephyr (${os.hostname().split(".")[0]})`;
const cleanName = (name) => String(name ?? "").replace(/\p{Cc}/gu, " ").replace(/\s+/g, " ").trim().slice(0, 40);
/** One label of a DNS name holds 63 bytes. */
const shorten = (text, bytes) => {
  let short = text;
  while (Buffer.byteLength(short) > bytes) short = [...short].slice(0, -1).join("");
  return short;
};

// Runs in Silo's page: who is signed in, from its React components.
const WHO = `(() => {
  const root = [...document.querySelectorAll("body > *")].find((e) => Object.keys(e).some((k) => k.startsWith("__reactContainer$")));
  const container = root && root[Object.keys(root).find((k) => k.startsWith("__reactContainer$"))];
  const stack = [container?.stateNode?.current];
  while (stack.length) {
    const fiber = stack.pop();
    if (!fiber) continue;
    const value = fiber.memoizedProps?.value;
    if (typeof value?.selectProfile === "function" && "user" in value && "profile" in value) {
      if (!value.user || !value.profile) return null;
      return { userId: String(value.user.id), profileId: String(value.profile.id), profileName: String(value.profile.name || "") };
    }
    stack.push(fiber.sibling, fiber.child);
  }
  return null;
})()`;

function register({ store, getMainWindow, getServer, player }) {
  const settings = () => store.get("remoteControl");
  const advertiser = new Advertiser();
  let listener = null;
  let port = null;
  let problem = null;
  let sockets = new Set();
  let timers = [];
  let who = null;
  let announced = null;
  let launching = false;

  const name = () => cleanName(settings().name) || defaultName();

  // ── Who is signed in ──────────────────────────────────────────────────────

  async function readWho() {
    const main = getMainWindow();
    const server = getServer();
    if (!main || main.isDestroyed() || !server || !player.enabled()) return null;
    if (new URL(main.webContents.getURL() || "about:blank").origin !== new URL(server.url).origin) return null;
    let timer;
    const late = new Promise((resolve) => {
      timer = setTimeout(resolve, 2000, undefined);
    });
    const found = await Promise.race([main.webContents.executeJavaScript(WHO).catch(() => null), late]);
    clearTimeout(timer);
    // A busy page isn't a signed-out one.
    if (found === undefined) return who?.server === server ? who : null;
    return found && { ...found, server };
  }

  async function identity() {
    who = await readWho();
    if (!who) return null;
    return {
      deviceId: settings().id, deviceName: name(), serverUrl: who.server.url, serverName: who.server.name || new URL(who.server.url).host,
      serverIdentity: who.server.id, userId: who.userId, profileId: who.profileId, profileName: who.profileName,
    };
  }

  // ── What a phone can do ───────────────────────────────────────────────────

  const guests = new Map(); // every guest session, and whether a phone still needs it

  async function borrow(offer, options) {
    const guest = new Guest(getServer(), offer);
    try {
      await guest.signIn(options);
    } catch (err) {
      guest.end();
      throw err;
    }
    guests.set(guest, true);
    return guest;
  }

  /** The video goes on when the phone leaves, so its session has to as well. */
  function endUnused() {
    for (const [guest, needed] of guests) {
      if (needed || launching || player.remote.guest() === guest) continue;
      guests.delete(guest);
      setTimeout(() => guest.end(), LAST_REPORT_MS);
    }
  }

  function release(guest) {
    guests.set(guest, false);
    endUnused();
  }

  async function launch(playback, guest) {
    if (launching) throw Object.assign(new Error("Zephyr is already starting a video."), { code: "launch_pending" });
    launching = true;
    try {
      const query = new URLSearchParams();
      const add = (key, value) => Number.isInteger(value) && value > 0 && query.set(key, value);
      add("fileId", playback.fileId);
      add("libraryId", playback.libraryId);
      if (playback.startFromBeginning) query.set("restart", "1");
      const path = `/watch/${encodeURIComponent(playback.contentId)}`;
      const href = query.size ? `${path}?${query}` : path;
      const state = {};
      if (playback.audioTrackIndex >= 0) state.audioTrackIndex = playback.audioTrackIndex;
      if (playback.subtitleTrackIndex < 0) state.prePlaySubtitleMode = "off";
      if (playback.pinsVersion) state.versionPicked = true;
      controllers.update({ contentId: playback.contentId, title: "Loading", isLoading: true });
      await player.remote.play({
        href,
        state,
        guest,
        start: { path, resume: playback.startFromBeginning ? 0 : playback.resumePosition || 0, subtitle: playback.subtitleTrackIndex ?? null },
      });
    } finally {
      launching = false;
      await tellState();
    }
  }

  const controllers = new Controllers(
    { identity, borrow, release, launch, control: (command) => player.remote.control(command).finally(() => setTimeout(tellState, 100)) },
    { log: (...parts) => console.warn("[zephyr] remote control:", ...parts), onChange: tellAdmin },
  );

  player.remote.onProblem((message) => controllers.explain(message));

  let telling = false;
  async function tellState() {
    if (telling || launching) return;
    telling = true;
    try {
      if (controllers.authorized.length) {
        const state = await player.remote.state();
        if (!launching) controllers.update(state || {});
      }
      announce();
      endUnused();
    } finally {
      telling = false;
    }
  }

  // ── On and off ────────────────────────────────────────────────────────────

  function announce() {
    if (!listener || !port || !who) {
      if (announced) advertiser.stop();
      announced = null;
      return;
    }
    const { server } = who;
    const id = settings().id;
    const service = {
      type: SERVICE,
      // Two computers can have the same name; what phones show is in the text.
      instance: `${shorten(name().replace(/\./g, " "), 54)} ${id.slice(0, 8)}`,
      host: `zephyr-${id.slice(0, 12)}`,
      port,
      txt: {
        v: "2", name: name(), id, server: serverKey(server.url), serverName: shorten(server.name || "", 200), serverIdentity: server.id,
        playing: player.isPlaying() ? "1" : "0",
      },
    };
    const text = JSON.stringify(service);
    if (text === announced) return;
    if (announced && JSON.parse(announced).instance !== service.instance) advertiser.stop();
    announced = text;
    advertiser.announce(service);
  }

  async function checkIdentity() {
    const before = JSON.stringify(who);
    await identity();
    if (JSON.stringify(who) === before) return;
    announce();
    if (!who) controllers.close("unauthorized");
    else await controllers.authorize();
    tellAdmin();
  }

  function listen(wanted) {
    const server = net.createServer((socket) => {
      if (sockets.size >= MAX_SOCKETS) return void socket.destroy();
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      socket.setNoDelay(true);
      const channel = new PskTlsSession(socket, KEY);
      channel.on("secure", () => controllers.add(channel).catch((err) => {
        console.warn("[zephyr] couldn't answer a phone:", err.message);
        channel.destroy();
      }));
      channel.on("close", () => {});
    });
    listener = server;
    server.on("error", (err) => {
      if (listener !== server) return;
      if (err.code === "EADDRINUSE" && wanted) return listen(0);
      problem = err.message;
      stop();
      tellAdmin();
    });
    server.listen(wanted, () => {
      if (listener !== server) return;
      ({ port } = server.address());
      checkIdentity().then(announce);
      tellAdmin();
    });
  }

  function start() {
    if (listener) return;
    problem = null;
    if (!settings().id) store.set("remoteControl", { ...settings(), id: crypto.randomUUID() });
    listen(PORT);
    const failed = (err) => console.warn("[zephyr] remote control:", err.message);
    timers = [setInterval(() => tellState().catch(failed), STATE_MS), setInterval(() => checkIdentity().catch(failed), IDENTITY_MS)];
  }

  function stop() {
    for (const timer of timers) clearInterval(timer);
    timers = [];
    controllers.close("tv_disconnected");
    if (announced) advertiser.stop();
    announced = null;
    listener?.close();
    listener = null;
    port = null;
    who = null;
    if (guests.size) player.remote.leaveGuest();
    for (const guest of guests.keys()) setTimeout(() => guest.end(), LAST_REPORT_MS);
    guests.clear();
    // Phones get a moment to hear the goodbye.
    const open = sockets;
    sockets = new Set();
    setTimeout(() => open.forEach((socket) => socket.destroy()), 1000).unref();
  }

  // ── The page in Silo's admin panel ────────────────────────────────────────

  const report = () => ({
    enabled: settings().enabled,
    name: name(),
    defaultName: defaultName(),
    usable: player.enabled(),
    problem,
    port: port || PORT,
    usualPort: PORT,
    ready: !!announced,
    phones: controllers.authorized.map((c) => cleanName(c.hello.deviceName) || "A phone"),
  });

  function tellAdmin() {
    const main = getMainWindow();
    if (main && !main.isDestroyed()) main.webContents.send("remote:status", report());
  }

  const fromAdmin = (event) => event.senderFrame === getMainWindow()?.webContents.mainFrame;
  ipcMain.handle("remote:status", (event) => (fromAdmin(event) ? report() : null));
  ipcMain.handle("remote:save", (event, change) => {
    if (!fromAdmin(event) || !change || typeof change !== "object") return null;
    const next = { ...settings() };
    if (typeof change.enabled === "boolean") next.enabled = change.enabled;
    if (typeof change.name === "string") next.name = cleanName(change.name) || null;
    const renamed = next.name !== settings().name;
    store.set("remoteControl", next);
    if (!next.enabled) {
      stop();
      problem = null;
    } else {
      start();
      if (renamed) announce();
    }
    return report();
  });

  if (settings().enabled) start();
  return { stop };
}

module.exports = { register };
