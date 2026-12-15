"use strict";
window.siloDesktop?.info().then((info) => {
  document.getElementById("version").textContent =
    `Version ${info.version} · Electron ${info.electron} · Chromium ${info.chrome}`;
});
