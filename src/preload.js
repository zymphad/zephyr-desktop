// Exposes a small bridge to Zephyr's own local pages (connect, about).
// Pages served by a Silo server get nothing: they run as plain web content.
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
    },
  });
}
