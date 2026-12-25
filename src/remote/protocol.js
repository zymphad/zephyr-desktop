// What Silo's phone app and Zephyr say to each other: small JSON messages,
// each after its length. The phone says which video to play and presses the
// buttons; Zephyr tells it what is on. See docs/remote-control.md.
"use strict";

const VERSION = 2;
const MAX_MESSAGE = 1024 * 1024;
const MAX_CONTROLLERS = 8;
const HELLO_TIMEOUT_MS = 5000;
const PING_MS = 3000;
const MISSED_PONGS = 3;
/** How long a phone is told what went wrong. Its app drops an error when the next state comes. */
const NOTICE_MS = 8000;
const FEATURES = ["multi_controller", "close_reason", "presence", "handoff_approved", "command_receipt_v1"];
const COMMANDS = new Set([
  "play", "pause", "play_pause", "seek", "stop", "select_audio_track", "select_subtitle_track", "set_playback_speed",
  "set_quality", "set_video_gravity", "set_subtitle_sync_ms", "set_volume", "set_muted", "play_next",
]);
const READY_MS = 24 * 60 * 60 * 1000;

// ── Messages ────────────────────────────────────────────────────────────────

function encode(message) {
  const body = Buffer.from(JSON.stringify(message));
  const length = Buffer.alloc(4);
  length.writeUInt32BE(body.length);
  return Buffer.concat([length, body]);
}

/** Collects received bytes and gives back the complete messages. Throws when they make no sense. */
class Decoder {
  constructor() {
    this.parts = [];
    this.size = 0;
  }
  push(data) {
    this.parts.push(data);
    this.size += data.length;
    const messages = [];
    while (this.size >= 4) {
      if (this.parts[0].length < 4) this.parts = [Buffer.concat(this.parts)];
      const length = this.parts[0].readUInt32BE(0);
      if (length > MAX_MESSAGE) throw new Error("message too long");
      if (this.size < 4 + length) break;
      const all = Buffer.concat(this.parts);
      messages.push(JSON.parse(all.toString("utf8", 4, 4 + length)));
      this.parts = [all.subarray(4 + length)];
      this.size -= 4 + length;
    }
    return messages;
  }
}

// ── Servers ─────────────────────────────────────────────────────────────────

/** Silo's apps name a server by its address, in base64. */
function serverKey(url) {
  return Buffer.from(canonicalUrl(url)).toString("base64url");
}

function canonicalUrl(url) {
  const { origin, pathname } = new URL(url);
  return `${origin}${pathname}`.replace(/\/+$/, "");
}

/** Whether a phone's message is about the server Zephyr is on, whichever address each of them uses. */
function sameServer({ serverId, serverIdentity }, own) {
  if (serverIdentity && own.serverIdentity) return serverIdentity === own.serverIdentity;
  if (!serverId) return false;
  try {
    return canonicalUrl(Buffer.from(serverId, "base64url").toString()) === canonicalUrl(own.serverUrl);
  } catch {
    return false;
  }
}

/** Whether the phone uses the profile that Zephyr is signed in with. */
function sameProfile(offer, own) {
  if (offer.profileId !== own.profileId) return false;
  if (offer.userId && own.userId) return String(offer.userId) === String(own.userId);
  return own.profileId !== "default"; // every old account has a profile with that id
}

// ── State ───────────────────────────────────────────────────────────────────

/** What a phone shows while nothing plays. Every field has to be there, except the null ones. */
const IDLE = {
  contentId: null, sessionId: null, title: "Ready", isPlaying: false, isLoading: false, isBuffering: false, currentTime: 0, duration: 0,
  audioTracks: [], subtitleTracks: [], selectedAudioTrackId: null, selectedSubtitleTrackId: null, qualityOptions: [], activeQualityId: "auto",
  isQualitySwitching: false, playbackSpeed: 1, videoGravity: "fit", hdrEnabled: false, supportsVideoGravity: false, supportsHDRToggle: false,
  supportsSubtitleDelay: false, supportsSubtitlePosition: false, volume: 1, isMuted: false, hasNextEpisode: false,
};

