// Exposes a small bridge to Zephyr's own local pages (connect, about, files).
// Pages served by a Silo server get no bridge at all: Zephyr only adds an
// "Open File Source" entry to the show/movie menu, from this isolated script.
"use strict";

const { contextBridge, ipcRenderer, webFrame } = require("electron");

if (location.protocol === "file:") {
  contextBridge.exposeInMainWorld("siloDesktop", {
    servers: () => ipcRenderer.invoke("silo:servers"),
    connect: (url, name) => ipcRenderer.invoke("silo:connect", url, name),
    open: (id) => ipcRenderer.invoke("silo:open", id),
    remove: (id) => ipcRenderer.invoke("silo:remove", id),
    info: () => ipcRenderer.invoke("silo:info"),
    files: {
      state: () => ipcRenderer.invoke("files:state"),
      places: () => ipcRenderer.invoke("files:places"),
      list: (dir) => ipcRenderer.invoke("files:list", dir),
      trash: (paths) => ipcRenderer.invoke("files:trash", paths),
      delete: (paths) => ipcRenderer.invoke("files:delete", paths),
      mkdir: (dir, name) => ipcRenderer.invoke("files:mkdir", dir, name),
      move: (paths, toDir) => ipcRenderer.invoke("files:move", paths, toDir),
      rename: (dir, pairs) => ipcRenderer.invoke("files:rename", dir, pairs),
      nasAdd: (cfg) => ipcRenderer.invoke("files:nasAdd", cfg),
      nasRemove: (id) => ipcRenderer.invoke("files:nasRemove", id),
      saveSilo: (opts) => ipcRenderer.invoke("files:saveSilo", opts),
      libraries: () => ipcRenderer.invoke("files:libraries"),
      autoMatch: () => ipcRenderer.invoke("files:autoMatch"),
      scan: (paths) => ipcRenderer.invoke("files:scan", paths),
      saveColumns: (columns) => ipcRenderer.invoke("files:saveColumns", columns),
      close: () => ipcRenderer.invoke("files:close"),
      pendingReveal: () => ipcRenderer.invoke("files:pendingReveal"),
      onReveal: (cb) => ipcRenderer.on("files:reveal", (_e, reveal) => cb(reveal)),
    },
  });
} else if (location.protocol === "https:" || location.protocol === "http:") {
  if (ipcRenderer.sendSync("silo:compatiblePlayback")) guardPlaybackCapabilities();
  addOpenFileSource();
  addVersionToAdmin();
  makeBackGoBack();
  showEpisodesInRows();
  if (window.top === window && ipcRenderer.sendSync("mpv:enabled")) playWithMpv();
}

