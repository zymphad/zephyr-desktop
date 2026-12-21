// Exposes a small bridge to Zephyr's own local pages (connect, about, files).
// Pages served by a Silo server get no bridge at all: Zephyr only adds an
// "Open File Source" entry to the show/movie menu, from this isolated script.
"use strict";

const { contextBridge, ipcRenderer } = require("electron");

if (location.protocol === "file:") {
  contextBridge.exposeInMainWorld("siloDesktop", {
    servers: () => ipcRenderer.invoke("silo:servers"),
    connect: (url, name) => ipcRenderer.invoke("silo:connect", url, name),
    open: (id) => ipcRenderer.invoke("silo:open", id),
    remove: (id) => ipcRenderer.invoke("silo:remove", id),
    info: () => ipcRenderer.invoke("silo:info"),
    files: {
      state: () => ipcRenderer.invoke("files:state"),
      pickFolder: (start) => ipcRenderer.invoke("files:pickFolder", start),
      list: (dir) => ipcRenderer.invoke("files:list", dir),
      trash: (paths) => ipcRenderer.invoke("files:trash", paths),
      delete: (paths) => ipcRenderer.invoke("files:delete", paths),
      rename: (dir, pairs) => ipcRenderer.invoke("files:rename", dir, pairs),
      saveSilo: (opts) => ipcRenderer.invoke("files:saveSilo", opts),
      libraries: () => ipcRenderer.invoke("files:libraries"),
      scan: (paths) => ipcRenderer.invoke("files:scan", paths),
      pendingReveal: () => ipcRenderer.invoke("files:pendingReveal"),
      onReveal: (cb) => ipcRenderer.on("files:reveal", (_e, reveal) => cb(reveal)),
    },
  });
} else if (location.protocol === "https:" || location.protocol === "http:") {
  addOpenFileSource();
}

// ── "Open File Source" on Silo's show and movie pages ───────────────────────
// Silo's item page (/item/:id) has an overflow menu with "Match Item" (the
// search icon) for admins and metadata curators. Zephyr adds its own entry
// right after it, styled like its neighbours, that opens the item's files
// in Zephyr's file manager.
function addOpenFileSource() {
  const MARK = "data-zephyr-open-source";
  const FOLDER_ICON =
    '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" width="16" height="16" class="size-4"><path d="m6 14 1.5-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.54 6a2 2 0 0 1-1.95 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2"/></svg>';

  function itemId() {
    const m = /^\/item\/([^/?#]+)/.exec(location.pathname);
    return m ? decodeURIComponent(m[1]) : null;
  }

  function itemTitle() {
    const h1 = document.querySelector("main h1, h1");
    return (h1 && h1.textContent.trim()) || document.title.replace(/\s*[—-]\s*Silo$/, "");
  }

  function inject(matchButton) {
    if (matchButton.nextElementSibling?.hasAttribute(MARK)) return;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.setAttribute("role", "menuitem");
    btn.setAttribute(MARK, "");
    btn.className = matchButton.className;
    btn.innerHTML = FOLDER_ICON;
    btn.append(document.createTextNode("Open File Source"));
    btn.addEventListener("click", () => {
      const id = itemId();
      // Close Silo's menu the way it closes itself on Escape.
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      if (id) ipcRenderer.invoke("files:openItem", id, itemTitle()).catch(() => {});
    });
    matchButton.after(btn);
  }

  function scan() {
    if (!itemId()) return;
    for (const el of document.querySelectorAll('[role="menuitem"]')) {
      if (el.hasAttribute(MARK)) continue;
      if (el.querySelector("svg.lucide-search")) inject(el);
    }
  }

  const start = () => {
    new MutationObserver(scan).observe(document.body, { childList: true, subtree: true });
    scan();
  };
  if (document.body) start();
  else window.addEventListener("DOMContentLoaded", start, { once: true });
}
