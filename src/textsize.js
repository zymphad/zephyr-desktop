// Text size: one setting for all of Zephyr, next to Silo's own (Settings →
// Accessibility), which stops at 125%. It zooms the pages, so that their
// layout adapts as it does to a smaller window. The admin panel's Text size
// page (src/preload.js) and Ctrl +, Ctrl - and Ctrl 0 change it.
"use strict";

const { ipcMain } = require("electron");

const STEPS = [0.5, 0.67, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5];

/** The next step up or down from any size, or the size itself at the end. */
function step(from, direction) {
  const near = 0.01;
  return direction > 0
    ? STEPS.find((size) => size > from + near) || from
    : STEPS.findLast((size) => size < from - near) || from;
}

function register({ store, getMainWindow }) {
  const pages = new Set();
  const saved = () => {
    const size = Number(store.get("textSize"));
    return size >= STEPS[0] && size <= STEPS.at(-1) ? size : null;
  };
  const main = () => {
    const win = getMainWindow();
    return win && !win.isDestroyed() ? win.webContents : null;
  };
  /** Until one is chosen, whatever zoom Chromium remembers is left alone. */
  const current = () => saved() || main()?.getZoomFactor() || 1;

  function apply(wc) {
    if (saved()) wc.setZoomFactor(saved());
  }

  function set(size) {
    store.set("textSize", size);
    for (const wc of pages) apply(wc);
    main()?.send("textsize:changed", size);
  }

  const fromAdmin = (event) => !!main() && event.senderFrame === main().mainFrame;
  ipcMain.handle("textsize:get", (event) => (fromAdmin(event) ? current() : null));
  ipcMain.handle("textsize:set", (event, size) => {
    if (fromAdmin(event) && STEPS.includes(size)) set(size);
  });

  return {
    /** Keeps a page at the chosen size, through its navigations too. */
    follow(wc) {
      pages.add(wc);
      wc.on("destroyed", () => pages.delete(wc));
      wc.on("did-navigate", () => apply(wc));
      wc.on("dom-ready", () => apply(wc));
    },
    factor: () => saved() || 1,
    larger: () => set(step(current(), 1)),
    smaller: () => set(step(current(), -1)),
    reset: () => set(1),
  };
}

module.exports = { register, step };
