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
      cancelMove: () => ipcRenderer.invoke("files:cancelMove"),
      onProgress: (cb) => ipcRenderer.on("files:progress", (_e, progress) => cb(progress)),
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
  addLibraryActions();
  addVersionToAdmin();
  addZephyrToAdmin();
  drawWholePages();
  makeBackGoBack();
  addSeriesPageButton();
  showEpisodesInRows();
  markDualAudio();
  if (window.top === window && ipcRenderer.sendSync("mpv:enabled")) playWithMpv();
}

// ── Page crash ──────────────────────────────────────────────────────────────
// Silo lets the browser skip drawing sections that are off screen
// (content-visibility). Since Electron 45.8.2, Chromium stops the whole page
// when it finds a size container whose styles it skipped and never finished,
// which needs such a section. The sections are drawn right away instead; the
// containment that content-visibility brings along stays, as Silo relies on it.
function drawWholePages() {
  const SECTIONS = '.media-carousel, .detail-supporting-content > *, [class*="[content-visibility:auto]"]';
  const start = () =>
    webFrame.insertCSS(`:is(${SECTIONS}) { content-visibility: visible !important; contain: layout style paint; }`);
  if (document.head) start();
  else window.addEventListener("DOMContentLoaded", start, { once: true });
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
      if (!/^\/(live\/)?watch(\/|$)/.test(location.pathname)) return;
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
    // Watch Parties and TV channels do play in this window.
    const fetch = window.fetch;
    window.fetch = function (input, init) {
      const starts = typeof init?.body === "string" && init.body.includes('"client_playback_context"');
      if (starts && !passThrough && !/^\/(watch|rooms|live)(\/|$)/.test(location.pathname)) {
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
      // Close Silo's menu, and the one it came from, the way they close on
      // Escape. Silo takes an Escape from outside a menu, or one that can't be
      // claimed, for "Back" and leaves the page.
      const escape = (menu) =>
        menu?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      escape(btn);
      setTimeout(() => escape(document.querySelector('[role="menu"]')), 100);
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

// ── Add to Collection, and scanning from the sidebar ────────────────────────
// Silo offers Add to Collection only on a title's own page. Zephyr adds it to
// the ⋮ menu on posters too, in the library and everywhere else, after "Add to
// Watchlist". The window it opens does what Silo's does: a tick saves at once.
//
// A right click on a library in the sidebar opens a menu that scans it, as the
// admin panel's list of libraries does. Only admins get it.
function addLibraryActions() {
  // Runs in the page's own world, where React's data and Silo's requests are.
  const install = () => {
    const MARK = "data-zephyr-collection";
    const ICON =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" class="size-4"><path d="M12 10v6"/><path d="M9 13h6"/><path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/></svg>';
    const SCAN_ICON =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" class="text-muted-foreground size-4 shrink-0"><path d="M3 7V5a2 2 0 0 1 2-2h2"/><path d="M17 3h2a2 2 0 0 1 2 2v2"/><path d="M21 17v2a2 2 0 0 1-2 2h-2"/><path d="M7 21H5a2 2 0 0 1-2-2v-2"/><path d="M7 12h10"/></svg>';
    const STOP_ICON =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" class="text-muted-foreground size-4 shrink-0"><circle cx="12" cy="12" r="10"/><rect x="9" y="9" width="6" height="6" rx="1"/></svg>';
    const CSS_TEXT = `
      dialog {
        box-sizing: border-box; width: min(32.5rem, calc(100vw - 2rem)); max-height: calc(100vh - 2rem); margin: auto; padding: 1.5rem;
        overflow: auto; color: var(--foreground); background: var(--card); border: 1px solid var(--border); border-radius: 1rem;
        font: 0.875rem/1.5 inherit;
      }
      dialog::backdrop { background: rgb(0 0 0 / 0.6); }
      h2 { margin: 0; font-size: 1.125rem; font-weight: 600; }
      p { margin: 0; color: var(--muted-foreground); }
      .title { margin-top: 0.125rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      ul { margin: 1rem 0; padding: 0.375rem; max-height: 17.5rem; overflow-y: auto; list-style: none; border: 1px solid var(--border); border-radius: 1rem; }
      ul:empty { display: none; }
      label { display: flex; align-items: center; gap: 0.75rem; padding: 0.625rem 0.75rem; border-radius: 0.75rem; cursor: pointer; }
      label:hover { background: var(--accent); }
      label > span:first-of-type { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 600; }
      label > span:last-of-type { flex: none; font-size: 0.8125rem; color: var(--muted-foreground); }
      input[type="checkbox"] { flex: none; width: 1.125rem; height: 1.125rem; margin: 0; accent-color: var(--primary); }
      form { display: flex; gap: 0.5rem; margin-top: 1rem; }
      input[type="text"] {
        flex: 1; min-width: 0; padding: 0.5rem 0.75rem; font: inherit; color: inherit;
        background: var(--background); border: 1px solid var(--border); border-radius: 0.625rem;
      }
      button { padding: 0.5rem 1rem; font: inherit; font-weight: 600; color: inherit; background: none; border: 1px solid var(--border); border-radius: 0.625rem; cursor: pointer; }
      button.main { color: var(--primary-foreground); background: var(--primary); border-color: transparent; }
      button:disabled { opacity: 0.45; cursor: default; }
      :is(input, button):focus-visible { outline: 2px solid var(--ring, currentColor); outline-offset: 2px; }
      footer { display: flex; align-items: center; justify-content: space-between; gap: 1rem; margin-top: 1rem; }
      .problem { color: var(--destructive, #f87171); }
    `;

    // The server wants the headers that Silo signs its own requests with.
    let headers = null;
    const fetch = window.fetch;
    window.fetch = function (input, init) {
      const sent = init?.headers;
      if (sent?.Authorization && sent["X-Profile-Id"] && new URL(input?.url || input, location.href).origin === location.origin) {
        headers = {};
        for (const name of ["Authorization", "X-Profile-Id", "X-Profile-Token"]) if (sent[name]) headers[name] = sent[name];
      }
      return fetch.apply(this, arguments);
    };

    /** Reads `pick(props, fiber)` from the nearest React component around an element that has it. */
    function fromReact(element, pick) {
      const key = Object.keys(element).find((k) => k.startsWith("__reactFiber$"));
      for (let fiber = key && element[key]; fiber; fiber = fiber.return) {
        const found = pick(fiber.memoizedProps || {}, fiber);
        if (found) return found;
      }
      return null;
    }

    /** Silo's store of what it has read from the server. */
    const queriesOf = (element) => fromReact(element, (props) => props.client?.invalidateQueries && props.client);

    async function request(queries, method, path, body) {
      const send = () =>
        fetch(`/api/v2/${path}`, {
          method,
          headers: { ...headers, ...(body && { "Content-Type": "application/json" }) },
          body: body && JSON.stringify(body),
        });
      let res = await send();
      if (res.status === 401) {
        // The sign-in ran out. Silo renews it for its own next request.
        await queries?.refetchQueries({ type: "active" });
        res = await send();
      }
      const answer = await res.json().catch(() => null);
      if (!res.ok) throw new Error(answer?.detail || answer?.title || `the server answered ${res.status}`);
      return answer;
    }

    const make = (tag, properties = {}, ...children) => {
      const node = Object.assign(document.createElement(tag), properties);
      node.append(...children);
      return node;
    };

    function openDialog({ id, title }, queries) {
      const ask = (method, path, body) => request(queries, method, `collections${path}`, body);
      const item = encodeURIComponent(id);
      const host = make("div");
      const status = make("p", { textContent: "Loading your collections…" });
      status.setAttribute("role", "status");
      const list = make("ul");
      const name = make("input", { type: "text", placeholder: "New collection", ariaLabel: "Name of a new collection", autocomplete: "off", maxLength: 200 });
      const create = make("button", { type: "submit", textContent: "Create and add", disabled: true });
      const form = make("form", {}, name, create);
      const done = make("button", { type: "button", className: "main", textContent: "Done" });
      const dialog = make("dialog", { ariaLabel: "Add to a collection" },
        make("h2", { textContent: "Add to a collection" }), make("p", { className: "title", textContent: title }),
        list, form, make("footer", {}, status, done));
      host.attachShadow({ mode: "closed" }).append(make("style", { textContent: CSS_TEXT }), dialog);

      const say = (text, problem = false) => {
        status.textContent = text;
        status.className = problem ? "problem" : "";
      };
      const count = () => {
        const ticked = list.querySelectorAll(":checked").length;
        say(!list.childElementCount ? "You have no collections yet." : ticked ? `In ${ticked} collection${ticked === 1 ? "" : "s"}` : "Not in any collection");
      };
      const changed = () => queries?.invalidateQueries({ queryKey: ["collections"] }); // Silo's own lists

      function addRow(collection, first) {
        const box = make("input", { type: "checkbox", checked: !!collection.contains });
        let size = collection.item_count || 0;
        const titles = make("span");
        const showSize = () => {
          titles.textContent = `${size} title${size === 1 ? "" : "s"}`;
        };
        showSize();
        box.addEventListener("change", async () => {
          const add = box.checked;
          box.disabled = true;
          try {
            await ask(add ? "PUT" : "DELETE", `/${encodeURIComponent(collection.id)}/items/${item}`, add ? { position: 0 } : undefined);
            size = Math.max(0, size + (add ? 1 : -1));
            showSize();
            count();
            changed();
          } catch (err) {
            box.checked = !add;
            say(`Couldn't ${add ? "add it to" : "remove it from"} ${collection.name}: ${err.message}`, true);
          }
          box.disabled = false;
          box.focus();
        });
        const row = make("li", {}, make("label", {}, box, make("span", { textContent: collection.name }), titles));
        if (first) list.prepend(row);
        else list.append(row);
        return box;
      }

      name.addEventListener("input", () => {
        create.disabled = !name.value.trim();
      });
      form.addEventListener("submit", async (event) => {
        event.preventDefault();
        const wanted = name.value.trim();
        if (!wanted || create.disabled) return;
        create.disabled = true;
        try {
          const made = await ask("POST", "", { name: wanted, collection_type: "manual" });
          name.value = "";
          const box = addRow(made, true);
          box.click(); // adds the title as a tick does
        } catch (err) {
          say(`Couldn't make the collection: ${err.message}`, true);
          create.disabled = false;
        }
      });
      done.addEventListener("click", () => dialog.close());
      dialog.addEventListener("click", (event) => event.target === dialog && dialog.close()); // the backdrop, or the edge
      dialog.addEventListener("close", () => host.remove());
      dialog.addEventListener("keydown", (event) => event.stopPropagation()); // Silo's own shortcuts

      document.body.append(host);
      dialog.showModal();
      ask("GET", `?contains_item=${item}`).then(
        ({ items }) => {
          // As in Silo: only your own, and not the ones that fill themselves.
          for (const collection of items) {
            if (collection.collection_type === "manual" && collection.creator_profile_id === headers["X-Profile-Id"]) addRow(collection);
          }
          count();
        },
        (err) => say(`Couldn't load your collections: ${err.message}`, true),
      );
    }

    /** The menu's own entry of this name, whatever the language. */
    const entry = (menu, key) =>
      [...menu.querySelectorAll('[role="menuitem"]')].find((el) => !el.hasAttribute(MARK) && fromReact(el, (props, fiber) => props.role === "menu" ? "none" : fiber.key) === key);

    function scan() {
      for (const menu of document.querySelectorAll('[data-slot="dropdown-menu-content"][role="menu"]')) {
        if (menu.querySelector(`[${MARK}]`)) continue;
        // Silo shows these for titles of the library, and not for seasons and episodes.
        const after = entry(menu, "toggleWatchlist") || entry(menu, "toggleFavorite");
        if (!after) continue;
        const title = fromReact(after, (props) => props.contentId && props.mediaType && { id: props.contentId, type: props.mediaType, title: props.itemTitle });
        if (!title || title.type === "season" || title.type === "episode") continue;
        const queries = queriesOf(after);
        const button = make("button", { type: "button", className: after.className, tabIndex: -1 });
        button.setAttribute("role", "menuitem");
        button.setAttribute(MARK, "");
        button.innerHTML = ICON;
        button.append("Add to Collection");
        button.style.width = "100%";
        button.addEventListener("pointermove", () => button.focus({ preventScroll: true }));
        button.addEventListener("pointerleave", () => menu.focus({ preventScroll: true }));
        button.addEventListener("click", (event) => {
          event.preventDefault();
          event.stopPropagation();
          // Close Silo's menu the way it closes itself on Escape.
          button.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
          setTimeout(() => openDialog(title, queries), 50);
        });
        after.after(button);
      }
    }

    // Silo's own look for menus.
    const PANEL = "border-border bg-popover text-popover-foreground z-50 rounded-md border shadow-md";
    let notice = null;
    function say(text) {
      notice?.remove();
      notice = make("div", { className: `${PANEL} fixed px-4 py-3 text-sm`, textContent: text });
      notice.setAttribute("role", "status");
      Object.assign(notice.style, { right: "1.5rem", bottom: "1.5rem", maxWidth: "24rem" });
      document.body.append(notice);
      const mine = notice;
      setTimeout(() => mine.remove(), 5000);
    }

    let closeMenu = null;
    function openLibraryMenu(link, id, at) {
      closeMenu?.();
      const name = link.textContent.trim();
      const queries = queriesOf(link);
      // The server keeps this list up to date for admins.
      const scanning = (queries?.getQueryData(["admin", "activeScans"]) || []).some((run) => String(run.library_id) === id);
      const item = make("button", {
        type: "button",
        className: "focus:bg-accent focus:text-accent-foreground flex w-full cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-sm outline-hidden select-none",
      });
      item.setAttribute("role", "menuitem");
      item.innerHTML = scanning ? STOP_ICON : SCAN_ICON;
      item.append(scanning ? "Stop Scan" : "Scan Library");
      const menu = make("div", { className: `${PANEL} fixed p-1`, ariaLabel: name, tabIndex: -1 }, item);
      menu.setAttribute("role", "menu");
      menu.style.minWidth = "8rem";
      // A click beside the menu closes it and does nothing else.
      const beside = make("div", { className: "fixed inset-0 z-50" });
      document.body.append(beside, menu);
      menu.style.left = `${Math.min(at.x, innerWidth - menu.offsetWidth - 8)}px`;
      menu.style.top = `${Math.min(at.y, innerHeight - menu.offsetHeight - 8)}px`;
      item.focus({ preventScroll: true });

      const close = () => {
        closeMenu = null;
        beside.remove();
        menu.remove();
        removeEventListener("blur", close);
        removeEventListener("resize", close);
      };
      closeMenu = close;
      addEventListener("blur", close);
      addEventListener("resize", close);
      for (const type of ["click", "contextmenu", "wheel"]) beside.addEventListener(type, close, { passive: true });
      for (const el of [beside, menu]) el.addEventListener("contextmenu", (event) => event.preventDefault());
      menu.addEventListener("keydown", (event) => {
        event.stopPropagation(); // Silo's own shortcuts
        if (event.key !== "Escape" && event.key !== "Tab") return;
        event.preventDefault();
        close();
        link.focus({ preventScroll: true });
      });
      item.addEventListener("click", async () => {
        close();
        try {
          await request(queries, "POST", scanning ? "scan/cancel" : "scan", { library_id: id });
          say(scanning ? `Stopping the scan of ${name}.` : `Scanning ${name}. New files show up as they are found.`);
        } catch (err) {
          say(`Couldn't ${scanning ? "stop the scan of" : "scan"} ${name}: ${err.message}`);
        }
      });
    }

    document.addEventListener("contextmenu", (event) => {
      const link = event.target.closest?.('aside a[href^="/library/"]');
      const id = link && /^\/library\/(\d+)$/.exec(new URL(link.href).pathname)?.[1];
      // Silo shows this link to those who may scan.
      if (!id || !headers || !link.closest("aside").querySelector('a[href="/admin"]')) return;
      event.preventDefault();
      // The keyboard's menu key gives the middle of the link, or nothing.
      const box = link.getBoundingClientRect();
      openLibraryMenu(link, id, event.clientX || event.clientY ? { x: event.clientX, y: event.clientY } : { x: box.left + 12, y: box.bottom });
    });

    const start = () => {
      new MutationObserver(scan).observe(document.body, { childList: true, subtree: true });
      scan();
    };
    if (document.body) start();
    else window.addEventListener("DOMContentLoaded", start, { once: true });
  };
  try {
    contextBridge.executeInMainWorld({ func: install });
  } catch (err) {
    console.warn("[zephyr] couldn't add Add to Collection and the scan menu:", err);
  }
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

// ── Zephyr in the admin panel ───────────────────────────────────────────────
// Entries at the end of Silo's admin sidebar open pages of Zephyr's own in
// place of Silo's: the user's mpv.conf with a list of mpv's keys, and the
// remote control. They sit in closed shadow roots, so that the server's page
// can't read them or fill them in.
function addZephyrToAdmin() {
  const ITEM = "data-zephyr-item";
  const OPEN = "zephyrPage"; // <html data-zephyr-page="mpv"> while that page shows
  const PAGE_CSS = `
    html[data-zephyr-page] #main-content > :not([data-zephyr-host]) { display: none !important; }
    html[data-zephyr-page] aside[data-layout] nav [aria-current="page"]:not([${ITEM}]) {
      background: none !important; color: var(--muted-foreground) !important;
    }
    html[data-zephyr-page] aside[data-layout] nav [aria-current="page"]:not([${ITEM}]) > .absolute { display: none !important; }
    [${ITEM}][aria-current="page"] { background: var(--accent) !important; color: var(--primary) !important; }
  `;
  const MPV_ICON = '<path d="M10 8h.01M12 12h.01M14 8h.01M16 12h.01M18 8h.01M6 8h.01M7 16h10M8 12h.01"/><rect width="20" height="16" x="2" y="4" rx="2"/>';
  const REMOTE_ICON = '<rect width="14" height="20" x="5" y="2" rx="2" ry="2"/><path d="M12 18h.01"/>';
  const TEXT_ICON = '<path d="m15 16 2.536-7.328a1.02 1.02 0 0 1 1.928 0L22 16"/><path d="M15.697 14h5.606"/><path d="m2 16 4.039-9.69a.5.5 0 0 1 .923 0L11 16"/><path d="M3.304 13h6.392"/>';
  const TEXT_SIZES = [1, 1.1, 1.25, 1.5, 1.75, 2, 2.5];
  const EXAMPLE = [
    "# One option per line, for example:", "", "# Sharper scaling, for a strong graphics card", "profile=high-quality", "",
    "# Smoother motion", "video-sync=display-resample", "interpolation=yes", "", "# Subtitles further from the bottom edge", "sub-margin-y=60",
  ].join("\n");
  const SHADOW_CSS = `
    :host { display: block; max-width: 60rem; color: var(--foreground); font: 0.875rem/1.5 inherit; }
    h1 { margin: 0; font-size: 1.5rem; font-weight: 700; letter-spacing: -0.02em; }
    p { margin: 0.25rem 0 0; color: var(--muted-foreground); }
    section, details { margin-top: 1.5rem; border: 1px solid var(--border); border-radius: 1rem; background: var(--card); padding: 1.25rem; }
    h2, summary { margin: 0; font-size: 1rem; font-weight: 600; }
    code, textarea, kbd { font-family: ui-monospace, "JetBrains Mono", monospace; font-size: 0.8125rem; }
    textarea {
      box-sizing: border-box; display: block; width: 100%; min-height: 18rem; margin-top: 1rem; padding: 0.75rem; resize: vertical;
      color: inherit; background: var(--background); border: 1px solid var(--border); border-radius: 0.625rem; line-height: 1.6; tab-size: 4;
    }
    textarea::placeholder { color: var(--muted-foreground); opacity: 0.6; }
    :is(textarea, input, button, summary, a):focus-visible { outline: 2px solid var(--ring, currentColor); outline-offset: 2px; }
    .actions { display: flex; flex-wrap: wrap; align-items: center; gap: 0.75rem; margin-top: 1rem; }
    button {
      padding: 0.5rem 1rem; border: 1px solid var(--border); border-radius: 0.625rem; font: inherit; font-weight: 600; cursor: pointer;
      color: inherit; background: none;
    }
    button.main { color: var(--primary-foreground); background: var(--primary); border-color: transparent; }
    button:disabled { opacity: 0.45; cursor: default; }
    .status { color: var(--muted-foreground); }
    .setting { display: flex; align-items: center; justify-content: space-between; gap: 1rem; }
    .setting + .setting { margin-top: 1.25rem; padding-top: 1.25rem; border-top: 1px solid var(--border); }
    [role="switch"] {
      position: relative; flex: none; width: 2.75rem; height: 1.5rem; padding: 0; border-radius: 1rem; background: color-mix(in srgb, var(--foreground) 22%, transparent);
    }
    [role="switch"]::after {
      content: ""; position: absolute; top: 50%; left: 0.1875rem; width: 1rem; height: 1rem; border-radius: 50%;
      background: var(--foreground); transform: translateY(-50%); transition: left 120ms;
    }
    [role="switch"][aria-checked="true"] { background: var(--primary); }
    [role="switch"][aria-checked="true"]::after { left: 1.4375rem; background: var(--primary-foreground); }
    input {
      box-sizing: border-box; width: 18rem; max-width: 100%; padding: 0.5rem 0.75rem; font: inherit; color: inherit;
      background: var(--background); border: 1px solid var(--border); border-radius: 0.625rem;
    }
    .sizes { display: flex; flex-wrap: wrap; gap: 0.75rem; margin-top: 1rem; }
    .sizes button { display: flex; flex-direction: column; align-items: center; justify-content: flex-end; gap: 0.25rem; min-width: 5.5rem; }
    .sizes b { line-height: 1; }
    .sizes [aria-checked="true"] { color: var(--primary-foreground); background: var(--primary); border-color: transparent; }
    form { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 0.75rem; }
    pre { margin: 0.75rem 0 0; padding: 0.75rem; overflow-x: auto; background: var(--background); border: 1px solid var(--border); border-radius: 0.625rem; user-select: all; }
    ul { margin: 0.75rem 0 0; padding-left: 1.25rem; }
    ul:empty { display: none; }
    a { color: inherit; }
    summary { cursor: pointer; }
    h3 { margin: 1.25rem 0 0.25rem; font-size: 0.75rem; letter-spacing: 0.08em; text-transform: uppercase; color: var(--muted-foreground); }
    table { width: 100%; border-collapse: collapse; }
    td { padding: 0.375rem 0; border-top: 1px solid var(--border); vertical-align: top; }
    tr:first-child td { border-top: 0; }
    td:first-child { width: 40%; padding-right: 1rem; }
    kbd {
      display: inline-block; margin: 0 0.375rem 0.125rem 0; padding: 0 0.4375rem; white-space: nowrap;
      border: 1px solid var(--border); border-bottom-width: 2px; border-radius: 0.375rem; background: var(--background);
    }
  `;

  const make = (tag, properties = {}, ...children) => {
    const node = Object.assign(document.createElement(tag), properties);
    node.append(...children);
    return node;
  };

  function makeHost() {
    const host = make("div");
    host.setAttribute("data-zephyr-host", "");
    return { host, root: host.attachShadow({ mode: "closed" }) };
  }

  function buildMpvPage(config) {
    const { host, root } = makeHost();

    let saved = config.text;
    const editor = make("textarea", { value: saved, placeholder: EXAMPLE, spellcheck: false, autocomplete: "off", ariaLabel: "mpv.conf" });
    const save = make("button", { className: "main", type: "button", textContent: "Save" });
    const undo = make("button", { type: "button", textContent: "Undo changes" });
    const status = make("span", { className: "status", role: "status" });
    const problems = make("ul");
    const refresh = () => {
      save.disabled = undo.disabled = editor.value === saved;
    };
    const changed = () => {
      status.textContent = "";
      problems.replaceChildren();
      refresh();
    };
    editor.addEventListener("input", changed);
    undo.addEventListener("click", () => {
      editor.value = saved;
      changed();
    });
    const store = async (event) => {
      if (!event.isTrusted || save.disabled) return;
      const text = editor.value;
      save.disabled = true;
      const result = await ipcRenderer.invoke("mpv:save-config", text).catch((err) => ({ ok: false, error: err.message }));
      if (result?.ok) saved = text;
      const found = result?.problems || [];
      status.textContent = !result?.ok
        ? `Couldn't save: ${result?.error || "unknown error"}`
        : found.length
          ? "Saved, but mpv skips these lines:"
          : "Saved. It applies from the next video.";
      problems.replaceChildren(...found.map(({ line, message }) => make("li", { textContent: `Line ${line}: ${message}` })));
      refresh();
    };
    save.addEventListener("click", store);
    editor.addEventListener("keydown", (event) => {
      // Silo's own shortcuts stay out of the editor.
      event.stopPropagation();
      if (event.ctrlKey && event.key.toLowerCase() === "s") {
        event.preventDefault();
        store(event);
      }
    });
    refresh();

    const manual = make("a", { href: "https://mpv.io/manual/stable/#options", target: "_blank", rel: "noreferrer", textContent: "mpv's manual" });
    const tables = config.keys.flatMap(({ title, rows }) => [
      make("h3", { textContent: title }),
      make("table", {}, make("tbody", {}, ...rows.map(({ keys, does }) =>
        make("tr", {}, make("td", {}, ...keys.map((key) => make("kbd", { textContent: key }))), make("td", { textContent: does })),
      ))),
    ]);
    const off = !config.usable
      ? "mpv isn't installed on this computer, so Silo's own player is used."
      : !config.enabled
        ? "mpv is off now. Turn it on under Settings → Play Videos with mpv."
        : null;
    root.append(
      make("style", { textContent: SHADOW_CSS }),
      make("h1", { textContent: "mpv" }),
      make("p", { textContent: "Zephyr's video player. These settings are for this computer only, not for the server." }),
      ...(off ? [make("p", { textContent: off })] : []),
      make("section", {},
        make("h2", { textContent: "mpv.conf" }),
        make("p", {}, "Your own mpv options. They win over Zephyr's, and apply from the next video. See ", manual, "."),
        editor,
        make("div", { className: "actions" }, save, undo, status),
        problems,
        make("p", {}, "Saved as ", make("code", { textContent: config.file })),
      ),
      make("details", {},
        make("summary", { textContent: "Keyboard controls" }),
        make("p", { textContent: "They work while a video plays. When a menu is open, the keys move through the menu instead." }),
        ...tables,
        make("p", { textContent: "Not available in Zephyr: mpv's console, its own menus and its statistics page. Playback info (i) shows Silo's panel instead." }),
      ),
    );
    return host;
  }

  function buildRemotePage(first) {
    const { host, root } = makeHost();
    let config = first;

    const toggle = make("button", { type: "button", role: "switch", ariaLabel: "Let phones control Zephyr" });
    const status = make("p", { role: "status" });
    const field = make("input", { type: "text", value: config.name, placeholder: config.defaultName, maxLength: 40, ariaLabel: "Name", autocomplete: "off" });
    const rename = make("button", { type: "submit", textContent: "Save" });
    const command = (text) => make("pre", {}, make("code", { textContent: text }));
    const ufw = command("");
    const firewalld = command("");
    const describe = () => {
      if (!config.usable) return "This needs mpv, which is off or not installed. Turn it on under Settings → Play Videos with mpv.";
      if (config.problem) return `Couldn't start: ${config.problem}`;
      if (!config.enabled) return "Off.";
      if (!config.ready) return "Starting…";
      if (config.phones.length) return `Connected: ${config.phones.join(", ")}`;
      return "On. Phones that use this Silo server can connect.";
    };
    const show = (next) => {
      if (!next) return;
      const untouched = field.value === config.name;
      config = next;
      if (untouched) field.value = config.name;
      toggle.setAttribute("aria-checked", String(config.enabled));
      status.textContent = describe();
      rename.disabled = field.value.trim() === config.name;
      ufw.firstChild.textContent = `sudo ufw allow ${config.port}/tcp`;
      firewalld.firstChild.textContent = `sudo firewall-cmd --permanent --add-service=mdns --add-port=${config.port}/tcp && sudo firewall-cmd --reload`;
    };
    const save = (change) =>
      ipcRenderer.invoke("remote:save", change).then(show, (err) => {
        status.textContent = `Couldn't save: ${err.message}`;
      });
    toggle.addEventListener("click", (event) => event.isTrusted && save({ enabled: !config.enabled }));
    field.addEventListener("input", () => {
      rename.disabled = field.value.trim() === config.name;
    });
    field.addEventListener("keydown", (event) => event.stopPropagation()); // Silo's own shortcuts
    const form = make("form", {}, field, rename);
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (!event.isTrusted) return;
      await save({ name: field.value });
      field.value = config.name;
      show(config);
    });
    ipcRenderer.on("remote:status", (_event, next) => show(next));
    show(config);

    const heading = (title, text) => make("div", {}, make("h2", { textContent: title }), ...(text ? [make("p", { textContent: text })] : []));
    const row = (about, control) => make("div", { className: "setting" }, about, control);
    const about = heading("Let phones control Zephyr");
    about.append(status);
    root.append(
      make("style", { textContent: SHADOW_CSS }),
      make("h1", { textContent: "Remote control" }),
      make("p", { textContent: "Control Zephyr from the Silo app on your phone, as if it were a Silo TV. This setting is for this computer only, not for the server." }),
      make("section", {},
        row(about, toggle),
        row(heading("Name", "What your phone shows in its list of TVs."), form),
      ),
      make("section", {},
        make("h2", { textContent: "How to use it" }),
        make("p", { textContent: "Connect the phone to the same home network, and use the same Silo server in both apps. Then tap the Cast button in the Silo app and pick Zephyr. Videos you start on the phone play here, full screen, while Zephyr is open or in the tray. They count for the profile you use on the phone." }),
        make("p", { textContent: "While this is on, other people on your home network who use this Silo server can control what plays here too." }),
      ),
      make("section", {},
        make("h2", { textContent: "If your phone doesn't find Zephyr or can't connect" }),
        make("p", { textContent: "A firewall on this computer may be in the way. On CachyOS and others with ufw, run this once in a terminal:" }),
        ufw,
        make("p", { textContent: "On Fedora and others with firewalld:" }),
        firewalld,
      ),
    );
    return host;
  }

  function buildTextPage(first) {
    const { host, root } = makeHost();
    const percent = (size) => `${Math.round(size * 100)}%`;
    const now = make("p", { role: "status" });
    const buttons = TEXT_SIZES.map((size) => {
      const letters = make("b", { textContent: "Aa" });
      letters.style.fontSize = `${size}rem`;
      const button = make("button", { type: "button", role: "radio" }, letters, make("span", { textContent: size === 1 ? "Normal" : percent(size) }));
      button.addEventListener("click", (event) => event.isTrusted && ipcRenderer.invoke("textsize:set", size));
      return button;
    });
    const show = (current) => {
      buttons.forEach((button, i) => button.setAttribute("aria-checked", String(Math.abs(TEXT_SIZES[i] - current) < 0.01)));
      now.textContent = `Now ${percent(current)}.`;
    };
    ipcRenderer.on("textsize:changed", (_event, size) => show(size));
    show(first);
    const sizes = make("div", { className: "sizes", ariaLabel: "Text size" }, ...buttons);
    sizes.setAttribute("role", "radiogroup");
    root.append(
      make("style", { textContent: SHADOW_CSS }),
      make("h1", { textContent: "Text size" }),
      make("p", { textContent: "Makes text and everything around it larger in all of Zephyr. This setting is for this computer only, not for the server." }),
      make("section", {}, make("h2", { textContent: "Size" }), now, sizes),
      make("section", {},
        make("h2", { textContent: "From any page" }),
        make("p", {}, "Press ", make("kbd", { textContent: "Ctrl" }), make("kbd", { textContent: "+" }), "for larger, ",
          make("kbd", { textContent: "Ctrl" }), make("kbd", { textContent: "-" }), "for smaller and ",
          make("kbd", { textContent: "Ctrl" }), make("kbd", { textContent: "0" }), "for normal text."),
      ),
    );
    return host;
  }

  const PAGES = [
    { id: "text", label: "Text size", icon: TEXT_ICON, channel: "textsize:get", build: buildTextPage },
    { id: "mpv", label: "mpv", icon: MPV_ICON, channel: "mpv:config", build: buildMpvPage },
    { id: "remote", label: "Remote control", icon: REMOTE_ICON, channel: "remote:status", build: buildRemotePage },
  ];
  const built = new Map(); // kept, with any unsaved text
  const items = () => document.querySelectorAll(`[${ITEM}]`);
  const opened = () => document.documentElement.dataset[OPEN];
  let latest = 0;

  async function open({ id, channel, build }) {
    const turn = ++latest;
    if (!built.has(id)) {
      const config = await ipcRenderer.invoke(channel);
      if (config && !built.has(id)) built.set(id, build(config));
    }
    const main = document.getElementById("main-content");
    if (turn !== latest || !built.has(id) || !main) return;
    for (const page of built.values()) page.remove();
    main.append(built.get(id));
    document.documentElement.dataset[OPEN] = id;
    for (const item of items()) mark(item);
    scrollTo(0, 0);
  }

  function mark(item) {
    if (item.getAttribute(ITEM) === opened()) item.setAttribute("aria-current", "page");
    else item.removeAttribute("aria-current");
  }

  function close() {
    latest++;
    if (!opened()) return;
    delete document.documentElement.dataset[OPEN];
    for (const item of items()) mark(item);
    for (const page of built.values()) page.remove();
  }

  function scan() {
    if (!location.pathname.startsWith("/admin")) return;
    // Both the sidebar and, in a narrow window, the drawer that replaces it.
    for (const sidebar of document.querySelectorAll("aside[data-layout]")) {
      const nav = sidebar.querySelector("nav");
      const group = nav?.querySelector(':scope > [role="group"]');
      const like = group?.querySelector("li > a:not([aria-current])") || nav?.querySelector("li > a:not([aria-current])");
      if (!like?.querySelector("svg") || nav.querySelector(`[${ITEM}]`)) continue;
      const heading = make("h3", { className: group.querySelector("h3")?.className || "", textContent: "Zephyr" });
      const buttons = PAGES.map((entry) => {
        const icon = like.querySelector("svg").cloneNode(false);
        icon.innerHTML = entry.icon;
        const button = make("button", { type: "button", className: like.className },
          make("span", { className: like.querySelector("svg").parentElement.className }, icon), make("span", { textContent: entry.label }));
        button.setAttribute(ITEM, entry.id);
        mark(button);
        button.addEventListener("click", (event) => {
          if (!event.isTrusted) return;
          open(entry).catch((err) => console.error(`[zephyr] couldn't open the ${entry.label} page:`, err));
          // The drawer closes as it does for Silo's own entries.
          if (sidebar.dataset.layout === "drawer") sidebar.parentElement.querySelector(":scope > button")?.click();
        });
        return make("li", {}, button);
      });
      const list = make("ul", { className: group.querySelector("ul")?.className || "" }, ...buttons);
      const section = make("div", {}, heading, list);
      section.setAttribute("role", "group");
      nav.append(section);
    }
  }

  document.addEventListener("click", (event) => event.target.closest?.("aside[data-layout] a[href]") && close(), true);
  window.navigation?.addEventListener("currententrychange", close);

  const start = () => {
    webFrame.insertCSS(PAGE_CSS);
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

// ── Series Page ─────────────────────────────────────────────────────────────
// Next to Back, the pages of an episode and of a season get a button that
// leads to the series' own page.
function addSeriesPageButton() {
  // Runs in the page's own world, where React knows the series.
  const install = () => {
    const MARK = "data-zephyr-series-page";
    const SCREEN = ".series-detail-viewport";
    // The episode page's link and the season page's arrow, both Silo's.
    const BACK = `${SCREEN} a.glass.absolute.start-4.top-4, ${SCREEN} button.glass.absolute.start-2.top-4`;

    /** The address of the series, unless this is its own page. */
    function seriesPage() {
      const screen = document.querySelector(SCREEN);
      const key = screen && Object.keys(screen).find((k) => k.startsWith("__reactFiber$"));
      for (let fiber = key && screen[key], up = 0; fiber && up < 20; fiber = fiber.return, up++) {
        const { item, libraryId } = fiber.memoizedProps || {};
        if (item?.type !== "series" || !item.content_id) continue;
        const path = `/item/${encodeURIComponent(item.content_id)}`;
        if (location.pathname === path || location.pathname === `/item/${item.content_id}`) return null;
        return libraryId === undefined ? path : `${path}?libraryId=${libraryId}`;
      }
      return null;
    }

    function scan() {
      const back = location.pathname.startsWith("/item/") && document.querySelector(BACK);
      const href = back && seriesPage();
      let link = document.querySelector(`[${MARK}]`);
      if (!href) return link?.remove();
      if (link?.parentElement !== back.parentElement) {
        link?.remove();
        link = document.createElement("a");
        link.setAttribute(MARK, "");
        link.className = "glass glass-hover text-foreground absolute z-20 rounded-full px-4 py-2 text-sm font-semibold whitespace-nowrap";
        link.textContent = "Series Page";
        back.parentElement.append(link);
      }
      if (link.getAttribute("href") !== href) link.setAttribute("href", href);
      link.style.left = `${back.offsetLeft + back.offsetWidth + 8}px`;
      link.style.top = `${back.offsetTop + (back.offsetHeight - link.offsetHeight) / 2}px`;
    }

    document.addEventListener("click", (event) => {
      if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      const link = event.target.closest?.(`[${MARK}]`);
      if (!link) return;
      event.preventDefault();
      // Silo's router reads the address again on popstate.
      history.pushState(null, "", link.getAttribute("href"));
      dispatchEvent(new PopStateEvent("popstate", { state: null }));
      scrollTo(0, 0);
    });

    const start = () => {
      new MutationObserver(scan).observe(document.body, { childList: true, subtree: true, characterData: true });
      window.addEventListener("resize", scan);
      scan();
    };
    if (document.body) start();
    else window.addEventListener("DOMContentLoaded", start, { once: true });
  };
  try {
    contextBridge.executeInMainWorld({ func: install });
  } catch (err) {
    console.warn("[zephyr] couldn't add the Series Page button:", err);
  }
}

// ── Episodes in rows ────────────────────────────────────────────────────────
// Silo lists a season's episodes in one row that scrolls sideways. In Zephyr
// they are five across, three rows high, and the rest scroll down. Smaller
// windows get three, two or one across.
function showEpisodesInRows() {
  const ROWS = 3;
  // The season tabs are a carousel too, further inside.
  const VIEWPORT = ".episode-detail-navigation > .embla__viewport";
  const LIST = `${VIEWPORT} > .embla__container`;
  const CSS_TEXT = `
    /* Starts where the show's title does (Silo's .page-shell-wide) and is wide enough for five. */
    @media (min-width: 1280px) {
      .episode-detail-navigation:has(> .embla__viewport) {
        width: auto; max-width: 1744px;
        margin-inline: max(0px, (100% - 1520px) / 2) 0; padding-inline: 52px 40px;
      }
    }
    ${VIEWPORT} { overflow: hidden auto; scrollbar-width: thin; container-type: inline-size; }
    ${LIST} {
      display: grid; grid-template-columns: minmax(0, 1fr);
      transform: none !important; cursor: auto;
    }
    @container (min-width: 34rem) { ${LIST} { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
    @container (min-width: 48rem) { ${LIST} { grid-template-columns: repeat(3, minmax(0, 1fr)); } }
    @container (min-width: 70rem) { ${LIST} { grid-template-columns: repeat(5, minmax(0, 1fr)); } }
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

// ── Dual Audio ──────────────────────────────────────────────────────────────
// Silo's cards show badges such as 1080P and HDR in their corner. Zephyr adds
// "Dual Audio" below them when a video has English and another language. Silo
// tells each card only that there are two languages or more, so for those
// cards Zephyr asks the server for the video's audio tracks.
function markDualAudio() {
  // Runs in the page's own world, where React's data and Silo's requests are.
  const install = () => {
    const MARK = "data-zephyr-dual-audio";
    const SWITCH = "data-zephyr-dual-audio-switch";
    const SETTING = "zephyr.dualAudioBadge"; // "off", or missing for on
    const AT_ONCE = 4;
    const known = new Map(); // item id: true, false, or null while asking
    const waiting = [];
    let asking = 0;
    let headers = null;
    let expired = null; // the Authorization that the server no longer takes

    // The server wants the headers that Silo signs its own requests with.
    const fetch = window.fetch;
    window.fetch = function (input, init) {
      const sent = init?.headers;
      if (sent?.Authorization && new URL(input?.url || input, location.href).origin === location.origin) {
        // Without a profile, the server would turn the lookups down.
        if (sent["X-Profile-Id"] || !headers?.["X-Profile-Id"]) {
          const renewed = headers?.Authorization !== sent.Authorization;
          headers = {};
          for (const name of ["Authorization", "X-Profile-Id", "X-Profile-Token"]) if (sent[name]) headers[name] = sent[name];
          if (renewed) scanSoon();
        }
      }
      return fetch.apply(this, arguments);
    };

    const isDual = (version) => {
      const languages = (version.audio_tracks || [])
        .filter((track) => !/commentary/i.test(`${track.title} ${track.embedded_title}`))
        .map((track) => String(track.language || "").trim().toLowerCase().split(/[-_]/)[0])
        .filter((language) => language && !["und", "zxx", "mis", "mul"].includes(language));
      const english = (language) => language === "en" || language === "eng" || language === "english";
      return languages.some(english) && !languages.every(english);
    };

    class SignInExpired extends Error {}

    async function items(path) {
      const signed = headers;
      const res = await fetch(`/api/v2/catalog/${path}`, { headers: signed });
      if (res.status === 404) return [];
      if (res.status === 401) {
        expired = signed.Authorization;
        throw new SignInExpired();
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return (await res.json()).items || [];
    }

    const hasDual = async (id) => (await items(`items/${encodeURIComponent(id)}/versions`)).some(isDual);

    /** A show counts when the next episode does, or else the first one with several languages. */
    async function lookUp({ id, type, next }) {
      if (type !== "series") return hasDual(next || id);
      if (next && (await hasDual(next))) return true;
      const show = `series/${encodeURIComponent(id)}/seasons`;
      for (const season of await items(show)) {
        const episodes = await items(`${show}/${season.season_number}/episodes`);
        const several = episodes.find((episode) => episode.overlay_summary?.multi_audio);
        if (several) return hasDual(several.content_id);
      }
      return false;
    }

    function ask() {
      while (headers && headers.Authorization !== expired && asking < AT_ONCE && waiting.length) {
        const video = waiting.shift();
        asking++;
        lookUp(video)
          .then((dual) => known.set(video.id, dual))
          .catch((err) => {
            // Asked again once Silo has renewed the sign-in, or else later.
            if (err instanceof SignInExpired) return void waiting.push(video);
            setTimeout(() => {
              known.delete(video.id);
              scanSoon();
            }, 30000);
          })
          .finally(() => {
            asking--;
            ask();
            scanSoon();
          });
      }
    }

    /** The video that a card's badges are about, if it has several audio languages. */
    function videoOf(layer) {
      const key = Object.keys(layer).find((k) => k.startsWith("__reactFiber$"));
      let several = false;
      for (let fiber = key && layer[key], up = 0; fiber && up < 40; fiber = fiber.return, up++) {
        const props = fiber.memoizedProps;
        if (!props) continue;
        if (props.data && "multi_audio" in props.data) {
          if (!props.data.multi_audio) return null;
          several = true;
        }
        const item = props.sectionItem || props.item || props.episode;
        if (several && item?.content_id) return { id: item.content_id, type: item.type, next: item.play_content_id };
      }
      return null;
    }

    function show(layer) {
      const like = layer.querySelector('[data-overlay-edge="top"] [data-overlay-badge]') || layer.querySelector("[data-overlay-badge]");
      if (!like) return;
      const badge = like.cloneNode(false);
      for (const name of badge.getAttributeNames()) if (name.startsWith("data-")) badge.removeAttribute(name);
      badge.setAttribute(MARK, "");
      const text = document.createElement("span");
      text.className = "truncate";
      text.textContent = "Dual Audio";
      badge.append(text);
      like.parentElement.append(badge);
    }

    const isOn = () => localStorage.getItem(SETTING) !== "off";

    /** Puts a row after Multi-Audio in the admin panel's list of badges (Appearance). */
    function addSwitch() {
      if (!location.pathname.startsWith("/admin") || document.querySelector(`[${SWITCH}]`)) return;
      const like = [...document.querySelectorAll(".settings-field-row")].find((row) => {
        const key = Object.keys(row).find((k) => k.startsWith("__reactFiber$"));
        for (let fiber = key && row[key], up = 0; fiber && up < 4; fiber = fiber.return, up++) {
          if (fiber.key === "multi_audio") return true;
        }
        return false;
      });
      if (!like?.querySelector('[role="switch"]')) return;

      const row = like.cloneNode(true);
      row.setAttribute(SWITCH, "");
      const label = row.querySelector("label");
      const about = row.querySelector("p");
      if (label) label.textContent = "Dual Audio";
      if (about) about.textContent = "Shown when the file has both English and foreign audio. Added by Zephyr: applies at once, on this computer.";
      const toggle = row.querySelector('[role="switch"]');
      toggle.setAttribute("aria-label", "Show Dual Audio");
      toggle.parentElement.replaceChildren(toggle); // it has no position or image to choose
      const paint = () => {
        const state = isOn() ? "checked" : "unchecked";
        toggle.setAttribute("aria-checked", String(isOn()));
        for (const el of [toggle, ...toggle.children]) el.setAttribute("data-state", state);
      };
      toggle.addEventListener("click", () => {
        if (isOn()) localStorage.setItem(SETTING, "off");
        else localStorage.removeItem(SETTING);
        paint();
        scanSoon();
      });
      paint();
      like.after(row);
    }

    function scan() {
      addSwitch();
      if (!isOn()) {
        for (const mark of document.querySelectorAll(`[${MARK}]`)) mark.remove();
        return;
      }
      for (const layer of document.querySelectorAll("[data-card-overlays]")) {
        const video = videoOf(layer);
        const id = video?.id;
        const mark = layer.querySelector(`[${MARK}]`);
        if (!id || !known.get(id)) {
          mark?.remove();
          if (id && !known.has(id)) {
            known.set(id, null);
            waiting.push(video);
          }
        } else if (!mark) show(layer);
        else if (mark.nextElementSibling) mark.parentElement.append(mark); // Silo added a badge after it
      }
      ask();
    }

    let timer = null;
    function scanSoon() {
      timer ??= setTimeout(() => {
        timer = null;
        scan();
      }, 100);
    }

    const start = () => {
      new MutationObserver(scanSoon).observe(document.body, { childList: true, subtree: true });
      scanSoon();
    };
    if (document.body) start();
    else window.addEventListener("DOMContentLoaded", start, { once: true });
  };
  try {
    contextBridge.executeInMainWorld({ func: install });
  } catch (err) {
    console.warn("[zephyr] couldn't set up the Dual Audio badge:", err);
  }
}