// ── Controllers ─────────────────────────────────────────────────────────────

/** Lets through a burst of commands, but not a flood. */
class Budget {
  constructor() {
    this.left = 40;
    this.at = Date.now();
  }
  take() {
    const now = Date.now();
    this.left = Math.min(40, this.left + ((now - this.at) / 1000) * 20);
    this.at = now;
    if (this.left < 1) return false;
    this.left -= 1;
    return true;
  }
}

/** One connected phone. */
class Controller {
  constructor(channel, group) {
    this.channel = channel;
    this.group = group;
    this.decoder = new Decoder();
    this.budget = new Budget();
    this.receipts = new Map();
    this.hello = null;
    this.authorized = false;
    this.ready = null; // the profile this phone was let in with
    this.guest = null; // its own session, when that isn't Zephyr's profile
    this.borrowing = null; // while that is being made
    this.notice = null;
    this.pings = 0;
    this.revision = 0;
    this.closed = false;
    this.queue = Promise.resolve();
    channel.on("data", (data) => this.receive(data));
    channel.on("close", () => this.gone());
    this.helloTimer = setTimeout(() => this.close("timeout"), HELLO_TIMEOUT_MS);
    this.pingTimer = setInterval(() => {
      if (!this.hello) return;
      if (this.pings >= MISSED_PONGS) return this.close("timeout");
      this.pings++;
      this.send("ping");
    }, PING_MS);
  }

  supports(feature) {
    return Array.isArray(this.hello?.features) && this.hello.features.includes(feature);
  }

  send(type, payload, key = type.replace(/_(\w)/g, (_m, c) => c.toUpperCase())) {
    if (!this.closed) this.channel.write(encode({ type, v: VERSION, ...(payload && { [key]: payload }) }));
  }

  error(code, message) {
    this.send("error", { code, message });
  }

  /** An error about something the viewer asked for. */
  refuse(code, message) {
    this.error(code, message);
    this.explain(message);
  }

  explain(message) {
    this.notice = { message, until: Date.now() + NOTICE_MS };
    this.sendState(this.group.state);
  }

  close(reason) {
    if (this.closed) return;
    this.send("close", reason && this.supports("close_reason") ? { reason } : undefined);
    this.gone();
    this.channel.end();
  }

