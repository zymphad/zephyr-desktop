// Zephyr: a Silo client for Linux, a dedicated desktop player for Silo media
// servers. Zephyr is an independent project, not made by the Silo team.
//
// The window hosts the server's own web client (library, player, readers), so
// every feature the server ships works here. This process adds what a browser
// tab cannot: a saved server list, a tray icon, media keys over MPRIS, keeping
// the screen awake while something plays, VA-API video decoding and a
// distraction-free dark window.
"use strict";

const {
  app,
  BrowserWindow,
  Menu,
  Tray,
  ipcMain,
  nativeImage,
  nativeTheme,
  net,
  powerSaveBlocker,
  shell,
  session,
  dialog,
} = require("electron");
const path = require("node:path");
const { Store } = require("./store");
const fileManager = require("./filemanager");
const mpvPlayer = require("./mpv/player");
const remoteReceiver = require("./remote/receiver");
const textSizeSetting = require("./textsize");

const APP_ID = "io.github.zymphad.Zephyr";
const APP_NAME = "Zephyr";
// npm allows three numbers only, so 0.3.4.1 is 0.3.4-1 in package.json.
const VERSION = app.getVersion().replace(/-(\d+)$/, ".$1");
const BG = "#141417"; // matches the Silo web client's dark page colour, so nothing flashes white.
const ICON_PATH = path.join(__dirname, "..", "assets", "silo", "icon-256.png");
const CONNECT_PAGE = path.join(__dirname, "connect", "index.html");
const ABOUT_PAGE = path.join(__dirname, "about", "about.html");

app.setName(APP_NAME);
const store = new Store(app.getPath("userData"));

// ── Chromium switches (must be set before "ready") ─────────────────────────
nativeTheme.themeSource = "dark";
app.commandLine.appendSwitch("autoplay-policy", "no-user-gesture-required");
app.commandLine.appendSwitch("ozone-platform-hint", "auto");
app.commandLine.appendSwitch("enable-wayland-ime");
const features = ["MediaSessionService", "HardwareMediaKeyHandling", "WaylandWindowDecorations"];
// Decode video on the CPU unless asked otherwise. Forcing VA-API on, which
// Zephyr did up to 0.2.3, can play sound with no picture on some GPUs and
// drivers without reporting any error to Silo's player.
if (store.get("hardwareVideo")) {
  features.push("AcceleratedVideoDecodeLinuxGL", "VaapiVideoDecoder", "VaapiVideoDecodeLinuxGL");
} else {
  app.commandLine.appendSwitch("disable-accelerated-video-decode");
}
app.commandLine.appendSwitch("enable-features", features.join(","));

// One window, one tray icon: a second launch focuses the first.
if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}

/** @type {BrowserWindow | null} */
let win = null;
/** @type {Tray | null} */
let tray = null;
let quitting = false;
let currentServer = null;
let wakeLock = null;
/** @type {{ open: () => void, close: () => void, toggle: () => void } | null} */
let files = null;
/** @type {{ enabled: () => boolean, available: () => boolean, isPlaying: () => boolean, stop: () => void } | null} */
let player = null;
/** @type {{ stop: () => void } | null} */
let remote = null;
/** @type {ReturnType<typeof textSizeSetting.register> | null} */
let textSize = null;

// ── Server address handling ────────────────────────────────────────────────