// ── Compatible playback ─────────────────────────────────────────────────────
// On Auto, Silo sends the original file when the browser says it can decode
// it, either in the <video> element or in Silo's own decode engine. Some of
// those files play sound and subtitles but no picture. Zephyr answers "no"
// for HEVC, 10-bit H.264 and Matroska and keeps the engine off, so Silo sends
// a remux or transcode instead, as it does when a quality is picked by hand.
function guardPlaybackCapabilities() {
  // Runs in the page's own world, where Silo's player makes these calls.
  const install = () => {
    const risky = (type) => /video\/x-matroska|\b(hev1|hvc1|dvh1|dvhe)\b|\bavc[13]\.(6e|7a|f4)/i.test(String(type || ""));
    // Silo's own decode engine plays originals outside the <video> element and
    // is on by default. It needs VideoDecoder; without it Silo leaves the
    // engine off, whatever its "This browser" setting says.
    window.VideoDecoder = undefined;
    const ms = window.MediaSource;
    if (ms && ms.isTypeSupported) {
      const isTypeSupported = ms.isTypeSupported.bind(ms);
      ms.isTypeSupported = (type) => (risky(type) ? false : isTypeSupported(type));
    }
    const proto = HTMLMediaElement.prototype;
    const canPlayType = proto.canPlayType;
    proto.canPlayType = function (type) {
      return risky(type) ? "" : canPlayType.call(this, type);
    };
    const mc = navigator.mediaCapabilities;
    if (mc && mc.decodingInfo) {
      const decodingInfo = mc.decodingInfo.bind(mc);
      mc.decodingInfo = (config) =>
        risky(config && config.video && config.video.contentType)
          ? Promise.resolve({ supported: false, smooth: false, powerEfficient: false, configuration: config })
          : decodingInfo(config);
    }
  };
  // Chromium plays some files with sound and subtitles but no picture, and
  // reports no error, so Silo never tries another stream. When a playing
  // video has decoded no frames after a few seconds, report it the way a
  // decode error is reported; Silo then switches to a stream that plays.
  const watchForMissingPicture = () => {
    const flagged = new WeakMap();
    setInterval(() => {
      if (!location.pathname.startsWith("/watch/")) return;
      for (const v of document.querySelectorAll("video")) {
        const src = v.currentSrc || v.src;
        if (!src || flagged.get(v) === src) continue;
        // Silo's decode engine reports its own failures and owns these members.
        if (Object.hasOwn(v, "error")) continue;
        const noPicture =
          !v.paused && v.readyState >= 2 && v.currentTime >= 4 && v.videoWidth === 0 && v.webkitDecodedFrameCount === 0;
        if (!noPicture || !(v.webkitAudioDecodedByteCount > 0)) continue;
        flagged.set(v, src);
        console.warn("[zephyr] no video frames decoded; asking Silo for another stream");
        Object.defineProperty(v, "error", {
          configurable: true,
          get: () => ({ code: 3, message: "Zephyr: the video track could not be decoded (sound only)" }),
        });
        try {
          v.dispatchEvent(new Event("error"));
        } finally {
          delete v.error;
        }
      }
    }, 1000);
  };
  try {
    contextBridge.executeInMainWorld({ func: install });
    contextBridge.executeInMainWorld({ func: watchForMissingPicture });
  } catch (err) {
    console.warn("[zephyr] couldn't set up compatible playback:", err);
  }
}

