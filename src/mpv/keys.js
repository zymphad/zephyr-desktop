// mpv's keyboard controls, as listed in the admin panel.
//
// mpv's own bindings are off (see player.js), because Silo's player has to know
// about a pause, a seek or another track. `page` actions go through that player
// (see preload.js), `mpv` ones straight to mpv, with a text about the result.
"use strict";

const page = (action, value) => ({ page: action, value });
const mpv = (text, ...commands) => ({ mpv: commands, text });
const add = (name, amount, text) => mpv(text, ["add", name, amount]);

// [keys as mpv names them, what they do, action, whether holding the key repeats it]
const GROUPS = [
  ["Playback", [
    [["SPACE", "p"], "Pause or play", page("pause")],
    [["LEFT", "RIGHT"], "Go back or forward 5 seconds", [page("seek", -5), page("seek", 5)], true],
    [["DOWN", "UP"], "Go back or forward 1 minute", [page("seek", -60), page("seek", 60)], true],
    [["Shift+LEFT", "Shift+RIGHT"], "Go back or forward 1 second", [page("seek", -1), page("seek", 1)], true],
    [["Shift+DOWN", "Shift+UP"], "Go back or forward 5 seconds", [page("seek", -5), page("seek", 5)], true],
    [["Shift+PGDWN", "Shift+PGUP"], "Go back or forward 10 minutes", [page("seek", -600), page("seek", 600)], true],
    [["PGDWN", "PGUP"], "Previous or next chapter", [page("chapter", -1), page("chapter", 1)]],
    [["HOME"], "Go to the start", page("start")],
    [[",", "."], "One frame back or forward, and pause", [page("frame", "frame-back-step"), page("frame", "frame-step")], true],
    [["[", "]"], "Play slower or faster", [page("speed", 1 / 1.1), page("speed", 1.1)], true],
    [["{", "}"], "Halve or double the speed", [page("speed", 0.5), page("speed", 2)]],
    [["BS"], "Normal speed", page("speed", 0)],
    [["<", ">", "ENTER"], "Previous or next episode", [page("episode", -1), page("episode", 1), page("episode", 1)]],
    [["l"], "Set the start, then the end, of a loop. Press again to clear it", mpv("A-B loop: ${ab-loop-a} – ${ab-loop-b}", ["ab-loop"])],
    [["L"], "Repeat the video, or stop repeating it", mpv("Repeat: ${loop-file}", ["cycle-values", "loop-file", "inf", "no"])],
    [["q", "Q", "Ctrl+w"], "Leave the video. Silo keeps your position", page("leave")],
  ]],
  ["Sound", [
    [["9", "0"], "Volume down or up", [page("volume", -2), page("volume", 2)], true],
    [["/", "*"], "Volume down or up", [page("volume", -2), page("volume", 2)], true],
    [["m"], "Mute", page("mute")],
    [["SHARP"], "Next audio track", page("audio")],
    [["Ctrl+-", "Ctrl++"], "Play the sound earlier or later", [
      add("audio-delay", -0.1, "Audio delay: ${audio-delay}"), add("audio-delay", 0.1, "Audio delay: ${audio-delay}"),
    ], true],
  ]],
  ["Subtitles", [
    [["j", "J"], "Next or previous subtitle track", [page("subtitles", 1), page("subtitles", -1)]],
    [["v"], "Show or hide the subtitles", mpv("Subtitles visible: ${sub-visibility}", ["cycle", "sub-visibility"])],
    [["z", "x", "Z"], "Show the subtitles earlier (z) or later (x, Z)", [
      page("subtitle-delay", -100), page("subtitle-delay", 100), page("subtitle-delay", 100),
    ], true],
    [["Ctrl+LEFT", "Ctrl+RIGHT"], "Go to the previous or next subtitle", [mpv("", ["sub-seek", -1]), mpv("", ["sub-seek", 1])], true],
    [["F", "G"], "Smaller or larger subtitles", [
      add("sub-scale", -0.1, "Subtitle size: ${sub-scale}"), add("sub-scale", 0.1, "Subtitle size: ${sub-scale}"),
    ], true],
    [["r", "R", "t"], "Move the subtitles up (r) or down (R, t)", [
      { moveSubtitles: -1 }, { moveSubtitles: 1 }, { moveSubtitles: 1 },
    ], true],
    [["u"], "Use or ignore the styling of ASS subtitles",
      mpv("ASS styling: ${sub-ass-override}", ["cycle-values", "sub-ass-override", "force", "scale"])],
    [["V"], "Change how ASS subtitles follow the video's size",
      mpv("ASS video data: ${sub-ass-use-video-data}", ["cycle", "sub-ass-use-video-data"])],
  ]],
  ["Picture", [
    [["f", "F11"], "Full screen", page("fullscreen")],
    [["ESC"], "Leave full screen", page("escape")],
    [["1", "2"], "Contrast", [add("contrast", -1, "Contrast: ${contrast}"), add("contrast", 1, "Contrast: ${contrast}")], true],
    [["3", "4"], "Brightness", [add("brightness", -1, "Brightness: ${brightness}"), add("brightness", 1, "Brightness: ${brightness}")], true],
    [["5", "6"], "Gamma", [add("gamma", -1, "Gamma: ${gamma}"), add("gamma", 1, "Gamma: ${gamma}")], true],
    [["7", "8"], "Saturation", [add("saturation", -1, "Saturation: ${saturation}"), add("saturation", 1, "Saturation: ${saturation}")], true],
    [["w", "W", "e"], "Less (w) or more (W, e) cropping of black bars", [
      add("panscan", -0.1, "Cropping: ${panscan}"), add("panscan", 0.1, "Cropping: ${panscan}"), add("panscan", 0.1, "Cropping: ${panscan}"),
    ], true],
    [["A"], "Change the picture's shape (16:9, 4:3, 2.35:1, original)",
      mpv("Shape: ${video-aspect-override}", ["cycle-values", "video-aspect-override", "16:9", "4:3", "2.35:1", "no"])],
    [["Alt+-", "Alt++"], "Zoom out or in", [
      add("video-zoom", -0.1, "Zoom: ${video-zoom}"), add("video-zoom", 0.1, "Zoom: ${video-zoom}"),
    ], true],
    [["Alt+LEFT", "Alt+RIGHT", "Alt+UP", "Alt+DOWN"], "Move the picture", [
      add("video-pan-x", 0.1, ""), add("video-pan-x", -0.1, ""), add("video-pan-y", 0.1, ""), add("video-pan-y", -0.1, ""),
    ], true],
    [["Alt+BS"], "Undo zooming, moving and cropping", mpv("Picture reset",
      ["set", "video-zoom", "0"], ["set", "panscan", "0"], ["set", "video-pan-x", "0"], ["set", "video-pan-y", "0"])],
    [["Alt+KP1", "Alt+KP3", "Alt+KP5"], "Turn the picture a quarter left, a quarter right, or back upright", [
      // mpv turns it by one degree, which the graphics card's decoder can't do.
      mpv("Rotation: ${video-rotate}", ["cycle-values", "!reverse", "video-rotate", "0", "90", "180", "270"]),
      mpv("Rotation: ${video-rotate}", ["cycle-values", "video-rotate", "0", "90", "180", "270"]),
      mpv("Rotation: ${video-rotate}", ["set", "video-rotate", "0"]),
    ], true],
    [["Alt+0", "Alt+1", "Alt+2"], "Window at half, normal or double the video's size", [
      mpv("", ["set", "window-scale", "0.5"]), mpv("", ["set", "window-scale", "1"]), mpv("", ["set", "window-scale", "2"]),
    ]],
    [["b"], "Smooth colour bands (deband)", mpv("Deband: ${deband}", ["cycle", "deband"])],
    [["d"], "Deinterlace", mpv("Deinterlace: ${deinterlace}", ["cycle", "deinterlace"])],
    [["Ctrl+h"], "Decode with the graphics card or the processor", mpv("Hardware decoding: ${hwdec}", ["cycle-values", "hwdec", "no", "auto-safe"])],
  ]],
  ["Other", [
    [["s"], "Screenshot with subtitles", { ...mpv("", ["screenshot", "subtitles"]), screenshot: true }],
    [["S"], "Screenshot without subtitles", { ...mpv("", ["screenshot", "video"]), screenshot: true }],
    [["o", "P"], "Show the time", page("time")],
    [["i", "I"], "Playback info", page("info")],
    [["F9"], "List the tracks", mpv("${track-list}")],
  ]],
];

