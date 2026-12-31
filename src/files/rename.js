// Batch-rename rules for Zephyr's file manager. Pure functions, shared by the
// file manager page (as a classic script) and the unit tests (as CommonJS).
"use strict";

(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.ZephyrRename = api;
})(typeof self !== "undefined" ? self : this, function () {
  const INVALID = /[\/\0]/; // what Linux forbids in a file name
  const SMB_UNSAFE = /[\\:*?"<>|]/; // what an SMB/NAS share usually refuses

  function splitExt(name, isDir) {
    if (isDir) return { base: name, ext: "" };
    const i = name.lastIndexOf(".");
    if (i <= 0) return { base: name, ext: "" };
    return { base: name.slice(0, i), ext: name.slice(i) };
  }

  /** Natural sort: "Ep 2" before "Ep 10". */
  const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
  function naturalCompare(a, b) {
    return collator.compare(a, b);
  }

  /** Finds a season/episode number in a file name: S01E02, s1e2, 1x02. */
  function detectEpisode(name) {
    let m = /\bS(\d{1,3})[ ._-]?E(\d{1,4})/i.exec(name);
    if (m) return { season: Number(m[1]), episode: Number(m[2]) };
    m = /\b(\d{1,2})x(\d{1,3})\b/i.exec(name);
    if (m) return { season: Number(m[1]), episode: Number(m[2]) };
    m = /\bE(?:p(?:isode)?)?[ ._-]?(\d{1,4})\b/i.exec(name);
    if (m) return { season: null, episode: Number(m[1]) };
    return { season: null, episode: null };
  }

  function pad(value, width) {
    if (value === null || value === undefined || value === "") return "";
    const s = String(value);
    return width ? s.padStart(width, "0") : s;
  }

  function titleCase(s) {
    return s.toLowerCase().replace(/(^|[\s._\-(\[])(\p{L})/gu, (_, sep, ch) => sep + ch.toUpperCase());
  }

  function escapeRegExp(s) {
    return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  const SUBTITLE = /\.(srt|ass|ssa|vtt|sub|idx|sup|smi)$/i;
  const LANGUAGES =
    "en eng english es spa spanish pt por portuguese fr fre fra french de ger deu german it ita italian nl dut nld dutch " +
    "ja jpn japanese ko kor korean zh chi zho chinese chs cht ru rus russian uk ukr pl pol polish cs cze ces sk slo slk " +
    "hu hun ro rum ron bg bul el gre ell tr tur turkish ar ara arabic he heb hebrew hi hin hindi th tha thai vi vie id ind " +
    "ms may msa tl fil tgl sv swe swedish no nor nb nob nn da dan danish fi fin finnish is ice isl et est lv lav lt lit " +
    "hr hrv sr srp sl slv sq ca cat eu baq eus gl glg fa per fas ur urd bn ben ta tam te tel ml mal und";
  const SUBTITLE_TAG = new RegExp(
    `(?:\\.(?:(?:${LANGUAGES.split(" ").join("|")})(?:-[a-z0-9]{2,4})?|forced|sdh|cc|default|signs|songs|commentary))+$`,
    "i",
  );

  /** ".en.forced" of "Show S01E01.en.forced.srt", which players need to name the subtitles. */
  function subtitleTag(base, ext) {
    return SUBTITLE.test(ext) ? (SUBTITLE_TAG.exec(base) || [""])[0] : "";
  }

  /**
   * Drops what an empty token leaves behind, so a title without a year or ID
   * gets "Film" rather than "Film () {tmdb-}".
   */
  function tidyEmpty(name) {
    return name
      .replace(/\{(?:tvdb|tmdb|imdb)(?:id)?[-=]\}/gi, "")
      .replace(/\[(?:tvdb|tmdb|imdb)(?:id)?[-=]\]/gi, "")
      .replace(/\(\s*\)|\[\s*\]/g, "")
      .replace(/\s{2,}/g, " ")
      .replace(/^[\s._-]+|[\s_-]+$/g, "")
      .replace(/\s+-\s*-\s+/g, " - ");
  }

  /**
   * Builds the new names.
   * @param {{name: string, isDir?: boolean}[]} files  in the order numbering should follow
   * @param {object} rules
   *   find, replace, regex (bool), matchCase (bool)
   *   template: e.g. "{name}", "{show} - S{season:2}E{episode:2}", "Track {n:2} - {name}"
   *   start, step: counter for {n} (defaults 1, 1). {episode} is the number in the
   *     file's name, unless start (or a step other than 1) is given: then it counts too.
   *   show: text for {show} (also {title})
   *   season: number for {season}; left empty, it is the one in the file's name
   *   year, tvdb, tmdb, imdb: text for {year}, {tvdb}, {tmdb}, {imdb}.
   *   {se} gives S01E02 from the season and episode.
   *     Unknown {…} stays literal, so "{tvdb-{tvdb}}" gives "{tvdb-81189}".
   *   caseMode: "keep" | "lower" | "upper" | "title"
   *   keepExt (default true): keep the original extension
   *   ignoreCase (bool): names that differ only in case are the same, as on a NAS
   *   spacesToDots / dotsToSpaces (bool)
   * @returns {{from: string, to: string, error?: string, changed: boolean}[]}
   */
  function preview(files, rules) {
    const r = { template: "{name}", caseMode: "keep", keepExt: true, ...rules };
    const given = (value) => value !== undefined && value !== null && value !== "";
    const step = Number(r.step || 1);
    const start = given(r.start) ? Number(r.start) : 1;
    const countEpisodes = given(r.start) || step !== 1;
    // An episode's video and subtitle files get the same number.
    const episodes = new Map();
    let findRe = null;
    let ruleError = null;
    if (r.find) {
      try {
        const flags = r.matchCase ? "g" : "gi";
        findRe = new RegExp(r.regex ? r.find : escapeRegExp(r.find), flags + "u");
      } catch (err) {
        ruleError = `Invalid pattern: ${err.message}`;
      }
    }

    const out = files.map((file, index) => {
      const { base, ext } = splitExt(file.name, file.isDir);
      let stem = r.keepExt ? base : file.name;
      if (findRe) stem = stem.replace(findRe, r.replace ?? "");
      if (r.dotsToSpaces) stem = stem.replace(/[._]+/g, " ").replace(/\s+/g, " ").trim();
      if (r.spacesToDots) stem = stem.replace(/\s+/g, ".");

      const ep = detectEpisode(file.name);
      const counter = start + index * step;
      const season = given(r.season) ? Number(r.season) : ep.season;
      const same = ep.episode === null ? `file ${index}` : `${ep.season}x${ep.episode}`;
      if (!episodes.has(same)) episodes.set(same, episodes.size);
      const episode = countEpisodes ? start + episodes.get(same) * step : ep.episode ?? counter;
      const tokens = {
        name: stem,
        n: counter,
        season,
        episode,
        show: r.show ?? "",
        title: r.show ?? "",
        se: season !== null && episode !== null ? `S${pad(season, 2)}E${pad(episode, 2)}` : "",
        year: r.year ?? "",
        tvdb: r.tvdb ?? "",
        tmdb: r.tmdb ?? "",
        imdb: r.imdb ?? "",
        parent: file.parent ?? "",
        ext: ext.replace(/^\./, ""),
      };
      let next = String(r.template || "{name}").replace(/\{(\w+)(?::(\d{1,2}))?\}/g, (whole, key, width) =>
        key in tokens ? pad(tokens[key], width ? Number(width) : 0) : whole,
      );
      next = tidyEmpty(next);

      if (r.caseMode === "lower") next = next.toLowerCase();
      else if (r.caseMode === "upper") next = next.toUpperCase();
      else if (r.caseMode === "title") next = titleCase(next);
      next = next.trim();
      // {name} still has the subtitle language in it; other templates would lose it.
      if (r.keepExt) next += (/\{name\}/.test(r.template) ? "" : subtitleTag(base, ext)) + ext;

      let error = ruleError || null;
      if (!error && next !== file.name) {
        if (!next || next === "." || next === "..") error = "Empty name";
        else if (INVALID.test(next)) error = "Contains / ";
        else if (SMB_UNSAFE.test(next)) error = 'NAS shares refuse \\ : * ? " < > |';
        else if (/[. ]$/.test(next)) error = "NAS shares refuse names that end with a dot or space";
        else if (Buffer_byteLength(next) > 255) error = "Name too long";
      }
      return { from: file.name, to: next, changed: next !== file.name, error };
    });

    // Two files may not end up with the same name.
    const seen = new Map();
    for (const row of out) {
      const key = r.ignoreCase ? row.to.toLowerCase() : row.to;
      if (seen.has(key)) {
        row.error = row.error || "Duplicate name";
        seen.get(key).error = seen.get(key).error || "Duplicate name";
      } else seen.set(key, row);
    }
    return out;
  }

  function Buffer_byteLength(s) {
    return new TextEncoder().encode(s).length;
  }

  return { preview, detectEpisode, naturalCompare, splitExt };
});