// ── Playing with mpv ────────────────────────────────────────────────────────
// Silo opens its player at /watch/<id>. Zephyr notes the address, with what
// the Play button asked for, stays on the page, and plays it with mpv.
// Watch Parties stay in Silo's own player.
function playWithMpv() {
  const install = (open, listen) => {
    const pushState = history.pushState;
    let passThrough = false;

    // Silo's player also starts by itself, before the address changes. Its
    // controller, found among the page's React components, stops it again.
    const stopSilosPlayer = () => {
      const root = [...document.querySelectorAll("body > *")].find((e) => Object.keys(e).some((k) => k.startsWith("__reactContainer$")));
      const container = root && root[Object.keys(root).find((k) => k.startsWith("__reactContainer$"))];
      const stack = [container?.stateNode?.current];
      while (stack.length) {
        const fiber = stack.pop();
        if (!fiber) continue;
        const value = fiber.memoizedProps?.value;
        if (typeof value?.stopPlayback === "function" && typeof value.startPlayback === "function" && "hasDetachedPlayback" in value) {
          value.stopPlayback();
          return true;
        }
        stack.push(fiber.sibling, fiber.child);
      }
      return false;
    };
    // Nor may it start a second playback on the server in that moment.
    // Watch Parties do play in this window.
    const fetch = window.fetch;
    window.fetch = function (input, init) {
      const starts = typeof init?.body === "string" && init.body.includes('"client_playback_context"');
      if (starts && !passThrough && !/^\/(watch|rooms)\//.test(location.pathname)) {
        return Promise.reject(new DOMException("Zephyr plays this with mpv.", "AbortError"));
      }
      return fetch.call(this, input, init);
    };

    history.pushState = function (state, unused, url) {
      const target = url == null ? null : new URL(url, location.href);
      const isWatch =
        target && target.origin === location.origin && /^\/watch\/[^/]+$/.test(target.pathname) && !target.searchParams.has("room_id");
      if (!isWatch || passThrough) return pushState.call(this, state, unused, url);
      const session = {};
      for (let i = 0; i < sessionStorage.length; i++) session[sessionStorage.key(i)] = sessionStorage.getItem(sessionStorage.key(i));
      open({ href: target.pathname + target.search, state: JSON.parse(JSON.stringify(state ?? null)), session });
      if (!stopSilosPlayer()) {
        // An unfamiliar Silo: let it leave its player page the usual way.
        pushState.call(this, state, unused, url);
        setTimeout(() => history.back(), 0);
        return;
      }
      // For this error, and only this one, Silo's router drops the navigation
      // and leaves the page as it is.
      throw new DOMException("Zephyr plays this with mpv.", "DataCloneError");
    };
    const go = (href, state) => {
      pushState.call(history, state, "", href);
      dispatchEvent(new PopStateEvent("popstate", { state }));
    };
    // The page behind the video stays quiet: no theme music, no audiobook.
    let quiet = false;
    const playing = new Set();
    const play = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () {
      if (quiet) return Promise.reject(new DOMException("A video is playing in Zephyr's player.", "NotAllowedError"));
      playing.add(this);
      this.addEventListener("pause", () => playing.delete(this), { once: true });
      return play.call(this);
    };
    listen((type, href, state) => {
      if (type === "started") {
        quiet = true;
        for (const element of playing) element.pause();
      } else if (type === "ended") {
        quiet = false;
      } else if (type === "fallback") {
        // mpv didn't start: use Silo's own player for the rest of the session.
        passThrough = true;
        go(href, state);
      } else if (href !== location.pathname + location.search) {
        // The player moved on, to the next episode for one. That page takes
        // this one's place, as when picking an episode, so Back still leaves.
        const isItem = (path) => path.startsWith("/item/");
        if (isItem(href) && isItem(location.pathname)) {
          const state = { usr: null, key: Math.random().toString(36).slice(2, 10), idx: history.state?.idx };
          history.replaceState(state, "", href);
          dispatchEvent(new PopStateEvent("popstate", { state }));
        } else {
          go(href, null);
        }
      }
    });
  };
  try {
    contextBridge.executeInMainWorld({
      func: install,
      args: [
        (request) => ipcRenderer.send("mpv:open", request),
        (callback) => {
          ipcRenderer.on("mpv:started", () => callback("started", null, null));
          ipcRenderer.on("mpv:ended", () => callback("ended", null, null));
          ipcRenderer.on("mpv:fallback", (_e, href, state) => callback("fallback", href, state));
          ipcRenderer.on("mpv:left", (_e, href) => callback("left", href, null));
        },
      ],
    });
  } catch (err) {
    console.warn("[zephyr] couldn't set up mpv playback:", err);
  }
}

