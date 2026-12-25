// Plays Silo's videos with mpv.
//
// mpv shows the picture in a window of its own, which is what lets it use HDR
// and the graphics card directly on Wayland. Silo's web player runs in a hidden
// page (see preload.js), and what that page draws, which is everything except
// the picture, is laid over the video with mpv's `overlay-add`. Mouse and
// keyboard input on mpv's window goes back to the page. See docs/mpv-player.md.
"use strict";

const { app, BrowserWindow, ipcMain, powerSaveBlocker, session } = require("electron");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { Mpv, mpvHasOption, mpvUsable } = require("./mpv");
const { configFile, readConfig, saveConfig } = require("./config");
const { actionFor, keyList } = require("./keys");
const { inputEventsFor, overlaySize, mpvVolume, endedEarly, srtFrom, subtitleLook, isHdr } = require("./convert");

const OVERLAY_ID = 1;
/** What reaches the screen, for Silo's playback information. */
const OUTPUT = ["video-params/gamma", "video-target-params/gamma", "hwdec-current"];
const WATCH_PATH = /^\/watch\/[^/]+$/;
/** Redraws per second for the controls and subtitles. */
const OVERLAY_FPS = 30;

// Everything between the video and the window has to be see-through.
const PAGE_CSS = `
  html, body, #root, .player-container, .player-container > video { background: transparent !important; }
  ::-webkit-scrollbar { background: transparent; }
  /* Minimizing has no meaning in a window that only plays the video: leave with Exit. */
  .hud-top-chrome > button:has(> .lucide-chevron-down) { display: none !important; }
  .zephyr-subtitles-in-file .player-container > [role="status"].top-20 { display: none !important; }
  /* mpv draws the subtitles, unless preload.js says otherwise. */
  html:not(.zephyr-page-subtitles) .JASSUB, html:not(.zephyr-page-subtitles) .player-container > canvas { display: none !important; }
`;

const screenshots = () => path.join(app.getPath("pictures"), "Zephyr");

/** Subtitle options set in the user's own mpv.conf, which Silo's settings leave alone. */
function ownSubtitleOptions() {
  try {
    const names = [...readConfig().matchAll(/^\s*(?:--)?(sub-[\w-]+)/gm)].map((m) => m[1]);
    const other = { "sub-border-size": "sub-outline-size", "sub-border-color": "sub-outline-color", "sub-shadow-color": "sub-back-color" };
    return new Set(names.map((name) => other[name] || name));
  } catch {
    return new Set();
  }
}

function mpvOptions({ title, bounds, maximized, fullscreen, userAgent, hdr }) {
  const options = {
    idle: "yes",
    "force-window": "yes",
    "keep-open": "yes",
    terminal: "yes",
    "input-terminal": "no",
    "msg-level": "all=warn",
    // Silo's page has the controls, and what a key does is in keys.js; mpv only
    // forwards input. Texts are still shown for keys, see showText().
    "osd-level": "0",
    "input-default-bindings": "no",
    "window-dragging": "no",
    "cursor-autohide": "no",
    // Silo picks the subtitles and the audio track.
    sid: "no",
    "sub-auto": "no",
    "audio-file-auto": "no",
    alang: "",
    vo: "gpu-next,gpu",
    "gpu-context": "waylandvk,x11vk,wayland,x11egl",
    // Hardware decoding where it is known to work, otherwise the processor.
    hwdec: "auto-safe",
    // The compositor says whether the screen the window is on has HDR turned on.
    // If so the picture is sent as HDR, otherwise mpv tone-maps it. This follows
    // the window to another screen, and HDR being switched while a video plays.
    "target-colorspace-hint": "auto",
    ...(hdr ? {} : { "target-trc": "gamma2.2", "target-prim": "bt.709", "target-peak": "203" }),
    deband: "yes",
    cache: "yes",
    "demuxer-max-bytes": "512MiB",
    "demuxer-max-back-bytes": "128MiB",
    "demuxer-readahead-secs": "180",
    // A converted stream grows while it plays: begin at its start, not its end.
    "demuxer-lavf-o": "live_start_index=0",
    "stream-lavf-o": "reconnect=1,reconnect_streamed=1,reconnect_on_network_error=1,reconnect_delay_max=5",
    "tls-verify": "yes",
    "user-agent": userAgent,
    "audio-client-name": "Zephyr",
    "screenshot-dir": screenshots(),
    "screenshot-template": "Zephyr %tY-%tm-%td %tH.%tM.%tS",
    "wayland-app-id": "io.github.zymphad.Zephyr",
    "x11-name": "zephyr",
    title,
    geometry: `${bounds.width}x${bounds.height}`,
    "auto-window-resize": "no",
    "keepaspect-window": "no",
    "window-maximized": maximized ? "yes" : "no",
    fullscreen: fullscreen ? "yes" : "no",
  };
  const ca = ["/etc/ssl/certs/ca-certificates.crt", "/etc/ssl/cert.pem"].find((f) => fs.existsSync(f));
  if (ca) options["tls-ca-file"] = ca;
  // Built without Lua, as in the Flatpak, mpv has neither of these.
  if (!process.env.FLATPAK_ID && mpvHasOption("osc")) Object.assign(options, { osc: "no", ytdl: "no" });
  if (process.env.ZEPHYR_MPV_OPTIONS) Object.assign(options, JSON.parse(process.env.ZEPHYR_MPV_OPTIONS));
  // Anyone who wants to tune mpv can: this file is read last.
  if (fs.existsSync(configFile())) options.include = configFile();
  return options;
}

