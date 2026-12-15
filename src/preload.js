// Exposes a small bridge to Silo Desktop's own local pages (connect, about).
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
  });
}