// ── "Open File Source" in Silo's item menus ─────────────────────────────────
// Wherever Silo shows "Match Item" (the search icon) to admins and metadata
// curators, on a show or movie page and in the ⋮ menu on posters, Zephyr adds
// its own entry right after it, styled like its neighbours, that opens the
// item's files in Zephyr's file manager.
function addOpenFileSource() {
  const MARK = "data-zephyr-open-source";
  const FOLDER_ICON =
    '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" width="16" height="16" class="size-4"><path d="m6 14 1.5-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.54 6a2 2 0 0 1-1.95 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2"/></svg>';

  const ITEM_HREF = /^\/item\/([^/?#]+)/;

  function pageItem() {
    const m = ITEM_HREF.exec(location.pathname);
    if (!m) return null;
    const h1 = document.querySelector("main h1, h1");
    const title = (h1 && h1.textContent.trim()) || document.title.replace(/\s*[—-]\s*Silo$/, "");
    return { id: decodeURIComponent(m[1]), title };
  }

  /** The item a poster's ⋮ menu belongs to: its trigger sits inside the card, next to the card's link. */
  function cardItem(menuItem) {
    const menu = menuItem.closest('[role="menu"]');
    if (!menu || !menu.id) return null;
    const trigger = document.querySelector(`[aria-controls="${CSS.escape(menu.id)}"]`);
    // Stay within the card: a few levels up from the ⋮ button. On a show or
    // movie page the menu's button is far from any poster, so this finds
    // nothing there and the page's own item is used instead.
    let depth = 0;
    for (let el = trigger?.parentElement; el && el !== document.body && depth < 6; el = el.parentElement, depth++) {
      const link = el.querySelector('a[href^="/item/"]');
      if (!link) continue;
      const m = ITEM_HREF.exec(new URL(link.href, location.href).pathname);
      if (!m) return null;
      const img = el.querySelector("img[alt]");
      const title = (link.getAttribute("aria-label") || link.textContent || img?.alt || "").trim();
      return { id: decodeURIComponent(m[1]), title };
    }
    return null;
  }

  function inject(matchButton, item) {
    if (matchButton.nextElementSibling?.hasAttribute(MARK)) return;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.setAttribute("role", "menuitem");
    btn.setAttribute(MARK, "");
    btn.className = matchButton.className;
    btn.innerHTML = FOLDER_ICON;
    btn.append(document.createTextNode("Open File Source"));
    btn.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      // Close Silo's menu the way it closes itself on Escape.
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      ipcRenderer.invoke("files:openItem", item.id, item.title).catch(() => {});
    });
    matchButton.after(btn);
  }

  function scan() {
    for (const el of document.querySelectorAll('[role="menuitem"]')) {
      if (el.hasAttribute(MARK) || !el.querySelector("svg.lucide-search")) continue;
      // A poster's ⋮ menu is a Radix dropdown and belongs to its card; the
      // show/movie page's own menu is not, and belongs to the page's title.
      const item = el.closest('[data-slot="dropdown-menu-content"]') ? cardItem(el) : pageItem();
      if (item) inject(el, item);
    }
  }

  const start = () => {
    new MutationObserver(scan).observe(document.body, { childList: true, subtree: true });
    scan();
  };
  if (document.body) start();
  else window.addEventListener("DOMContentLoaded", start, { once: true });
}

// ── Version in the admin panel ──────────────────────────────────────────────
// Silo's admin sidebar ends with a box naming the server's build. Zephyr adds
// one like it with its own version.
function addVersionToAdmin() {
  const MARK = "data-zephyr-version";
  const version = ipcRenderer.sendSync("silo:version");

  function scan() {
    if (!location.pathname.startsWith("/admin")) return;
    // Both the sidebar and, in a narrow window, the drawer that replaces it.
    for (const sidebar of document.querySelectorAll("aside[data-layout]")) {
      if (sidebar.querySelector(`[${MARK}]`)) continue;
      const build = sidebar.querySelector(":scope > div:last-child > div:first-child");
      if (build?.childElementCount !== 2 || !build.lastElementChild.classList.contains("font-mono")) continue;
      const box = build.cloneNode(true);
      box.setAttribute(MARK, "");
      box.firstElementChild.textContent = "Zephyr";
      box.lastElementChild.textContent = version;
      box.lastElementChild.removeAttribute("title");
      build.after(box);
    }
  }

  const start = () => {
    new MutationObserver(scan).observe(document.body, { childList: true, subtree: true });
    scan();
  };
  if (document.body) start();
  else window.addEventListener("DOMContentLoaded", start, { once: true });
}

// ── Back on an episode's page ───────────────────────────────────────────────
// Silo's "Back to <series>" leads to the season's page, which looks the same
// as the episode's. In Zephyr it goes back to the page before this one.
function makeBackGoBack() {
  // The only link of this shape is the episode page's.
  const BACK = 'a.glass.absolute.start-4.top-4[href^="/item/"]';
  const LABEL = "← Back";

  document.addEventListener(
    "click",
    (event) => {
      if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      if (!event.target.closest?.(BACK)) return;
      // Opened directly, there is nothing to go back to: follow Silo's link.
      if (!window.navigation?.canGoBack) return;
      event.preventDefault();
      event.stopPropagation();
      history.back();
    },
    true,
  );

  function scan() {
    if (!location.pathname.startsWith("/item/")) return;
    const link = document.querySelector(BACK);
    if (link && link.textContent !== LABEL) link.textContent = LABEL;
  }

  const start = () => {
    new MutationObserver(scan).observe(document.body, { childList: true, subtree: true });
    scan();
  };
  if (document.body) start();
  else window.addEventListener("DOMContentLoaded", start, { once: true });
}