/** One spelling for each key: mpv's modifiers can come in any order. */
function keyName(key) {
  const modifiers = [];
  let name = key;
  for (let m; (m = /^(Ctrl|Shift|Alt|Meta)\+(.+)$/s.exec(name)); name = m[2]) modifiers.push(m[1]);
  name = { " ": "SPACE", "#": "SHARP", KP_ENTER: "ENTER", KP_ADD: "+", KP_SUBTRACT: "-", KP_MULTIPLY: "*", KP_DIVIDE: "/" }[name] || name;
  return [...modifiers.sort(), name].join("+");
}

const bindings = new Map();
for (const [, rows] of GROUPS) {
  for (const [keys, , actions, repeats] of rows) {
    keys.forEach((key, i) => bindings.set(keyName(key), { ...(Array.isArray(actions) ? actions[i] : actions), repeats: !!repeats }));
  }
}

/** What a key does, or undefined when mpv has nothing for it. */
const actionFor = (key) => bindings.get(keyName(key));

const LABELS = {
  SPACE: "Space", LEFT: "←", RIGHT: "→", UP: "↑", DOWN: "↓", PGUP: "Page Up", PGDWN: "Page Down", HOME: "Home",
  BS: "Backspace", ENTER: "Enter", ESC: "Esc", SHARP: "#",
};
const label = (key) =>
  key.replace(/[^+]+$/, (name) => LABELS[name] || name.replace(/^KP(?=\d)/, "Keypad ")).replace(/^(Ctrl|Shift|Alt)\+/, "$1 + ");

/** The controls as text: [{ title, rows: [{ keys: ["←", "→"], does }] }]. */
const keyList = () => GROUPS.map(([title, rows]) => ({ title, rows: rows.map(([keys, does]) => ({ keys: keys.map(label), does })) }));

module.exports = { actionFor, keyList };
