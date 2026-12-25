"use strict";
const test = require("node:test");
const assert = require("node:assert");
const { overlaySize, mpvVolume, endedEarly, inputEventsFor, srtFrom, subtitleLook, isHdr, configProblems } = require("../src/mpv/convert");
const { actionFor, keyList } = require("../src/mpv/keys");

test("the page keeps its size on small windows and is capped on 4K", () => {
  assert.deepEqual(overlaySize({ w: 1440, h: 900, scale: 1 }), { width: 1440, height: 900, zoom: 1 });
  assert.deepEqual(overlaySize({ w: 3840, h: 2160, scale: 2 }), { width: 1920, height: 1080, zoom: 1 });
  assert.deepEqual(overlaySize({ w: 3840, h: 2160, scale: 1 }), { width: 1920, height: 1080, zoom: 0.5 });
  assert.deepEqual(overlaySize({ w: 1440, h: 900, scale: 1 }, 1.5), { width: 1440, height: 900, zoom: 1.5 });
});

test("volume matches a media element's loudness", () => {
  assert.equal(mpvVolume(0), 0);
  assert.equal(mpvVolume(1), 100);
  assert.equal(mpvVolume(0.125), 50);
});

test("a broken connection is not the end of the film", () => {
  assert.equal(endedEarly(600, 7200), true);
  assert.equal(endedEarly(7195, 7200), false);
  assert.equal(endedEarly(1380, 1440), false); // file a little shorter than it claims
  assert.equal(endedEarly(10, 0), false);
});

test("mpv keys become page input", () => {
  assert.deepEqual(inputEventsFor("LEFT", "", "d"), [{ type: "keyDown", keyCode: "Left", modifiers: [] }]);
  assert.deepEqual(inputEventsFor("ESC", "", "u"), [{ type: "keyUp", keyCode: "Escape", modifiers: [] }]);
  assert.deepEqual(inputEventsFor("f", "f", "d").map((e) => e.type), ["keyDown", "char"]);
  assert.deepEqual(inputEventsFor("F", "F", "p")[0].modifiers, ["shift"]);
  assert.deepEqual(inputEventsFor("Ctrl+Shift+LEFT", "", "d")[0].modifiers, ["control", "shift"]);
  assert.equal(inputEventsFor("Ctrl+a", "", "d").length, 1);
  assert.deepEqual(inputEventsFor("+", "+", "d")[0].keyCode, "+");
  assert.deepEqual(inputEventsFor("XF86_SOMETHING", "", "d"), []);
});

test("cues become an SRT file", () => {
  const cues = [
    { start: 3661.5, end: 3663, text: "<c.yellow>Second</c>\n\n<i>line</i>" },
    { start: -0.5, end: 1.25, text: "First" },
    { start: -4, end: -2, text: "Before the stream begins" },
  ];
  assert.equal(
    srtFrom(cues),
    "1\n00:00:00,000 --> 00:00:01,250\nFirst\n\n2\n01:01:01,500 --> 01:01:03,000\nSecond\n<i>line</i>\n",
  );
});

test("Silo's subtitle appearance becomes mpv options", () => {
  const plain = subtitleLook(undefined);
  assert.equal(plain["sub-color"], "#FFFFFFFF");
  assert.equal(plain["sub-border-style"], "background-box");
  assert.equal(plain["sub-back-color"], "#BF000000");
  assert.equal(plain["sub-margin-y"], 50);
  const yellow = subtitleLook({ fontColor: "#facc15", backgroundStyle: "outline", position: "top" }, 50, 0.2);
  assert.equal(yellow["sub-color"], "#FF7D660B");
  assert.equal(yellow["sub-outline-size"], 2);
  assert.equal(yellow["sub-align-y"], "top");
  assert.equal(yellow["sub-margin-y"], 50); // the control bar is at the other end
  assert.equal(subtitleLook({}, 100, 0.2)["sub-margin-y"], 168);
});

test("HDR is told from mpv's transfer names", () => {
  assert.deepEqual(["pq", "hlg", "gamma2.2", "bt.1886", undefined].map(isHdr), [true, true, false, false, false]);
});

test("mpv's keys are found however mpv spells them", () => {
  assert.deepEqual(actionFor("RIGHT").page, "seek");
  assert.equal(actionFor("SPACE").page, actionFor("p").page);
  assert.notDeepEqual(actionFor("m"), actionFor("M"));
  assert.ok(actionFor("s").screenshot);
  assert.ok(!actionFor("Ctrl+Alt+k"));
});

test("the list in the admin panel covers every key", () => {
  const rows = keyList().flatMap((group) => group.rows);
  assert.ok(rows.length > 40);
  assert.ok(rows.every((row) => row.does && row.keys.length && row.keys.every(Boolean)));
  const shown = rows.flatMap((row) => row.keys);
  assert.equal(new Set(shown).size, shown.length); // no key does two things
});

test("mpv's complaints about mpv.conf name the line", () => {
  const output = [
    "Error parsing option nosuch (option not found)",
    "/x/mpv.conf:2: setting option nosuch='1' failed.",
    "/x/mpv.conf:5: setting option scale='wrong' failed.",
  ].join("\n");
  assert.deepEqual(configProblems(output), [
    { line: 2, message: 'mpv has no option "nosuch"' },
    { line: 5, message: 'scale can\'t be set to "wrong"' },
  ]);
  assert.deepEqual(configProblems("Playing: film.mkv\n"), []);
});
