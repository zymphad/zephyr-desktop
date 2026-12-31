"use strict";
const test = require("node:test");
const assert = require("node:assert");
const { preview, detectEpisode } = require("../src/files/rename.js");

const names = (...n) => n.map((name) => ({ name }));

test("find and replace keeps the extension", () => {
  const [r] = preview(names("My.Show.720p.mkv"), { find: ".720p", replace: "" });
  assert.equal(r.to, "My.Show.mkv");
});

test("regex replace with groups", () => {
  const [r] = preview(names("show_s01e02_final.mkv"), { find: "_final$", replace: "", regex: true });
  assert.equal(r.to, "show_s01e02.mkv");
});

test("episode template uses detected numbers", () => {
  const rows = preview(names("show.s1e2.mkv", "show.1x10.mkv"), { template: "{show} - S{season:2}E{episode:2}", show: "The Show" });
  assert.deepEqual(rows.map((r) => r.to), ["The Show - S01E02.mkv", "The Show - S01E10.mkv"]);
});

test("episode template falls back to the counter and a season", () => {
  const rows = preview(names("a.mkv", "b.mkv"), { template: "{show} - S{season:2}E{episode:2}", show: "X", season: 3 });
  assert.deepEqual(rows.map((r) => r.to), ["X - S03E01.mkv", "X - S03E02.mkv"]);
});

test("numbering with start, step and padding", () => {
  const rows = preview(names("a.mp3", "b.mp3"), { template: "{n:3} {name}", start: 5, step: 5 });
  assert.deepEqual(rows.map((r) => r.to), ["005 a.mp3", "010 b.mp3"]);
});

test("duplicates and invalid names are flagged", () => {
  const rows = preview(names("a.mkv", "b.mkv"), { template: "same" });
  assert.ok(rows.every((r) => r.error === "Duplicate name"));
  const [bad] = preview(names("a.mkv"), { template: "a:b" });
  assert.match(bad.error, /NAS/);
  const [badRe] = preview(names("a.mkv"), { find: "(", regex: true });
  assert.match(badRe.error, /Invalid pattern/);
});

test("case and dots", () => {
  const [r] = preview(names("the.big.movie.2020.mkv"), { dotsToSpaces: true, caseMode: "title" });
  assert.equal(r.to, "The Big Movie 2020.mkv");
});

test("detectEpisode", () => {
  assert.deepEqual(detectEpisode("Show S02E05 x"), { season: 2, episode: 5 });
  assert.deepEqual(detectEpisode("Show - Episode 7"), { season: null, episode: 7 });
  assert.deepEqual(detectEpisode("Movie 2020"), { season: null, episode: null });
});

test("year, provider ID and S01E01 tokens", () => {
  const files = [{ name: "the.show.s01e02.mkv" }, { name: "the.show.1x03.mkv" }];
  const rows = preview(files, { template: "{title} ({year}) {tvdb-{tvdb}} - {se}", show: "The Show", year: "2020", tvdb: "81189" });
  assert.deepEqual(rows.map((r) => r.to), ["The Show (2020) {tvdb-81189} - S01E02.mkv", "The Show (2020) {tvdb-81189} - S01E03.mkv"]);
  const movie = preview([{ name: "film.mkv" }], { template: "{title} ({year}) {tmdb-{tmdb}}", show: "Film", year: "2020", tmdb: "550" });
  assert.equal(movie[0].to, "Film (2020) {tmdb-550}.mkv");
});

test("empty year and IDs leave no empty brackets", () => {
  const rows = preview([{ name: "film.mkv" }], { template: "{title} ({year}) {tmdb-{tmdb}}", show: "Film" });
  assert.equal(rows[0].to, "Film.mkv");
});

test("a typed season and start replace the numbers in the file names", () => {
  const files = names("Show S01E01.mkv", "Show S01E02.mkv", "Show S01E04.mkv");
  const to = (rules) => preview(files, { template: "{title} {se}", show: "X", ...rules }).map((r) => r.to);
  assert.deepEqual(to({ season: "", start: "" }), ["X S01E01.mkv", "X S01E02.mkv", "X S01E04.mkv"]);
  assert.deepEqual(to({ season: "2", start: "" }), ["X S02E01.mkv", "X S02E02.mkv", "X S02E04.mkv"]);
  assert.deepEqual(to({ season: "", start: "13" }), ["X S01E13.mkv", "X S01E14.mkv", "X S01E15.mkv"]);
  assert.deepEqual(to({ season: "0", start: "1" }), ["X S00E01.mkv", "X S00E02.mkv", "X S00E03.mkv"]);
  assert.deepEqual(to({ step: 2 }), ["X S01E01.mkv", "X S01E03.mkv", "X S01E05.mkv"]);
});

test("an episode's video and subtitles are counted once", () => {
  const files = names("a S01E01.mkv", "a S01E01.srt", "a S01E02.mkv", "a S01E02.srt");
  const rows = preview(files, { template: "{se}", start: "5" });
  assert.deepEqual(rows.map((r) => r.to), ["S01E05.mkv", "S01E05.srt", "S01E06.mkv", "S01E06.srt"]);
});

test("keeps the language of subtitle files", () => {
  const names = (files, rules) => preview(files.map((name) => ({ name })), rules).map((r) => r.to);
  const rules = { template: "{title} {se}", show: "Show" };
  assert.deepEqual(
    names(["s.s01e01.720p.mkv", "s.s01e01.720p.en.srt", "s.s01e01.720p.es.forced.srt", "s.s01e01.pt-BR.ass", "s.s01e01.web.srt"], rules),
    ["Show S01E01.mkv", "Show S01E01.en.srt", "Show S01E01.es.forced.srt", "Show S01E01.pt-BR.ass", "Show S01E01.srt"],
  );
  assert.deepEqual(names(["Film.en.srt", "Film.en.mkv"], { template: "{name}" }), ["Film.en.srt", "Film.en.mkv"]);
});

test("on a NAS, names that differ only in case are the same", () => {
  const files = [{ name: "a.mkv" }, { name: "b.mkv" }];
  const rules = { template: "{name}", regex: true, find: "^b$", replace: "A" };
  assert.equal(preview(files, { ...rules, ignoreCase: true })[1].error, "Duplicate name");
  assert.equal(preview(files, rules)[1].error, null);
});

test("a name that stays as it is, is never a problem", () => {
  assert.equal(preview([{ name: "S.W.A.T.", isDir: true }], { template: "{name}" })[0].error, null);
  assert.match(preview([{ name: "Vol", isDir: true }], { template: "Vol 1." })[0].error, /dot/);
});
