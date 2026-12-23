// Small conversions between mpv's world and the web page's. No side effects,
// so test/mpv.test.js can check them.
"use strict";

/** mpv copies each overlay whole, and 4K ones can starve its audio. */
const MAX_OVERLAY_HEIGHT = 1080;

/** Page size in pixels, and its zoom, for a window of `w`×`h` device pixels. */
function overlaySize({ w, h, scale }) {
  const height = Math.min(h, MAX_OVERLAY_HEIGHT);
  const ratio = height / h;
  return { width: Math.max(1, Math.round(w * ratio)), height, zoom: Math.min(5, Math.max(0.25, (scale || 1) * ratio)) };
}

/** A media element's volume scales the signal; mpv's is cubed first. */
function mpvVolume(volume) {
  return Math.round(Math.cbrt(Math.min(1, Math.max(0, Number(volume) || 0))) * 10000) / 100;
}

/** Whether an "end of file" came too soon to be the real one. */
function endedEarly(position, duration) {
  return duration > 0 && duration - position > 30 && position < duration * 0.95;
}

const KEYS = {
  ENTER: "Return", KP_ENTER: "Return", ESC: "Escape", BS: "Backspace", DEL: "Delete", INS: "Insert", SPACE: "Space",
  TAB: "Tab", LEFT: "Left", RIGHT: "Right", UP: "Up", DOWN: "Down", HOME: "Home", END: "End", PGUP: "PageUp",
  PGDWN: "PageDown", SHARP: "#",
};
const MODIFIERS = { Ctrl: "control", Shift: "shift", Alt: "alt", Meta: "meta" };

/**
 * Electron input events for an mpv key such as "Ctrl+Shift+LEFT" or "é".
 * `state` is mpv's: "d" down, "r" repeated, "u" up, "p" pressed and released.
 */
function inputEventsFor(key, text, state) {
  const modifiers = [];
  let name = key;
  for (let m; (m = /^(Ctrl|Shift|Alt|Meta)\+(.+)$/s.exec(name)); name = m[2]) modifiers.push(MODIFIERS[m[1]]);
  let keyCode = KEYS[name] || (/^F([1-9]|1[0-9]|2[0-4])$/.test(name) ? name : null);
  if (!keyCode && [...name].length === 1) {
    keyCode = name;
    // mpv folds Shift into the letter.
    if (name !== name.toLowerCase() && !modifiers.includes("shift")) modifiers.push("shift");
  }
  if (!keyCode) return [];
  if (state === "u") return [{ type: "keyUp", keyCode, modifiers }];
  if (state === "r") modifiers.push("isautorepeat");
  const events = [{ type: "keyDown", keyCode, modifiers }];
  const typed = keyCode === "Space" ? " " : keyCode === "Return" ? "\r" : [...name].length === 1 ? text || name : null;
  if (typed && !modifiers.some((m) => m === "control" || m === "alt" || m === "meta")) {
    events.push({ type: "char", keyCode: typed, modifiers });
  }
  if (state === "p") events.push({ type: "keyUp", keyCode, modifiers });
  return events;
}

module.exports = { overlaySize, mpvVolume, endedEarly, inputEventsFor };