// ── Episodes in rows ────────────────────────────────────────────────────────
// Silo lists a season's episodes in one row that scrolls sideways. In Zephyr
// they fill the window's width, three rows high, and the rest scroll down.
function showEpisodesInRows() {
  const ROWS = 3;
  // The season tabs are a carousel too, further inside.
  const VIEWPORT = ".episode-detail-navigation > .embla__viewport";
  const LIST = `${VIEWPORT} > .embla__container`;
  const CSS_TEXT = `
    ${VIEWPORT} { overflow: hidden auto; scrollbar-width: thin; }
    ${LIST} {
      display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 17rem), 1fr));
      transform: none !important; cursor: auto;
    }
    ${LIST} > .embla__slide { width: auto; min-width: 0; transform: none !important; }
    /* The arrows that move the row sideways. */
    .episode-detail-navigation:has(> .embla__viewport) > :first-child > .ms-auto > .hidden.gap-2 { display: none !important; }
  `;

  let viewport = null;
  let revealed = null;

  function fit() {
    const list = viewport?.firstElementChild;
    if (!list?.firstElementChild) return;
    const top = list.getBoundingClientRect().top;
    const rows = [...new Set([...list.children].map((slide) => Math.round(slide.getBoundingClientRect().top - top)))];
    if (rows.length <= ROWS) {
      viewport.style.maxHeight = "";
      return;
    }
    const { paddingTop, paddingBottom } = getComputedStyle(viewport);
    const gap = parseFloat(getComputedStyle(list).rowGap) || 0;
    viewport.style.maxHeight = `${rows[ROWS] - gap + parseFloat(paddingTop) + parseFloat(paddingBottom)}px`;
  }

  /** Scrolls the list, and not the page, until the current episode is in view. */
  function revealCurrent() {
    const slide = viewport?.querySelector('[aria-current="true"]')?.closest(".embla__slide");
    if (!slide) return;
    const box = viewport.getBoundingClientRect();
    const card = slide.getBoundingClientRect();
    if (card.top < box.top) viewport.scrollTop += card.top - box.top;
    else if (card.bottom > box.bottom) viewport.scrollTop += card.bottom - box.bottom;
  }

  const resized = new ResizeObserver(fit);

  function scan() {
    const found = document.querySelector(VIEWPORT);
    if (found !== viewport) {
      resized.disconnect();
      viewport = found;
      revealed = null;
      if (!viewport) return;
      resized.observe(viewport.firstElementChild);
      fit();
    }
    // Once for each current episode, so that it doesn't undo the viewer's scrolling.
    const current = viewport?.querySelector('[aria-current="true"]')?.closest(".embla__slide")?.dataset.episode;
    if (!current || current === revealed) return;
    revealed = current;
    fit();
    revealCurrent();
  }

  // Silo's carousel turns a drag into sideways scrolling and drops the click after it.
  for (const type of ["mousedown", "touchstart"]) {
    document.addEventListener(type, (event) => event.target.closest?.(VIEWPORT) && event.stopPropagation(), {
      capture: true,
      passive: true,
    });
  }
  // Silo's button for the next episode to watch scrolls its row to it.
  document.addEventListener("click", (event) => {
    const section = event.target.closest?.("button")?.closest(".episode-detail-navigation");
    if (section && !event.target.closest(VIEWPORT)) setTimeout(revealCurrent, 100);
  });

  const start = () => {
    webFrame.insertCSS(CSS_TEXT);
    new MutationObserver(scan).observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["aria-current"],
    });
    scan();
  };
  if (document.body) start();
  else window.addEventListener("DOMContentLoaded", start, { once: true });
}