function normalizeUrl(input) {
  let text = String(input || "").trim();
  if (!text) throw new Error("Enter your Silo server address.");
  const hasScheme = /^https?:\/\//i.test(text);
  if (!hasScheme) text = `https://${text}`;
  const url = new URL(text);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Only http and https addresses are supported.");
  }
  url.hash = "";
  url.search = "";
  const base = `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
  return { base, guessedScheme: !hasScheme };
}

async function fetchIdentity(base) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await net.fetch(`${base}/api/v2/system/identity`, {
      signal: controller.signal,
      headers: { Accept: "application/json" },
    });
    if (!res.ok) throw new Error(`The server answered ${res.status}.`);
    const body = await res.json();
    if (!body || typeof body.server_id !== "string") {
      throw new Error("That address answered, but it does not look like a Silo server.");
    }
    return body.server_id;
  } finally {
    clearTimeout(timer);
  }
}

/** Resolve what the person typed to a reachable Silo server. */
async function probeServer(input) {
  const { base, guessedScheme } = normalizeUrl(input);
  try {
    return { url: base, id: await fetchIdentity(base) };
  } catch (err) {
    // "silo.lan:8080" typed without a scheme: try plain http before giving up.
    if (guessedScheme) {
      const httpBase = base.replace(/^https:/, "http:");
      try {
        return { url: httpBase, id: await fetchIdentity(httpBase) };
      } catch {
        // fall through to the first error, which is the more useful one
      }
    }
    if (err && err.name === "AbortError") throw new Error("The server did not answer in time.");
    throw new Error(err && err.message ? err.message : "Could not reach that address.");
  }
}

// ── Window ─────────────────────────────────────────────────────────────────

function createWindow() {
  const state = store.get("window");
  win = new BrowserWindow({
    width: state.width,
    height: state.height,
    x: state.x,
    y: state.y,
    minWidth: 720,
    minHeight: 480,
    title: APP_NAME,
    icon: ICON_PATH,
    backgroundColor: BG,
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: false,
      backgroundThrottling: false, // keep audio-only playback smooth when hidden
    },
  });
  if (state.maximized) win.maximize();

  win.once("ready-to-show", () => {
    if (!store.get("startHidden") || !tray) win.show();
  });

  const remember = () => {
    if (!win || win.isDestroyed() || win.isFullScreen()) return;
    const maximized = win.isMaximized();
    const bounds = maximized ? store.get("window") : { ...store.get("window"), ...win.getNormalBounds() };
    store.set("window", { ...bounds, maximized });
  };
  win.on("resize", debounce(remember, 500));
  win.on("move", debounce(remember, 500));

  win.on("close", (event) => {
    remember();
    if (!quitting && tray && store.get("closeToTray")) {
      event.preventDefault();
      win.hide();
      updateTrayMenu();
    }
  });
  win.on("closed", () => {
    win = null;
  });
  win.on("show", updateTrayMenu);
  win.on("hide", updateTrayMenu);

  wireWebContents(win.webContents);
  textSize.follow(win.webContents);

  const last = store.lastServer();
  if (last) openServer(last);
  else showConnect();
}

function wireWebContents(wc) {
  // Electron already adds "Zephyr/<version>" to the User-Agent, which is
  // how this app is named in Silo's list of signed-in sessions.

  // Keep the display awake while video or audio plays.
  wc.on("media-started-playing", () => {
    if (wakeLock === null || !powerSaveBlocker.isStarted(wakeLock)) {
      wakeLock = powerSaveBlocker.start("prevent-display-sleep");
    }
  });
  wc.on("media-paused", releaseWakeLock);

  wc.on("page-title-updated", (event, title) => {
    event.preventDefault();
    const clean = title && title !== "Silo" ? `${title} — ${APP_NAME}` : APP_NAME;
    win?.setTitle(clean);
  });

  // Links that leave the server (docs, TMDB pages, trailers) open in the browser.
  wc.setWindowOpenHandler(({ url }) => {
    if (currentServer && sameOrigin(url, currentServer.url)) {
      return {
        action: "allow",
        overrideBrowserWindowOptions: { backgroundColor: BG, autoHideMenuBar: true, icon: ICON_PATH },
      };
    }
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: "deny" };
  });

  // In-window navigation is allowed (sign-in providers redirect away and back),
  // but never to non-web schemes.
  wc.on("will-navigate", (event, url) => {
    if (!/^(https?|file):/i.test(url)) event.preventDefault();
  });

  wc.on("did-fail-load", (_e, code, desc, url, isMainFrame) => {
    if (!isMainFrame || code === -3 /* ERR_ABORTED */) return;
    if (url.startsWith("file:")) return;
    showConnect(`Could not open ${currentServer ? currentServer.url : url}: ${desc}`);
  });

  let lastCrash = -Infinity;
  wc.on("render-process-gone", (_e, details) => {
    if (details.reason === "clean-exit") return;
    console.error(`[zephyr] page stopped: ${details.reason} (${details.exitCode})`);
    // Open the same page again. Ask only when it keeps stopping.
    const now = Date.now();
    const again = now - lastCrash < 60_000;
    lastCrash = now;
    if (!again) return wc.reload();
    const choice = dialog.showMessageBoxSync(win, {
      type: "error",
      title: APP_NAME,
      message: "The player stopped unexpectedly.",
      detail: `Reason: ${details.reason}`,
      buttons: ["Reload", "Quit"],
      defaultId: 0,
    });
    if (choice === 0) wc.reload();
    else quit();
  });
}

function releaseWakeLock() {
  if (wakeLock !== null && powerSaveBlocker.isStarted(wakeLock)) powerSaveBlocker.stop(wakeLock);
  wakeLock = null;
}

function openServer(server) {
  currentServer = server;
  store.upsertServer(server);
  updateTrayMenu();
  win.loadURL(`${server.url}/`);
}

function showConnect(error) {
  currentServer = null;
  releaseWakeLock();
  updateTrayMenu();
  win.loadFile(CONNECT_PAGE, error ? { query: { error } } : undefined);
}

function showWindow() {
  if (!win) createWindow();
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function toggleWindow() {
  if (!win) return createWindow();
  if (win.isVisible() && win.isFocused()) win.hide();
  else showWindow();
}

let aboutWin = null;
function showAbout() {
  if (aboutWin) return aboutWin.focus();
  aboutWin = new BrowserWindow({
    width: Math.round(440 * textSize.factor()),
    height: Math.round(520 * textSize.factor()),
    resizable: false,
    minimizable: false,
    maximizable: false,
    title: `About ${APP_NAME}`,
    icon: ICON_PATH,
    backgroundColor: BG,
    autoHideMenuBar: true,
    parent: win || undefined,
    webPreferences: { preload: path.join(__dirname, "preload.js"), contextIsolation: true, sandbox: true },
  });
  aboutWin.setMenu(null);
  textSize.follow(aboutWin.webContents);
  aboutWin.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: "deny" };
  });
  aboutWin.loadFile(ABOUT_PAGE);
  aboutWin.on("closed", () => {
    aboutWin = null;
  });
}

function quit() {
  quitting = true;
  app.quit();
}

// ── Tray and menus ─────────────────────────────────────────────────────────

function createTray() {
  try {
    const image = nativeImage.createFromPath(ICON_PATH).resize({ width: 64, height: 64, quality: "best" });
    tray = new Tray(image);
    tray.setToolTip(APP_NAME);
    tray.on("click", toggleWindow);
    updateTrayMenu();
  } catch (err) {
    // No StatusNotifier host (some minimal desktops): run without a tray.
    console.warn("[zephyr] tray unavailable:", err.message);
    tray = null;
  }
}

function serverSubmenu() {
  const servers = store.get("servers");
  const items = servers.map((s) => ({
    label: s.name || s.url,
    type: "radio",
    checked: currentServer?.id === s.id,
    click: () => {
      showWindow();
      openServer(s);
    },
  }));
  if (items.length) items.push({ type: "separator" });
  items.push({
    label: "Add or Manage Servers…",
    accelerator: "CmdOrCtrl+Shift+S",
    click: () => {
      showWindow();
      showConnect();
    },
  });
  return items;
}

function updateTrayMenu() {
  if (!tray) return;
  const visible = !!win && win.isVisible();
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: visible ? "Hide Zephyr" : "Show Zephyr", click: toggleWindow },
      { type: "separator" },
      { label: "Servers", submenu: serverSubmenu() },
      {
        label: "Close to Tray",
        type: "checkbox",
        checked: !!store.get("closeToTray"),
        click: (item) => store.set("closeToTray", item.checked),
      },
      { type: "separator" },
      { label: "File Manager", click: () => files?.open() },
      { label: "About Zephyr", click: showAbout },
      { label: "Quit", click: quit },
    ]),
  );
  buildAppMenu();
}

function buildAppMenu() {
  const focused = () => BrowserWindow.getFocusedWindow() || win;
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      {
        label: "&File",
        submenu: [
          { label: "Servers", submenu: serverSubmenu() },
          {
            label: "Open Current Page in Browser",
            enabled: !!currentServer,
            click: () => {
              const url = win?.webContents.getURL();
              if (url && /^https?:/.test(url)) shell.openExternal(url);
            },
          },
          { label: "File Manager", accelerator: "CmdOrCtrl+Shift+F", click: () => files?.toggle() },
          { type: "separator" },
          { label: "Close Window", accelerator: "CmdOrCtrl+W", click: () => focused()?.close() },
          { label: "Quit", accelerator: "CmdOrCtrl+Q", click: quit },
        ],
      },
      {
        label: "&View",
        submenu: [
          { label: "Back", accelerator: "Alt+Left", click: () => goHistory(-1) },
          { label: "Forward", accelerator: "Alt+Right", click: () => goHistory(1) },
          { label: "Home", accelerator: "Alt+Home", click: () => currentServer && win?.loadURL(`${currentServer.url}/`) },
          { type: "separator" },
          { role: "reload" },
          { role: "forceReload" },
          { type: "separator" },
          { label: "Normal Text Size", accelerator: "CmdOrCtrl+0", click: () => textSize.reset() },
          { label: "Larger Text", accelerator: "CmdOrCtrl+Plus", click: () => textSize.larger() },
          { label: "Smaller Text", accelerator: "CmdOrCtrl+-", click: () => textSize.smaller() },
          // The same keys without Shift, and on the number pad.
          ...["=", "numadd"].map((key) => ({ label: "Larger Text", accelerator: `CmdOrCtrl+${key}`, visible: false, click: () => textSize.larger() })),
          { label: "Smaller Text", accelerator: "CmdOrCtrl+numsub", visible: false, click: () => textSize.smaller() },
          { type: "separator" },
          { role: "togglefullscreen", accelerator: "F11" },
          { role: "toggleDevTools", accelerator: "CmdOrCtrl+Shift+I" },
        ],
      },
      {
        label: "&Settings",
        submenu: [
          {
            label: "Close to Tray",
            type: "checkbox",
            enabled: !!tray,
            checked: !!store.get("closeToTray"),
            click: (item) => {
              store.set("closeToTray", item.checked);
              updateTrayMenu();
            },
          },
          {
            label: "Start Hidden in Tray",
            type: "checkbox",
            enabled: !!tray,
            checked: !!store.get("startHidden"),
            click: (item) => store.set("startHidden", item.checked),
          },
          {
            label: "Play Videos with mpv",
            type: "checkbox",
            enabled: !!player?.available(),
            checked: !!player?.enabled(),
            click: (item) => {
              store.set("mpvPlayer", item.checked);
              if (!item.checked) player?.stop();
              win?.webContents.reload();
              buildAppMenu(); // the settings below depend on it
            },
          },
          {
            label: "HDR on HDR Screens",
            type: "checkbox",
            enabled: !!player?.enabled(),
            checked: store.get("hdrOutput") !== false,
            click: (item) => store.set("hdrOutput", item.checked), // from the next video on
          },
          {
            label: "Compatible Playback on Auto",
            type: "checkbox",
            enabled: !player?.enabled(),
            checked: store.get("compatiblePlayback") !== false,
            click: (item) => {
              store.set("compatiblePlayback", item.checked);
              win?.webContents.reload();
            },
          },
          {
            label: "Hardware Video Decoding (restart)",
            type: "checkbox",
            enabled: !player?.enabled(),
            checked: !!store.get("hardwareVideo"),
            click: (item) => {
              store.set("hardwareVideo", item.checked);
              const choice = dialog.showMessageBoxSync(win, {
                type: "question",
                title: APP_NAME,
                message: "Restart Zephyr to apply this change?",
                buttons: ["Restart Now", "Later"],
                defaultId: 0,
              });
              if (choice === 0) {
                app.relaunch();
                quit();
              }
            },
          },
        ],
      },
      {
        label: "&Help",
        submenu: [
          { label: "Silo Documentation", click: () => shell.openExternal("https://siloserver.org/docs") },
          { label: "Zephyr on GitHub", click: () => shell.openExternal("https://github.com/zymphad/zephyr-desktop") },
          { type: "separator" },
          { label: "About Zephyr", click: showAbout },
        ],
      },
    ]),
  );
}

function goHistory(step) {
  const nav = win?.webContents.navigationHistory;
  if (!nav) return;
  if (step < 0 && nav.canGoBack()) nav.goBack();
  if (step > 0 && nav.canGoForward()) nav.goForward();
}

// ── IPC for the local connect page ─────────────────────────────────────────

function fromLocalPage(event) {
  const url = event.senderFrame?.url || "";
  return url.startsWith("file://");
}

ipcMain.on("silo:version", (event) => {
  event.returnValue = VERSION;
});
ipcMain.on("silo:compatiblePlayback", (event) => {
  event.returnValue = store.get("compatiblePlayback") !== false;
});

ipcMain.handle("silo:servers", (event) => {
  if (!fromLocalPage(event)) return [];
  return store.get("servers");
});

ipcMain.handle("silo:connect", async (event, input, name) => {
  if (!fromLocalPage(event)) throw new Error("Not allowed.");
  const probed = await probeServer(input);
  const existing = store.get("servers").find((s) => s.id === probed.id);
  const server = {
    id: probed.id,
    url: probed.url,
    name: (name && String(name).trim()) || existing?.name || new URL(probed.url).host,
  };
  openServer(server);
  return server;
});

ipcMain.handle("silo:open", async (event, id) => {
  if (!fromLocalPage(event)) throw new Error("Not allowed.");
  const server = store.get("servers").find((s) => s.id === id);
  if (!server) throw new Error("That server is no longer saved.");
  // Re-check the address still leads to the same deployment.
  const liveId = await fetchIdentity(server.url).catch(() => null);
  if (liveId && liveId !== server.id) {
    throw new Error("A different Silo server now answers at that address. Remove it and add it again.");
  }
  openServer(server);
  return server;
});

ipcMain.handle("silo:remove", (event, id) => {
  if (!fromLocalPage(event)) throw new Error("Not allowed.");
  store.removeServer(id);
  updateTrayMenu();
  return store.get("servers");
});

ipcMain.handle("silo:info", () => ({
  name: APP_NAME,
  version: VERSION,
  electron: process.versions.electron,
  chrome: process.versions.chrome,
}));

// ── Lifecycle ──────────────────────────────────────────────────────────────

app.on("second-instance", (_event, argv) => {
  if (argv.includes("--files")) files?.open();
  else showWindow();
});
let stopMoves = false;
app.on("before-quit", (event) => {
  // Files on their way to another share are still whole in the old place, but
  // the unfinished copy has to be cleared away.
  if (files?.isMoving() && !stopMoves) {
    event.preventDefault();
    quitting = false;
    showWindow();
    const options = {
      type: "question",
      title: APP_NAME,
      message: "Files are still being moved.",
      detail: "If you quit now, files that haven't finished stay where they were.",
      buttons: ["Keep Moving", "Stop and Quit"],
      defaultId: 0,
      cancelId: 0,
    };
    dialog.showMessageBox(win, options).then(async ({ response }) => {
      if (response !== 1) return;
      stopMoves = true;
      await files.stopMoving();
      quit();
    });
    return;
  }
  quitting = true;
  remote?.stop();
});
app.on("window-all-closed", () => {
  if (!tray || quitting) app.quit();
});

app.whenReady().then(() => {
  // Only grant what a media player needs, and only to the connected server.
  session.defaultSession.setPermissionRequestHandler((wc, permission, callback, details) => {
    const allowed = ["fullscreen", "notifications", "clipboard-sanitized-write", "pointerLock", "keyboardLock", "speaker-selection"];
    const origin = details.requestingUrl || wc.getURL();
    callback(allowed.includes(permission) && !!currentServer && sameOrigin(origin, currentServer.url));
  });

  textSize = textSizeSetting.register({
    store,
    getMainWindow: () => win,
  });

  player = mpvPlayer.register({
    store,
    getTextSize: () => textSize.factor(),
    getMainWindow: () => win,
    getServer: () => currentServer,
  });

  remote = remoteReceiver.register({
    store,
    player,
    getMainWindow: () => win,
    getServer: () => currentServer,
  });

  files = fileManager.register({
    store,
    getServer: () => currentServer || store.lastServer(),
    getWindow: () => (win && !win.isDestroyed() ? win : null),
    background: BG,
    preload: path.join(__dirname, "preload.js"),
    onPage: (wc) => textSize.follow(wc),
  });
  createTray();
  buildAppMenu();
  createWindow();
  // `zephyr --files` (also the launcher's "File Manager" action) opens it directly.
  if (process.argv.includes("--files")) files.open();
});

// ── helpers ────────────────────────────────────────────────────────────────

function sameOrigin(a, b) {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

function debounce(fn, ms) {
  let t;
  return (...args) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...args), ms);
  };
}

module.exports = { normalizeUrl, APP_ID };
