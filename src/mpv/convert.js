// Small conversions between mpv's world and the web page's. No side effects,
// so test/mpv.test.js can check them.
"use strict";

/** mpv copies each overlay whole, and 4K ones can starve its audio. */
const MAX_OVERLAY_HEIGHT = 1080;

/** Page size in pixels, and its zoom, for a window of `w`×`h` device pixels and the chosen text size. */
function overlaySize({ w, h, scale }, textSize = 1) {
  const height = Math.min(h, MAX_OVERLAY_HEIGHT);
  const ratio = height / h;
  return { width: Math.max(1, Math.round(w * ratio)), height, zoom: Math.min(5, Math.max(0.25, (scale || 1) * ratio * textSize)) };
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

const clock = (seconds) => {
  const ms = Math.max(0, Math.round(seconds * 1000));
  const two = (n) => String(Math.floor(n)).padStart(2, "0");
  return `${two(ms / 3600000)}:${two((ms / 60000) % 60)}:${two((ms / 1000) % 60)},${String(ms % 1000).padStart(3, "0")}`;
};

/** An SRT file with the cues Silo's player loaded. */
function srtFrom(cues) {
  return cues
    .filter((c) => c.end > c.start && c.end > 0)
    .sort((a, b) => a.start - b.start)
    .map((c, i) => {
      const text = String(c.text)
        .replace(/<(?!\/?[biu]>)[^>]*>/gi, "") // WebVTT's own tags
        .replace(/\r/g, "")
        .replace(/\n{2,}/g, "\n")
        .trim();
      return `${i + 1}\n${clock(c.start)} --> ${clock(c.end)}\n${text}\n`;
    })
    .join("\n");
}

/** The lines of a config file that mpv rejected, from what it printed: [{ line, message }]. */
function configProblems(output) {
  const problems = [];
  let reason = null;
  for (const text of output.split("\n")) {
    const at = /\.conf:(\d+): (.+)$/.exec(text);
    if (at) {
      const option = /^setting option (\S+)='(.*)' failed\.$/.exec(at[2]);
      problems.push({ line: Number(at[1]), message: option ? reason || `${option[1]} can't be set to "${option[2]}"` : at[2] });
      reason = null;
    } else if (/^Error parsing option (\S+) \(option not found\)$/.test(text)) {
      reason = `mpv has no option "${/option (\S+)/.exec(text)[1]}"`;
    }
  }
  return problems;
}

const FONT_SIZES = { small: 20, medium: 26, large: 32, xlarge: 40, xxlarge: 48 };

/** "#rrggbb" with an opacity from 0 to 1 and a brightness from 0 to 1, as mpv's "#AARRGGBB". */
function mpvColor(hex, opacity, brightness = 1) {
  const parts = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex) || [0, "ff", "ff", "ff"];
  const byte = (n) => Math.round(Math.min(255, Math.max(0, n))).toString(16).padStart(2, "0");
  return `#${byte(opacity * 255)}${parts.slice(1).map((p) => byte(parseInt(p, 16) * brightness)).join("")}`.toUpperCase();
}

/**
 * mpv options for Silo's subtitle appearance. Both measure text against a
 * window 720 lines high, but libass counts a font's whole line, not its em.
 * `lift` is the share of the window that the control bar covers.
 */
function subtitleLook(look, brightness = 100, lift = 0) {
  const s = {
    fontSize: "large", fontFamily: "sans-serif", fontColor: "#ffffff", textOpacity: 100, backgroundColor: "#000000",
    backgroundStyle: "box", backgroundOpacity: 75, textOutline: false, textOutlineColor: "#000000", position: "bottom",
    ...look,
  };
  const light = Math.min(100, Math.max(10, Number(brightness) || 100)) / 100;
  const box = s.backgroundStyle === "box";
  const shadow = s.backgroundStyle === "shadow";
  const margin = Math.round(720 * (s.position === "lower-third" ? 0.12 : 0.07));
  const bar = s.position === "top" || !lift ? 0 : Math.round(720 * lift) + 24;
  return {
    "sub-font": s.fontFamily,
    "sub-font-size": Math.round((FONT_SIZES[s.fontSize] || FONT_SIZES.large) * 1.17),
    "sub-color": mpvColor(s.fontColor, s.textOpacity / 100, light),
    "sub-border-style": box ? "background-box" : "outline-and-shadow",
    "sub-back-color": box ? mpvColor(s.backgroundColor, s.backgroundOpacity / 100, light) : mpvColor("#000000", 0.9),
    "sub-shadow-offset": box ? 5 : shadow ? 2 : 0,
    "sub-outline-size": s.backgroundStyle === "outline" ? 2 : s.textOutline ? 1.5 : 0,
    "sub-outline-color": mpvColor(s.textOutlineColor, 1, light),
    "sub-align-y": s.position === "top" ? "top" : "bottom",
    "sub-margin-y": Math.max(margin, bar),
  };
}


/** Whether mpv's name for a transfer function means HDR. */
function isHdr(gamma) {
  return ["pq", "hlg", "scrgb"].includes(gamma);
}

module.exports = { configProblems, overlaySize, mpvVolume, endedEarly, inputEventsFor, srtFrom, subtitleLook, isHdr };