  gone() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.helloTimer);
    clearInterval(this.pingTimer);
    this.borrowing?.cancel();
    this.group.remove(this);
    this.release();
  }

  receive(data) {
    let messages;
    try {
      messages = this.decoder.push(data);
    } catch {
      return this.close();
    }
    for (const message of messages) {
      if (message?.type === "ping") this.send("pong");
      else if (message?.type === "pong") this.pings = 0;
      else if (message?.type === "close") return this.close();
      // One at a time: a launch must not overtake the offer before it.
      else this.queue = this.queue.then(() => !this.closed && this.handle(message)).catch((err) => this.group.log("a phone's message failed:", err.message));
    }
  }

  async handle(message) {
    if (!this.hello) return message?.type === "hello" && message.hello ? this.onHello(message.hello) : undefined;
    switch (message?.type) {
      case "hello":
        return message.hello && this.onHello(message.hello);
      case "handoff_offer":
        return message.handoffOffer && this.onOffer(message.handoffOffer);
      case "handoff_approved":
        return this.borrowing?.requestId === message.handoffApproved?.requestId && this.borrowing?.approve();
      case "handoff_cancel":
        return this.borrowing?.requestId === message.handoffCancel?.requestId && this.borrowing?.cancel();
      case "launch":
        return message.launch && this.onLaunch(message.launch);
      case "control":
        return message.control && this.onControl(message.control);
    }
  }

  async onHello(hello) {
    clearTimeout(this.helloTimer);
    this.hello = hello;
    if (hello.role !== "phone" || !hello.supportedVersions?.includes(VERSION)) {
      this.error("version_unsupported", "Update the Silo app to control Zephyr.");
      return this.close("unauthorized");
    }
    this.group.replaced(this);
    await this.authorize();
    if (!this.authorized) this.error("server_mismatch", "Zephyr is connected to a different Silo server.");
  }

  /** Decided again whenever Zephyr's own server or profile changes. */
  async authorize() {
    const own = await this.group.host.identity();
    if (this.closed || !this.hello) return;
    this.authorized = !!own && sameServer(this.hello, own);
    if (this.ready && (!this.authorized || (!this.guest && (own.profileId !== this.ready.profileId || own.userId !== this.ready.userId)))) this.ready = null;
    if (!this.authorized) this.release();
    if (this.authorized) this.sendState(this.group.state);
  }

  async onOffer(offer) {
    const own = await this.group.host.identity();
    const cancel = (message) => {
      this.send("handoff_cancel", { requestId: offer.requestId, reason: "handoff_failed", message });
      this.explain(message);
    };
    this.borrowing?.cancel();
    this.borrowing = null;
    this.ready = null;
    this.notice = null;
    if (!own) return cancel("Zephyr isn't signed in. Sign in and choose a profile there first.");
    if (!sameServer(offer, own)) return cancel(`Zephyr is connected to a different Silo server, ${own.serverName}.`);
    this.authorized = true;
    const agree = (reused, expiresAt) => {
      this.ready = { profileId: offer.profileId, userId: own.userId };
      this.send("handoff_ready", {
        requestId: offer.requestId, serverId: offer.serverId, profileId: offer.profileId,
        sessionExpiresAt: new Date(expiresAt).toISOString(), reused,
      });
    };
    if (sameProfile(offer, own)) {
      this.release();
      return agree(true, Date.now() + READY_MS);
    }
    if (this.guest?.usable && this.guest.profileId === offer.profileId && this.guest.userId === offer.userId) return agree(true, this.guest.expiresAt);
    // Not waited for here, because the phone's approval comes as another message.
    this.borrow(offer, own).then(
      (guest) => guest && agree(false, guest.expiresAt),
      (err) => !this.closed && cancel(err.message),
    );
  }

  /** Gets a session for the phone's profile. Null when the phone has moved on. */
  async borrow(offer, own) {
    const abort = new AbortController();
    const mine = { requestId: offer.requestId, cancel: () => abort.abort() };
    const approved = new Promise((resolve) => {
      mine.approve = resolve;
    });
    this.borrowing = mine;
    try {
      const guest = await this.group.host.borrow(offer, {
        deviceName: own.deviceName, approved, signal: abort.signal,
        challenge: (challenge) => this.send("handoff_challenge", { requestId: offer.requestId, ...challenge }),
      });
      if (abort.signal.aborted) {
        this.group.host.release(guest);
        return null;
      }
      this.release();
      guest.userId = offer.userId;
      this.guest = guest;
      return guest;
    } catch (err) {
      if (abort.signal.aborted) return null;
      throw err;
    } finally {
      if (this.borrowing === mine) this.borrowing = null;
    }
  }

  release() {
    if (this.guest) this.group.host.release(this.guest);
    this.guest = null;
  }

  async onLaunch({ serverId, playback }) {
    // Zephyr's profile can have changed since the offer.
    await this.authorize();
    this.notice = null;
    if (!this.authorized) return this.error("unauthorized", "Zephyr is connected to a different Silo server.");
    if (!this.ready || (this.guest && !this.guest.usable)) return this.refuse("handoff_required", "Zephyr's profile has changed. Try again.");
    if (typeof playback?.contentId !== "string" || !playback.contentId) return this.refuse("launch_failed", "Zephyr couldn't tell what to play.");
    try {
      await this.group.host.launch(playback, this.guest);
    } catch (err) {
      this.group.log("couldn't play what a phone asked for:", err.message);
      this.refuse(err.code === "launch_pending" ? "launch_pending" : "launch_failed", err.message);
    }
  }

  async onControl(command) {
    const id = typeof command.commandId === "string" && this.supports("command_receipt_v1") ? command.commandId : null;
    if (id && id.length > 64) return;
    if (id && this.receipts.has(id)) return this.send("command_receipt", this.receipts.get(id));
    const answer = (code) => {
      if (!id) return code && code !== "rate_limited" ? this.error(code, "Zephyr couldn't do that.") : undefined;
      const receipt = { commandId: id, accepted: !code, ...(code && { code }) };
      this.receipts.set(id, receipt);
      if (this.receipts.size > 128) this.receipts.delete(this.receipts.keys().next().value);
      this.send("command_receipt", receipt);
    };
    if (!this.budget.take()) return answer("rate_limited");
    if (!this.authorized) return this.error("unauthorized", "Zephyr is connected to a different Silo server.");
    const { state } = this.group;
    if (!state.contentId) return answer("player_not_ready");
    if (!COMMANDS.has(command.name) || (command.sessionId && state.sessionId && command.sessionId !== state.sessionId)) {
      return answer("command_failed");
    }
    answer(await this.group.host.control(command).catch(() => "command_failed"));
  }

  sendState(state) {
    if (!this.authorized || this.closed) return;
    const told = { ...state };
    if (this.notice && Date.now() < this.notice.until) told.error ??= this.notice.message;
    if (this.supports("command_receipt_v1")) told.revision = ++this.revision;
    this.send("state", told);
  }
}