function register({ store, getMainWindow, getServer, getTextSize }) {
  /** Tells the phone about a video that closed by itself. */
  let problem = () => {};
  /** @type {Playback | null} */
  let playback = null;
  /** What the phone asked for, until the page asks to play it. */
  let expected = null;
  /** mpv didn't start, so Zephyr's window uses Silo's own player until it loads again. */
  let gaveUp = false;

  const enabled = () => store.get("mpvPlayer") !== false && mpvUsable();

  class Playback {
    constructor(request) {
      this.request = request;
      this.token = 0;
      this.questions = new Map();
      this.done = new Promise((resolve) => {
        this.finished = resolve;
      });
      this.closed = false;
      this.loaded = false;
      this.wakeLock = null;
      this.frame = null;
      this.drawing = false;
      this.osd = { w: 0, h: 0, scale: 1 };
      this.page = { width: 0, height: 0, zoom: 1 };
      this.clicks = { time: 0, x: 0, y: 0, count: 0 };
      this.buttons = new Set();
      this.values = {};
      this.queuedSeek = null;
      this.lastPath = null;
      this.subtitle = { id: 0, file: null, look: {}, lift: 0, moved: 0, set: {}, own: ownSubtitleOptions() };
    }

    async start() {
      const main = getMainWindow();
      const bounds = main.getContentBounds();
      const wasFullscreen = main.isFullScreen() || !!this.request.fullscreen;
      // A phone can start a video while Zephyr is only an icon in the tray.
      this.showAfter = this.request.showAfter ?? main.isVisible();
      this.frames = path.join(fs.existsSync("/dev/shm") ? "/dev/shm" : os.tmpdir(), `zephyr-overlay-${process.pid}-${Date.now()}`);
      this.mpv = new Mpv(
        mpvOptions({
          title: "Zephyr",
          bounds,
          maximized: main.isMaximized() && !wasFullscreen,
          fullscreen: wasFullscreen,
          userAgent: main.webContents.getUserAgent(),
          hdr: store.get("hdrOutput") !== false,
        }),
      );
      this.mpv.on("exit", (err) => this.onMpvExit(err));
      this.mpv.on("property", (name, value) => this.onProperty(name, value));
      this.mpv.on("event", (event) => this.onEvent(event));
      await this.mpv.ready;
      if (this.closed) return;

      this.mainZoom = main.webContents.getZoomFactor();
      this.openPage(bounds);
      const client = this.mpv.clientName;
      for (const key of ["MBTN_LEFT", "MBTN_RIGHT", "MBTN_MID", "MBTN_BACK", "WHEEL_UP", "WHEEL_DOWN", "CLOSE_WIN", "ANY_UNICODE", "UNMAPPED"]) {
        await this.mpv.command("keybind", key, `script-binding ${client}/zephyr`);
      }
      await this.mpv.observe(
        "osd-dimensions", "display-hidpi-scale", "mouse-pos", "fullscreen", "time-pos", "duration", "paused-for-cache",
        "eof-reached", "dwidth", "dheight", "demuxer-cache-time", "demuxer-cache-idle", "vo-configured",
      );
      // Without a usable graphics driver mpv plays sound only.
      for (let i = 0; !this.values["vo-configured"] && !this.closed; i++) {
        if (i === 100) throw new Error("mpv couldn't open its window");
        await new Promise((r) => setTimeout(r, 50));
      }
      // Zephyr's own window steps aside once mpv's is up.
      if (!this.closed) main.hide();
    }

    openPage({ width, height }) {
      this.window = new BrowserWindow({
        show: false,
        width,
        height,
        frame: false,
        transparent: true,
        webPreferences: {
          offscreen: true,
          preload: path.join(__dirname, "preload.js"),
          contextIsolation: true,
          sandbox: true,
          nodeIntegration: false,
          spellcheck: false,
          backgroundThrottling: false,
          autoplayPolicy: "no-user-gesture-required",
          // A phone that plays with its own profile has a sign-in of its own.
          ...(this.request.guest && { partition: this.request.guest.partition }),
        },
      });
      const wc = this.window.webContents;
      this.wc = wc;
      wc.setFrameRate(OVERLAY_FPS);
      wc.on("paint", (_event, _dirty, image) => this.draw(image));
      wc.on("dom-ready", () => wc.insertCSS(PAGE_CSS).catch(() => {}));
      wc.on("page-title-updated", (_event, title) => {
        this.mpv.set("title", title && title !== "Silo" ? `${title} — Zephyr` : "Zephyr").catch(() => {});
      });
      wc.setWindowOpenHandler(() => ({ action: "deny" }));
      wc.on("will-navigate", (event, url) => {
        if (!this.isServerPage(url)) event.preventDefault();
      });
      const onNavigate = (url) => {
        const { pathname, search } = new URL(url);
        if (WATCH_PATH.test(pathname)) this.lastPath = pathname;
        else if (this.lastPath) this.close(this.leaving ? null : `${pathname}${search}`); // Silo left the player
      };
      wc.on("did-navigate-in-page", (_event, url, isMainFrame) => isMainFrame && onNavigate(url));
      wc.on("did-navigate", (_event, url) => onNavigate(url));
      wc.on("did-fail-load", (_event, code, _description, _url, isMainFrame) => {
        if (isMainFrame && code !== -3) this.close();
      });
      wc.on("render-process-gone", () => this.close());
      this.layoutPage();
      wc.loadURL(new URL(this.request.href, getServer().url).href);
    }

    isServerPage(url) {
      try {
        return new URL(url).origin === new URL(getServer().url).origin;
      } catch {
        return false;
      }
    }

    // ── The page over the video ─────────────────────────────────────────────

    layoutPage() {
      if (!this.window || this.closed || !this.osd.w || !this.osd.h) return;
      const size = overlaySize(this.osd, getTextSize());
      if (size.width === this.page.width && size.height === this.page.height && size.zoom === this.page.zoom) return;
      this.page = size;
      this.window.setContentSize(size.width, size.height);
      this.wc.setZoomFactor(size.zoom);
      this.wc.invalidate();
    }

    /** Shows the newest page image; ones that arrive while mpv takes the last are skipped. */
    async draw(image) {
      this.frame = image;
      if (this.drawing) return;
      this.drawing = true;
      try {
        while (this.frame && !this.closed) {
          const next = this.frame;
          this.frame = null;
          const { width, height } = next.getSize();
          if (!width || !height || !this.osd.w) continue;
          await fs.promises.writeFile(this.frames, next.toBitmap(), { mode: 0o600 });
          await this.mpv.command({
            name: "overlay-add", id: OVERLAY_ID, x: 0, y: 0, file: this.frames, offset: 0, fmt: "bgra",
            w: width, h: height, stride: width * 4, dw: this.osd.w, dh: this.osd.h,
          });
        }
      } catch (err) {
        if (!this.closed) console.warn("[zephyr] couldn't draw the player controls:", err.message);
      } finally {
        this.drawing = false;
      }
    }

    // ── Input on mpv's window ───────────────────────────────────────────────

    pagePoint() {
      const pos = this.values["mouse-pos"] || { x: 0, y: 0 };
      return {
        x: Math.round((pos.x / (this.osd.w || 1)) * this.page.width),
        y: Math.round((pos.y / (this.osd.h || 1)) * this.page.height),
      };
    }

    onMouseMove(pos) {
      if (!this.wc || !this.osd.w) return;
      if (!pos.hover) return void this.wc.sendInputEvent({ type: "mouseLeave", ...this.pagePoint() });
      const modifiers = this.buttons.has("left") ? ["leftButtonDown"] : [];
      this.wc.sendInputEvent({ type: "mouseMove", ...this.pagePoint(), modifiers });
    }

    onButton(button, state) {
      const point = this.pagePoint();
      const press = () => {
        const now = Date.now();
        const c = this.clicks;
        const again = now - c.time < 400 && Math.abs(point.x - c.x) < 6 && Math.abs(point.y - c.y) < 6;
        this.clicks = { time: now, ...point, count: again ? c.count + 1 : 1 };
        this.buttons.add(button);
        this.wc.sendInputEvent({ type: "mouseDown", button, clickCount: this.clicks.count, ...point, modifiers: [`${button}ButtonDown`] });
      };
      const release = () => {
        this.buttons.delete(button);
        this.wc.sendInputEvent({ type: "mouseUp", button, clickCount: this.clicks.count, ...point });
      };
      if (state === "d") press();
      else if (state === "u") release();
      else if (state === "p") {
        press();
        release();
      }
    }

    onKey([, , flags, key, text]) {
      const state = flags[0];
      if (!this.wc || this.closed) return;
      if (key === "CLOSE_WIN") return void (state !== "u" && this.leave());
      if (key === "MBTN_LEFT") return this.onButton("left", state);
      if (key === "MBTN_RIGHT") return this.onButton("right", state);
      if (key === "MBTN_MID" || key.startsWith("MBTN_") && key !== "MBTN_BACK") return;
      if (key === "WHEEL_UP" || key === "WHEEL_DOWN") {
        if (state === "u") return;
        this.wc.sendInputEvent({ type: "mouseWheel", ...this.pagePoint(), deltaX: 0, deltaY: key === "WHEEL_UP" ? 100 : -100, canScroll: true });
        return;
      }
      const media = { PLAYPAUSE: "playpause", PLAY: "play", PAUSE: "pause", STOP: "stop", NEXT: "nexttrack", PREV: "previoustrack" }[key];
      if (media) {
        if (state === "u") return;
        if (media === "stop") return this.leave();
        return this.toPage("media-key", { key: media });
      }
      if (/^Ctrl\+q$/i.test(key)) return void (state !== "u" && app.quit());
      const back = key === "MBTN_BACK" || key === "GO_BACK";
      const action = back ? null : actionFor(key);
      if (action) {
        // The page answers with "key": an open menu there gets the key itself.
        if (state !== "u" && (state !== "r" || action.repeats)) this.toPage("key", { key, text, action });
        else if (state === "r") this.toPage("key", { key, text, action: null });
        return;
      }
      for (const event of inputEventsFor(back ? "ESC" : key, text, state)) this.wc.sendInputEvent(event);
    }

    /** One of mpv's keyboard controls, once Silo's player has left it to mpv. */
    async onAction({ key, text, forPage, frame, leave, show }) {
      if (forPage) {
        for (const event of inputEventsFor(key, text, "p")) this.wc.sendInputEvent(event);
        return;
      }
      if (leave) return this.leave();
      if (show) return this.showText(`$>${show}`); // "$>": without filling anything in
      if (frame === "frame-step" || frame === "frame-back-step") return this.mpv.command(frame);
      const action = actionFor(key);
      if (action?.moveSubtitles) {
        this.subtitle.moved += action.moveSubtitles;
        if (this.subtitle.own.has("sub-pos")) await this.mpv.command("add", "sub-pos", action.moveSubtitles);
        else await this.styleSubtitles();
        return this.showText("Subtitle position: ${sub-pos}");
      }
      if (!action?.mpv) return;
      try {
        if (action.screenshot) await fs.promises.mkdir(screenshots(), { recursive: true });
        for (const command of action.mpv) await this.mpv.command(...command);
        if (action.screenshot) return this.showText("Screenshot saved in Pictures/Zephyr");
      } catch (err) {
        if (action.screenshot) return this.showText("Couldn't save the screenshot");
        throw err;
      }
      return this.showText(action.text);
    }

    /** A short text over the video. mpv fills in ${properties}. */
    async showText(text) {
      if (text) await this.mpv.command("expand-properties", "show-text", text, 1500, 0);
    }

    // ── mpv to the page ─────────────────────────────────────────────────────

    toPage(type, data = {}) {
      if (this.wc && !this.wc.isDestroyed()) this.wc.send("mpv:player", type, { ...data, token: this.token });
    }

    /** Asks the page for something (`ask` in preload.js). Null when it doesn't answer. */
    ask(question, data = {}) {
      if (this.closed || !this.wc) return Promise.resolve(null);
      const id = (this.asked = (this.asked || 0) + 1);
      return new Promise((resolve) => {
        const settle = (answer) => {
          clearTimeout(timer);
          this.questions.delete(id);
          resolve(answer);
        };
        const timer = setTimeout(settle, 1500, null);
        this.questions.set(id, settle);
        this.toPage("ask", { id, question, data });
      });
    }

    onProperty(name, value) {
      const before = this.values[name];
      this.values[name] = value;
      switch (name) {
        case "osd-dimensions":
          if (value?.w && value?.h && (value.w !== this.osd.w || value.h !== this.osd.h)) {
            this.osd = { ...this.osd, w: value.w, h: value.h };
            this.layoutPage();
          }
          break;
        case "display-hidpi-scale":
          if (value > 0) {
            this.osd = { ...this.osd, scale: value };
            this.layoutPage();
          }
          break;
        case "mouse-pos":
          if (value) this.onMouseMove(value);
          break;
        case "fullscreen":
          if (before !== undefined || value) this.toPage("fullscreen", { on: !!value });
          break;
        case "time-pos": {
          // The page keeps its own clock between reports.
          const now = Date.now();
          if (!this.loaded || typeof value !== "number" || now - (this.lastTime || 0) < 200) break;
          this.lastTime = now;
          this.toPage("time", { time: value });
          if (now - (this.lastOutput || 0) > 1000) this.reportOutput();
          break;
        }
        case "duration":
          if (this.loaded && value > 0) this.toPage("duration", { duration: value });
          break;
        case "paused-for-cache":
          if (this.loaded) this.toPage("stalled", { stalled: !!value });
          break;
        case "dwidth":
        case "dheight":
          if (this.loaded && this.values.dwidth && this.values.dheight) {
            this.toPage("video", { width: this.values.dwidth, height: this.values.dheight });
          }
          break;
        case "demuxer-cache-time":
        case "demuxer-cache-idle": {
          const now = Date.now();
          if (!this.loaded || (now - (this.lastCache || 0) < 500 && name === "demuxer-cache-time")) break;
          this.lastCache = now;
          this.toPage("cache", { end: this.values["demuxer-cache-time"] || 0, idle: !!this.values["demuxer-cache-idle"] });
          break;
        }
        case "eof-reached":
          if (value && this.loaded) this.onEnded();
          break;
      }
    }

    /** Asked for now and then, because mpv doesn't announce that the screen's HDR was switched. */
    async reportOutput() {
      this.lastOutput = Date.now();
      const { token } = this;
      const [video, screen, decoder] = await Promise.all(OUTPUT.map((name) => this.mpv.get(name).catch(() => null)));
      if (this.closed || token !== this.token || !video || !screen) return;
      this.toPage("output", { video: isHdr(video), screen: isHdr(screen), decoder: decoder || "no" });
    }

    onEnded() {
      const position = this.values["time-pos"] || 0;
      const duration = this.values.duration || 0;
      // mpv reports a connection that broke for good as the end of the file.
      // Silo must not mark such a title as watched or go to the next episode.
      if (endedEarly(position, duration)) this.fail(2, "The connection to the server was lost.");
      else this.toPage("ended");
    }

    fail(code, message) {
      this.loaded = false;
      this.keepAwake(false);
      this.toPage("failed", { code, message });
    }

    async onEvent(event) {
      try {
        if (event.event === "client-message" && event.args?.[0] === "key-binding") {
          this.onKey(event.args);
        } else if (event.event === "file-loaded") {
          await this.onLoaded();
        } else if (event.event === "playback-restart") {
          await this.onShowing();
        } else if (event.event === "end-file" && event.reason === "error" && event.playlist_entry_id === this.entry) {
          console.warn("[zephyr] mpv couldn't play:", event.file_error, this.mpv.recentLog.slice(-6).join(" | "));
          this.fail(this.loaded ? 2 : 4, `mpv: ${event.file_error || "unknown error"}`);
        }
      } catch (err) {
        if (!this.closed) console.warn("[zephyr] player event failed:", err.message);
      }
    }

    async onLoaded() {
      const token = this.token;
      // Chosen before mpv reads ahead, the track is there from the first frame.
      const track = await this.subtitleTrack(this.startSubtitle).catch(() => null);
      if (track && token === this.token) this.mpv.set("sid", track.id).catch(() => {});
      const get = (name) => this.mpv.get(name).catch(() => 0);
      const [duration, width, height, fps] = await Promise.all(["duration", "dwidth", "dheight", "container-fps"].map(get));
      if (token !== this.token) return;
      this.loaded = true;
      this.toPage("loaded", { duration, width: width || 0, height: height || 0, fps });
      if (this.queuedSeek !== null) this.seek(this.queuedSeek);
    }

    async onShowing() {
      this.shownOnce = true;
      const token = this.token;
      const get = (name) => this.mpv.get(name).catch(() => 0);
      const [time, seeking] = await Promise.all([get("time-pos"), get("seeking")]);
      if (token !== this.token || !this.loaded) return;
      // A restart that belongs to the load, or to a seek already replaced by
      // another, does not finish the page's latest seek.
      this.toPage("showing", { time: time || 0, settled: !seeking && !this.seeksInFlight });
      this.reportOutput();
    }

    async seek(time) {
      if (!this.loaded) {
        this.queuedSeek = time;
        return;
      }
      this.queuedSeek = null;
      this.seeksInFlight = (this.seeksInFlight || 0) + 1;
      try {
        await this.mpv.command("seek", time, "absolute+exact");
      } finally {
        this.seeksInFlight--;
      }
    }

    // ── The page to mpv ─────────────────────────────────────────────────────

    async onPage(type, data) {
      if (!["load", "fullscreen", "cursor", "key", "answer"].includes(type) && data.token !== this.token) return;
      switch (type) {
        case "load":
          return this.load(data);
        case "stop":
          this.loaded = false;
          this.keepAwake(false);
          return this.mpv.command("stop");
        case "seek":
          return this.seek(Number(data.time) || 0);
        case "pause":
          this.keepAwake(!data.paused);
          return this.mpv.set("pause", !!data.paused);
        case "volume":
          return this.setVolume(data);
        case "rate":
          return this.mpv.set("speed", Number(data.rate) || 1);
        case "subtitles":
          return this.showSubtitles(data);
        case "subtitle-delay":
          return this.mpv.set("sub-delay", Number(data.delay) || 0);
        case "subtitle-look":
        case "subtitle-lift":
          Object.assign(this.subtitle, data);
          return this.styleSubtitles();
        case "layout":
          return this.placeVideo(data);
        case "fullscreen":
          return this.mpv.set("fullscreen", !!data.on);
        case "key":
          return this.onAction(data);
        case "answer":
          return this.questions.get(data.id)?.(data.answer ?? null);
        case "cursor":
          return this.mpv.set("cursor-autohide", data.hidden ? "always" : "no");
      }
    }

    async setVolume({ volume, muted }) {
      await this.mpv.set("volume", mpvVolume(volume));
      await this.mpv.set("mute", !!muted);
    }

    // ── Subtitles ───────────────────────────────────────────────────────────

    /** mpv's track for a stream of the video file. */
    async subtitleTrack(stream) {
      if (!Number.isInteger(stream)) return null;
      return (await this.mpv.get("track-list")).find((t) => t.type === "sub" && !t.external && t["ff-index"] === stream);
    }

    /** Shows the newest choice; one that arrives while another loads replaces it. */
    async showSubtitles(data) {
      const { subtitle, token } = this;
      subtitle.id = data.id;
      const outdated = () => this.closed || token !== this.token || subtitle.id !== data.id;
      const previous = subtitle.file;
      try {
        if (data.kind === "none") {
          await this.mpv.set("sid", "no");
        } else if (data.kind === "stream") {
          const track = await this.subtitleTrack(data.stream);
          if (!track) throw new Error(`the file has no subtitle stream ${data.stream}`);
          if (outdated()) return;
          await this.mpv.set("sid", track.id);
          this.toPage("subtitles-shown", { stream: data.stream });
        } else {
          this.folder ??= fs.mkdtempSync(path.join(os.tmpdir(), "zephyr-subtitles-"));
          const script = data.kind === "script";
          const file = path.join(this.folder, `${token}-${data.id}.${script ? "ass" : "srt"}`);
          for (const [i, font] of (data.fonts || []).entries()) {
            // Named here: the names in the file are not to be trusted as paths.
            await fs.promises.writeFile(path.join(this.folder, `font-${token}-${i}`), Buffer.from(String(font.data), "base64"));
          }
          await fs.promises.writeFile(file, script ? data.text : srtFrom(data.cues));
          if (outdated()) return;
          if (data.fonts?.length) await this.mpv.set("sub-fonts-dir", this.folder);
          subtitle.file = file;
          await this.mpv.command("sub-add", file, "select");
        }
        if (previous && previous !== subtitle.file) await this.removeSubtitleFile(previous);
        else if (previous && (data.kind === "none" || data.kind === "stream")) {
          subtitle.file = null;
          await this.removeSubtitleFile(previous);
        }
      } catch (err) {
        if (outdated()) return;
        console.warn("[zephyr] mpv couldn't show these subtitles, so Silo's player does:", err.message);
        this.mpv.set("sid", "no").catch(() => {});
        if (data.choice) this.toPage("subtitles-failed", { choice: data.choice });
      }
    }

    async removeSubtitleFile(file) {
      const track = (await this.mpv.get("track-list")).find((t) => t["external-filename"] === file);
      if (track) await this.mpv.command("sub-remove", track.id);
      await fs.promises.rm(file, { force: true });
    }

    async styleSubtitles() {
      const { subtitle } = this;
      const turn = (subtitle.styleTurn = (subtitle.styleTurn || 0) + 1);
      const options = subtitleLook(subtitle.look, subtitle.brightness, subtitle.lift);
      // Discs place their own subtitles low in the picture.
      options["sub-pos"] = Math.min(150, Math.max(0, 100 + subtitle.moved - Math.round(Math.max(0, subtitle.lift - 0.06) * 100)));
      for (const [name, value] of Object.entries(options)) {
        if (subtitle.own.has(name) || subtitle.set[name] === value) continue;
        subtitle.set[name] = value;
        await this.mpv.set(name, value);
        if (turn !== subtitle.styleTurn) return; // a newer look is being applied
      }
    }

    async placeVideo(box) {
      const margin = (v) => Math.min(0.95, Math.max(0, Number(v) || 0));
      for (const side of ["left", "right", "top", "bottom"]) {
        const value = margin(box[side]);
        await this.mpv.set(`video-margin-ratio-${side}`, value < 0.002 ? 0 : value);
      }
      await this.mpv.set("panscan", box.cover ? 1 : 0);
    }

    async load(data) {
      const url = new URL(data.url);
      if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("Only http and https streams are supported.");
      this.token = data.token;
      this.loaded = false;
      this.queuedSeek = null;
      this.startSubtitle = data.subtitle;
      this.subtitle.file = null; // mpv drops it with the old address
      await this.mpv.set("sid", "no");
      // The page's own requests carry the server's cookies, so these do too.
      const own = this.request.guest?.session ?? session.defaultSession;
      const cookies = await own.cookies.get({ url: url.href });
      const headers = cookies.length ? [`Cookie: ${cookies.map((c) => `${c.name}=${c.value}`).join("; ")}`] : [];
      // "nas.local" names resolve in Chromium but not for mpv in the Flatpak.
      if (url.protocol === "http:" && url.hostname.endsWith(".local")) {
        const { endpoints } = await own.resolveHost(url.hostname, { queryType: "A" }).catch(() => ({ endpoints: [] }));
        if (endpoints[0]) {
          headers.push(`Host: ${url.host}`);
          url.hostname = endpoints[0].address;
        }
      }
      if (this.token !== data.token) return;
      await this.mpv.set("http-header-fields", headers);
      await this.mpv.set("speed", Number(data.rate) || 1);
      await this.setVolume(data);
      await this.mpv.set("pause", !!data.paused);
      if (this.token !== data.token) return;
      const options = {
        start: data.start > 0 ? String(data.start) : "none",
        aid: Number.isInteger(data.audio) ? String(data.audio + 1) : "auto",
      };
      const result = await this.mpv.command("loadfile", url.href, "replace", -1, options);
      if (this.token === data.token) this.entry = result?.playlist_entry_id;
      this.keepAwake(!data.paused);
    }

    keepAwake(on) {
      if (on && this.wakeLock === null) this.wakeLock = powerSaveBlocker.start("prevent-display-sleep");
      if (!on && this.wakeLock !== null) {
        powerSaveBlocker.stop(this.wakeLock);
        this.wakeLock = null;
      }
    }

    // ── Ending ──────────────────────────────────────────────────────────────

    /** The window's close button: let Silo save the position before it goes. */
    leave() {
      if (this.leaving || this.closed) return;
      this.leaving = true;
      this.mpv.set("pause", true).catch(() => {});
      this.wc.send("mpv:leave");
      setTimeout(() => this.close(), 2500);
    }

    onMpvExit(err) {
      if (this.closed) return;
      if (err) console.error("[zephyr] mpv stopped:", err.message, this.mpv.recentLog.slice(-8).join(" | "));
      this.close(null, err && !this.values["vo-configured"] ? err : null);
    }

    /** `destination`: where Silo went when it left the player. `failure`: mpv never showed a window. */
    close(destination, failure) {
      if (this.closed) return;
      this.closed = true;
      if (playback === this) playback = null;
      this.keepAwake(false);
      const main = getMainWindow();
      if (main && !main.isDestroyed()) {
        if (failure || (!this.makingRoom && this.showAfter !== false)) {
          main.show();
          main.focus();
        }
        // Chromium keeps one zoom for all of a server's pages, this one's too.
        if (this.mainZoom) main.webContents.setZoomFactor(this.mainZoom);
        main.webContents.send("mpv:ended");
        // Zephyr's window has another sign-in than a phone's own profile.
        if (failure && !this.request.guest) {
          gaveUp = true;
          main.webContents.once("did-navigate", () => {
            gaveUp = false;
          });
          main.webContents.send("mpv:fallback", this.request.href, this.request.state);
        } else if (destination && !this.request.guest) main.webContents.send("mpv:left", destination);
      }
      const broken = this.lastPath && !this.leaving && !this.shownOnce && !this.makingRoom;
      this.finished(failure || (broken ? new Error("the player closed before the video started") : null));
      this.mpv.close();
      fs.rm(this.frames, { force: true }, () => {});
      if (this.folder) fs.rm(this.folder, { recursive: true, force: true }, () => {});
      // Silo's last progress report may still be on its way.
      const page = this.window;
      if (page) setTimeout(() => !page.isDestroyed() && page.destroy(), 1500);
    }
  }

  ipcMain.on("mpv:enabled", (event) => {
    event.returnValue = event.sender === getMainWindow()?.webContents && enabled();
  });

  // Zephyr's window: a play button was pressed.
  ipcMain.on("mpv:open", (event, request) => {
    if (event.sender !== getMainWindow()?.webContents || !getServer()) return;
    if (typeof request?.href !== "string" || !request.href.startsWith("/watch/")) return;
    const { href, state, session: storage } = request;
    const extra = expected?.href === href ? expected : null;
    expected = null;
    open({ href, state, session: storage, fullscreen: extra?.fullscreen, showAfter: extra?.showAfter });
  });

  function open(request) {
    if (playback) playback.close();
    const mine = new Playback(request);
    playback = mine;
    getMainWindow().webContents.send("mpv:started");
    mine.started = mine.start().catch((err) => {
      if (mine.closed) return;
      console.error("[zephyr] couldn't start mpv:", err.message, mine.mpv?.recentLog.join(" | ") || "");
      mine.close(null, err);
    });
  }

  // The mpv page in Silo's admin panel (src/preload.js).
  const fromAdmin = (event) => event.senderFrame === getMainWindow()?.webContents.mainFrame;
  ipcMain.handle("mpv:config", (event) => {
    if (!fromAdmin(event)) return null;
    return { text: readConfig(), file: configFile(), keys: keyList(), usable: mpvUsable(), enabled: enabled() };
  });
  ipcMain.handle("mpv:save-config", (event, text) => {
    if (!fromAdmin(event) || typeof text !== "string") return null;
    return saveConfig(text);
  });

  // The hidden page.
  ipcMain.on("mpv:init", (event) => {
    const mine = playback && event.sender === playback.wc ? playback : null;
    if (!mine) return void (event.returnValue = null);
    // A page that loads again goes on with what it has.
    const { session: storage, storage: signIn, state } = mine.request;
    event.returnValue = mine.greeted ? { session: storage } : { session: storage, storage: signIn, state };
    mine.greeted = true;
  });
  ipcMain.on("mpv:page", (event, type, data) => {
    if (!playback || event.sender !== playback.wc) return;
    playback.onPage(type, data).catch((err) => {
      if (playback && !playback.closed) console.warn(`[zephyr] mpv ${type} failed:`, err.message);
    });
  });

  app.on("will-quit", () => playback?.close());

  // ── For the remote control ────────────────────────────────────────────────

  const contentIdOf = (href) => decodeURIComponent(new URL(href, "http://zephyr").pathname.split("/")[2] || "");

  /** Plays a video as its Play button would. Throws when it can't. */
  async function play({ href, state, guest, start }) {
    const main = getMainWindow();
    if (!main || main.isDestroyed() || !enabled()) throw new Error("mpv is turned off in Zephyr.");
    if (gaveUp) throw new Error("mpv can't start on that computer, so Zephyr can't be controlled from here.");
    let showAfter;
    if (playback) {
      const previous = playback;
      ({ showAfter } = previous);
      previous.makingRoom = true;
      previous.leave(); // saves its position
      await previous.done;
    }
    if (guest) openAsGuest({ href, state, guest, showAfter, volume: await savedVolume(main) });
    else await openInPage(main, { href, state, showAfter });
    const opened = playback;
    await Promise.race([opened.started, opened.done]);
    if (opened.closed) throw new Error("mpv can't start on that computer.");
    opened.ask("start", start);
    // Nobody waits for this: the phone hears it later, if it goes wrong.
    opened.done.then((err) => err && problem(`Zephyr couldn't play this: ${err.message}.`));
  }

  /** The volume that the viewer last used in Zephyr's own player. */
  function savedVolume(main) {
    const read = `Object.fromEntries(["player-volume", "player-muted"].map((k) => [k, localStorage.getItem(k)]).filter(([, v]) => v !== null))`;
    return Promise.race([main.webContents.executeJavaScript(read).catch(() => ({})), new Promise((r) => setTimeout(r, 1000, {}))]);
  }

  function openAsGuest({ href, state, guest, showAfter, volume }) {
    open({
      href, guest, showAfter, fullscreen: true, session: {}, storage: { ...volume, ...guest.storage },
      state: { usr: state, key: "remote", idx: 0 },
    });
  }

  async function openInPage(main, { href, state, showAfter }) {
    expected = { href, fullscreen: true, showAfter };
    const mine = expected;
    try {
      // The page's own way of opening the player, which playWithMpv() in
      // src/preload.js takes over with an error that it expects.
      const open = `(() => {
        const idx = (history.state?.idx ?? 0) + 1;
        try { history.pushState({ usr: ${JSON.stringify(state)}, key: Math.random().toString(36).slice(2, 10), idx }, "", ${JSON.stringify(href)}); }
        catch (err) { if (err.name !== "DataCloneError") throw err; }
      })()`;
      await Promise.race([main.webContents.executeJavaScript(open), new Promise((r) => setTimeout(r, 5000))]);
      for (let i = 0; expected === mine && i < 40; i++) await new Promise((r) => setTimeout(r, 50));
      if (expected === mine || !playback) throw new Error("Zephyr couldn't open the player.");
    } catch (err) {
      if (expected === mine) expected = null;
      if (showAfter && !playback) main.show();
      throw err;
    }
  }

  /** Ends a video that plays with a phone's sign-in, before that is signed out. */
  function leaveGuest() {
    if (playback?.request.guest) playback.leave();
  }

  /** What is playing, or null. */
  async function remoteState() {
    const mine = playback;
    if (!mine || mine.leaving) return null;
    const contentId = contentIdOf(mine.lastPath || mine.request.href);
    return { title: "Loading", isLoading: true, ...(await mine.ask("state")), contentId };
  }

  /** Does what a button on the phone says. Gives back an error code when it can't. */
  async function control(command) {
    if (!playback || playback.leaving) return "player_not_ready";
    if (command.name === "stop") return void playback.leave();
    const answer = await playback.ask("control", command);
    return answer ? answer.error : "player_not_ready";
  }

  return {
    enabled,
    available: mpvUsable,
    isPlaying: () => !!playback,
    stop: () => playback?.close(),
    remote: { play, state: remoteState, control, guest: () => playback?.request.guest ?? null, leaveGuest, onProblem: (callback) => (problem = callback) },
  };
}

module.exports = { register };
