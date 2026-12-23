"use strict";
const test = require("node:test");
const assert = require("node:assert");
const { overlaySize, mpvVolume, endedEarly, inputEventsFor } = require("../src/mpv/convert");

test("the page keeps its size on small windows and is capped on 4K", () => {
  assert.deepEqual(overlaySize({ w: 1440, h: 900, scale: 1 }), { width: 1440, height: 900, zoom: 1 });
  assert.deepEqual(overlaySize({ w: 3840, h: 2160, scale: 2 }), { width: 1920, height: 1080, zoom: 1 });
  assert.deepEqual(overlaySize({ w: 3840, h: 2160, scale: 1 }), { width: 1920, height: 1080, zoom: 0.5 });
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