/**
 * The phones that are connected. `host` is Zephyr:
 *   identity()        the server, user and profile in use, or null
 *   borrow(offer, …)  gets a session for the phone's own profile (guest.js)
 *   release(guest)    the phone no longer needs it
 *   launch(playback, guest)  plays a video; throws with a message for the viewer
 *   control(command)  does what a button says; an error code when it can't
 */
class Controllers {
  constructor(host, { log = () => {}, onChange = () => {} } = {}) {
    Object.assign(this, { host, log, onChange });
    this.all = new Set();
    this.state = IDLE;
  }

  get authorized() {
    return [...this.all].filter((c) => c.authorized);
  }

  /** `channel` is the encrypted connection, once it is ready. */
  async add(channel) {
    const own = await this.host.identity();
    if (channel.closed) return;
    if (!own) return channel.end();
    if (this.all.size >= MAX_CONTROLLERS) {
      const [idle] = [...this.all].filter((c) => !c.hello || !c.authorized);
      if (!idle) {
        channel.write(encode({ type: "error", v: VERSION, error: { code: "too_many_controllers", message: "Too many phones are connected to Zephyr." } }));
        return channel.end();
      }
      idle.close("too_many_controllers");
    }
    const controller = new Controller(channel, this);
    this.all.add(controller);
    controller.send("hello", {
      role: "tv", deviceName: own.deviceName, deviceId: own.deviceId, serverId: serverKey(own.serverUrl), serverName: own.serverName,
      serverIdentity: own.serverIdentity, supportedVersions: [VERSION], features: FEATURES,
    });
    this.onChange();
  }

  remove(controller) {
    if (this.all.delete(controller)) this.onChange();
  }

  /** A phone that connects again has given up its older connection. */
  replaced(newer) {
    for (const c of [...this.all]) if (c !== newer && c.hello && c.hello.deviceId === newer.hello.deviceId) c.close("replaced");
    this.onChange();
  }

  update(state) {
    this.state = { ...IDLE, ...state };
    for (const c of this.all) c.sendState(this.state);
  }

  async authorize() {
    for (const c of [...this.all]) {
      const before = c.authorized;
      await c.authorize();
      if (before && !c.authorized) c.error("server_mismatch", "Zephyr has moved to a different Silo server.");
    }
  }

  explain(message) {
    this.log(message);
    for (const c of this.authorized) c.explain(message);
  }

  close(reason) {
    for (const c of [...this.all]) c.close(reason);
  }
}

module.exports = { Controllers, Decoder, encode, serverKey, sameServer, sameProfile, IDLE };
