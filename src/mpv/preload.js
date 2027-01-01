// Runs in the hidden page that hosts Silo's web player while mpv shows the
// video. Silo's player talks to a <video> element; here that element is backed
// by mpv instead of Chromium's decoder, so Silo's own controls, subtitles,
// episode queue and progress reporting keep working.
"use strict";

const { contextBridge, ipcRenderer } = require("electron");

if (location.protocol === "https:" || location.protocol === "http:") {
  const init = ipcRenderer.sendSync("mpv:init");
  if (init) {
    // Before Silo's code runs: the profile this window uses, and what the
    // Play button asked for (audio track, subtitles, where to return to).
    try {
      for (const [key, value] of Object.entries(init.storage || {})) localStorage.setItem(key, value);
      for (const [key, value] of Object.entries(init.session || {})) sessionStorage.setItem(key, value);
      if (init.state) history.replaceState(init.state, "");
    } catch {
      // Storage blocked: Silo falls back to its shared profile and defaults.
    }
    contextBridge.executeInMainWorld({
      func: installMpvElement,
      args: [
        {
          send: (type, data) => ipcRenderer.send("mpv:page", type, data),
          listen: (callback) => {
            ipcRenderer.on("mpv:player", (_e, type, data) => callback(type, data));
            ipcRenderer.on("mpv:leave", () => callback("leave", {}));
          },
        },
      ],
    });
  }
}

// Serialized into the page, so it must not use anything from outside itself.
function installMpvElement(bridge) {
  // ── What mpv can play ─────────────────────────────────────────────────────
  // Silo asks the browser what it decodes and sends the original file when it
  // can. mpv decodes practically everything.
  const media = /^(video|audio)\//i;
  const hls = /mpegurl/i;
  HTMLMediaElement.prototype.canPlayType = (type) => (media.test(type) || hls.test(type) ? "probably" : "");
  // Without MediaSource, Silo hands HLS addresses to the element, as in Safari.
  for (const name of ["MediaSource", "ManagedMediaSource", "WebKitMediaSource", "VideoDecoder"]) {
    try {
      Object.defineProperty(window, name, { configurable: true, writable: true, value: undefined });
    } catch {
      // not present
    }
  }
  if (navigator.mediaCapabilities) {
    navigator.mediaCapabilities.decodingInfo = (configuration) =>
      Promise.resolve({ supported: true, smooth: true, powerEfficient: true, configuration });
  }

  const VIDEO = ["h264", "hevc", "av1", "vp9", "vp8", "mpeg2video", "mpeg4", "vc1"];
  const AUDIO = ["aac", "mp3", "opus", "vorbis", "flac", "alac", "ac3", "eac3", "dts", "truehd", "pcm"];
  const CONTAINERS = ["mkv", "mp4", "webm", "m4v", "mov", "ts", "m2ts", "avi", "mp3", "flac", "ogg"];
  const union = (a, b) => [...new Set([...(Array.isArray(a) ? a : []), ...b])];

  /** Adds mpv's abilities to a playback request. Anything unexpected is left as Silo wrote it. */
  function describeMpv(body) {
    const caps = body.client_capabilities;
    const deliveries = body.client_playback_context?.deliveries;
    if (!caps || !deliveries) return false;
    caps.codecs_video = union(caps.codecs_video, VIDEO);
    caps.codecs_video_hardware = union(caps.codecs_video_hardware, VIDEO);
    caps.codecs_audio = union(caps.codecs_audio, AUDIO);
    caps.containers = union(caps.containers, CONTAINERS);
    caps.max_resolution = "2160p";
    delete caps.video_decode;
    for (const [name, delivery] of Object.entries(deliveries)) {
      if (!delivery) continue;
      delivery.video_codecs = union(delivery.video_codecs, VIDEO);
      delivery.audio_decode_codecs = union(delivery.audio_decode_codecs, AUDIO);
      if (name !== "original_http") continue;
      delivery.containers = union(delivery.containers, CONTAINERS);
      // mpv picks the audio track out of the whole file, and shows HDR and
      // Dolby Vision as well as the screen allows.
      delivery.validated_claims = union(delivery.validated_claims, [
        "client_selected_audio_track_v1",
        "client_managed_dynamic_range_v1",
      ]);
      // Silo claims HDR and Dolby Vision for repackaged streams only, and would
      // have the server repackage such a file.
      const range = body.client_playback_context.output?.hdr_details;
      if (range) delivery.hdr_details = range;
    }
    return true;
  }

  // On Auto, Silo converts a video when a speed test says that the connection
  // is less than a quarter faster than the file needs. That turns HDR into SDR,
  // and the quick test often reads low. mpv buffers well ahead, so Auto starts
  // with the original here. The server still applies a limit it learned from
  // real buffering, the viewer's Maximum bitrate and its own bitrate limits,
  // and Silo's player still lowers the quality when playback keeps buffering.
  const FASTEST_KBPS = 1_000_000;
  function preferOriginal(body) {
    if (body.quality_preference !== "auto") return;
    if (body.bandwidth_estimate_kbps != null && body.bandwidth_estimate_source !== "probe") return;
    body.bandwidth_estimate_kbps = FASTEST_KBPS;
    if (body.client_features?.includes("buffering_quality_v1")) body.bandwidth_estimate_source = "probe";
  }

  /** The audio track the server's latest plan selected, for the file it plans to send. */
  let plannedAudio = null;
  let plan = null;
  function notePlan(value) {
    const latest = value?.playback_plan ?? value?.plan;
    if (!latest || typeof latest !== "object" || !latest.stream) return;
    plan = latest;
    const index = plan.delivery === "original_http" ? plan.selected_tracks?.audio?.index : null;
    plannedAudio = Number.isInteger(index) ? index : null;
  }

  /**
   * Silo's player hands an HDR original with this reason to a decoder of its
   * own, which this page doesn't have, and then asks for a repackaged stream.
   * Under the reason of any other original it goes to the <video> element: mpv.
   */
  async function sendOriginalToMpv(response) {
    if (!response.ok) return response;
    const text = await response.clone().text();
    if (!text.includes('"client_managed_dynamic_range"')) return response;
    const body = text.replaceAll('"client_managed_dynamic_range"', '"validated_original_playback"');
    const { status, statusText } = response;
    const headers = new Headers(response.headers);
    headers.delete("content-length");
    headers.delete("content-encoding");
    return new Response(body, { status, statusText, headers });
  }

  /** The stream in the file mpv plays that holds this subtitle track, or null when mpv has to be given one. */
  function subtitleStream(from, index) {
    if (from?.delivery !== "original_http" || from.subtitle?.mode === "burn_in") return null;
    const entry = from.subtitle?.inventory?.find((item) => item.combined_index === index);
    return entry?.source === "embedded" && Number.isInteger(entry.stream_index) ? entry.stream_index : null;
  }

  const nativeFetch = window.fetch;
  window.fetch = async function (input, init) {
    let request = init;
    const isPlayback = typeof init?.body === "string" && init.body.includes('"client_playback_context"');
    if (isPlayback) {
      try {
        const body = JSON.parse(init.body);
        if (describeMpv(body)) {
          preferOriginal(body);
          request = { ...init, body: JSON.stringify(body) };
        }
      } catch {
        // not JSON
      }
    }
    const url = new URL(input instanceof Request ? input.url : input, location.href);
    const spared = await spareSubtitleDownload(url);
    if (spared) return spared;
    let response = await nativeFetch.call(this, input, request);
    if (isPlayback) response = await sendOriginalToMpv(response);
    if (isPlayback && response.ok) {
      await response
        .clone()
        .json()
        .then(notePlan)
        .catch(() => {});
    }
    if (response.ok) keepSubtitleFile(url, response);
    return response;
  };

  // ── Subtitles ─────────────────────────────────────────────────────────────
  // mpv draws them. Silo's player still picks the track and loads what isn't in
  // the file mpv plays; its own drawing is turned off meanwhile. It has no
  // interface for this, so the choice is read from its React components. When
  // that finds nothing, for example after a Silo update, the page draws them.

  /** Subtitle scripts and their fonts, as Silo's player downloaded them, by path. */
  const scripts = new Map();
  const fonts = new Map();
  function keepSubtitleFile(url, response) {
    const [, kind] = /\/subtitles\/[^/]+?(\.ass|\.ssa|\/fonts)$/i.exec(url.pathname) || [];
    if (!kind) return;
    const copy = response.clone();
    if (kind === "/fonts") {
      const script = url.pathname.replace(/\/fonts$/, "");
      copy.json().then(({ items }) => fonts.set(script, items)).catch(() => {});
    } else {
      copy.text().then((text) => scripts.set(url.pathname, text)).catch(() => {});
    }
  }

  // For an ASS track, or its fonts, the server reads the whole video file. That
  // can take minutes and slows the video down, for a track that mpv already
  // has. Silo's player gets an empty script instead once mpv shows the track.
  const spares = new Set();
  const waiting = [];
  async function spareSubtitleDownload(url) {
    const [, number, kind] = /\/subtitles\/(\d+)(\.ass|\.ssa|\/fonts)$/i.exec(url.pathname) || [];
    if (!kind) return null;
    const stream = subtitleStream(plan, Number(number));
    if (stream === null) return null;
    const drawn = await new Promise((resolve) => waiting.push({ stream, resolve }));
    if (!drawn) return null;
    spares.add(url.pathname);
    return kind === "/fonts"
      ? Response.json({ items: [] })
      : new Response("[Script Info]\nScriptType: v4.00+\n\n[Events]\nFormat: Layer, Start, End, Style, Text\n");
  }
  function settleWaiting(drawn, stream) {
    for (const item of waiting.splice(0)) {
      if (stream === undefined || item.stream === stream) item.resolve(drawn);
      else waiting.push(item);
    }
  }
  /** Loads a script that Silo's player was spared and now needs, after a change of quality. */
  function loadSpared(track) {
    for (const address of [track.url, track.font_bundle_url]) {
      const url = address && new URL(address, location.href);
      if (!url || !spares.delete(url.pathname)) continue;
      nativeFetch(url).then((response) => response.ok && keepSubtitleFile(url, response)).catch(() => {});
    }
  }

  // ── Playback information ──────────────────────────────────────────────────

  /** Whether mpv plays the file itself, or why the server changes it. */
  function describeStream() {
    if (!plan) return "—";
    if (plan.delivery === "original_http") return "Original file";
    if (plan.delivery !== "server_transcode_hls") return "Repackaged by the server";
    const reason = plan.bandwidth_limit
      ? "earlier buffering"
      : {
          quality_bandwidth_limit: "slow connection",
          quality_bandwidth_cap: "bitrate limit",
          quality_fixed_rung: "chosen quality",
          subtitle_burn_in_required: "subtitles",
        }[plan.decision_reason];
    return reason ? `Converted: ${reason}` : "Converted by the server";
  }

  /** Adds what mpv sends to the screen to Silo's playback information, while that is open. */
  function showOutput({ output, element }) {
    const panel = element.parentElement?.querySelector('[role="region"].hud-panel-scroll section:has(> dl)')?.parentElement;
    if (!panel || !output) return;
    let section = panel.querySelector("[data-zephyr-output]");
    if (!section) {
      section = panel.querySelector("section:has(> dl > div)")?.cloneNode(true);
      if (!section) return;
      section.dataset.zephyrOutput = "";
      section.querySelector("h3").textContent = "mpv";
      const [row] = section.querySelectorAll("dl > div");
      section.querySelector("dl").replaceChildren(row, row.cloneNode(true), row.cloneNode(true));
      panel.prepend(section);
    }
    const range = output.video ? (output.screen ? "HDR" : "SDR, converted from HDR") : output.screen ? "SDR video, HDR screen" : "SDR";
    const rows = [
      ["Stream", describeStream()],
      ["Picture", range],
      ["Decoder", output.decoder === "no" ? "Processor" : `Graphics card (${output.decoder})`],
    ];
    section.querySelectorAll("dl > div").forEach((row, i) => {
      const [label, value] = row.children;
      if (label.textContent !== rows[i][0]) label.textContent = rows[i][0];
      if (value.textContent !== rows[i][1]) value.textContent = value.title = rows[i][1];
    });
  }

  let pageDraws = false;
  function setPageDraws(on) {
    pageDraws = on;
    if (on) settleWaiting(false);
    document.documentElement.classList.toggle("zephyr-page-subtitles", on);
  }

  /** What Silo's player shows now: its controls' properties, the plan and the subtitle settings. */
  function readPlayer(element) {
    const key = Object.keys(element).find((k) => k.startsWith("__reactFiber$"));
    let fiber = key && element[key];
    if (!fiber) return null;
    while (fiber.return) fiber = fiber.return;
    let controls = null;
    let plan = null;
    let queries = null;
    const stack = [fiber.stateNode?.current];
    while (stack.length) {
      const node = stack.pop();
      if (!node) continue;
      const props = node.memoizedProps;
      if (props && typeof props === "object") {
        if ("activeSubtitleIndex" in props && "subtitleDelayMs" in props && Array.isArray(props.subtitleTracks)) controls ??= props;
        if (props.plan?.subtitle?.inventory) plan ??= props.plan;
        if (typeof props.client?.getQueryCache === "function") queries ??= props.client;
      }
      stack.push(node.sibling, node.child);
    }
    if (!controls || !plan) return null;
    const setting = (name) => {
      const query = queries?.getQueryCache().getAll().find((q) => q.queryKey?.includes(name));
      const value = query?.state.data?.[name]?.value;
      try {
        return typeof value === "string" ? JSON.parse(value) : value;
      } catch {
        return undefined;
      }
    };
    return { controls, plan, look: setting("playback.subtitle_appearance"), brightness: setting("playback.subtitle_brightness") };
  }

  // ── mpv's keyboard controls ───────────────────────────────────────────────
  // See keys.js. The ones that concern Silo's player go through its controls, so
  // that its buttons, its progress reports and converted videos stay right.

  /** Whether an open menu, a dialog or a control picked with Tab should get this key. */
  function pageWantsKey(key) {
    const focused = document.activeElement;
    if (focused?.matches("input:not([type=range]), textarea, select, [contenteditable]")) return true;
    const open = document.querySelectorAll('[role="menu"], [role="listbox"], [role="dialog"], [data-player-menu], dialog[open]');
    if ([...open].some((menu) => menu.checkVisibility({ visibilityProperty: true }))) return true;
    if (!focused?.matches(":focus-visible")) return false;
    if (focused.matches('[role="slider"], input')) return /^(LEFT|RIGHT|UP|DOWN|HOME|PGUP|PGDWN)$/.test(key);
    return focused.matches("a, button") && /^(ENTER|KP_ENTER|SPACE| )$/.test(key);
  }

  const clock = (seconds) => {
    const s = Math.max(0, Math.floor(seconds || 0));
    const two = (n) => String(n).padStart(2, "0");
    return `${s >= 3600 ? `${Math.floor(s / 3600)}:` : ""}${two(Math.floor(s / 60) % 60)}:${two(s % 60)}`;
  };

  /** Where the last of several quick seeks went; Silo's controls show it a moment later. */
  let sought = { at: 0, to: 0 };

  function runKey({ key, text, action }) {
    const answer = (data) => bridge.send("key", { key, text, ...data });
    if (pageWantsKey(key)) return answer({ forPage: true });
    if (!action) return; // held, for something that doesn't repeat
    if (!action.page) return answer({});
    const show = (message) => answer({ show: message });
    const { value } = action;
    if (action.page === "leave") return answer({ leave: true });
    if (action.page === "escape") return fullscreenElement ? document.exitFullscreen() : answer({ forPage: true });
    const player = current;
    const controls = player && readPlayer(player.element)?.controls;
    if (action.page === "fullscreen" && !controls?.onFullscreenToggle) {
      return fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen();
    }
    if (!controls) return;

    const pick = (list, index) => list[(index + value + list.length) % list.length];
    const seek = (to) => {
      const target = Math.max(0, controls.duration > 0 ? Math.min(to, controls.duration - 1) : to);
      sought = { at: performance.now(), to: target };
      controls.onSeek(target);
      show(`${clock(target)} / ${clock(controls.duration)}`);
    };
    const now = performance.now() - sought.at < 1000 ? sought.to : controls.currentTime;
    switch (action.page) {
      case "pause":
        return controls.onPlayPause();
      case "seek":
        return seek(now + value);
      case "start":
        return seek(0);
      case "chapter": {
        const chapters = controls.chapters || [];
        // Shortly after a chapter's start, "previous" means the one before it.
        const at = chapters.findLastIndex((c) => c.start_seconds <= now + 0.5);
        const again = value < 0 && at >= 0 && now - chapters[at].start_seconds > 3;
        const chapter = chapters[again ? at : at + value];
        if (!chapters.length) return show("No chapters");
        return chapter ? seek(chapter.start_seconds) : show(value > 0 ? "Last chapter" : "First chapter");
      }
      case "frame":
        if (!player.isPaused) controls.onPlayPause();
        return answer({ frame: value });
      case "speed": {
        if (!controls.onPlaybackSpeedChange) return;
        const speed = value ? Math.min(4, Math.max(0.25, Math.round((controls.playbackSpeed || 1) * value * 100) / 100)) : 1;
        controls.onPlaybackSpeedChange(speed);
        return show(`Speed: ${speed}×`);
      }
      case "episode": {
        const [has, go] = value > 0 ? [controls.hasNextEpisode, controls.onNextEpisode] : [controls.hasPrevEpisode, controls.onPrevEpisode];
        return has && go ? go() : show(value > 0 ? "No next episode" : "No previous episode");
      }
      case "volume": {
        // Steps of mpv's volume, which is the cube root of a media element's.
        const volume = Math.min(100, Math.max(0, Math.round(Math.cbrt(controls.volume) * 100) + value));
        controls.onVolumeChange((volume / 100) ** 3);
        return show(`Volume: ${volume}%`);
      }
      case "mute":
        controls.onMutedChange(!controls.muted);
        return show(controls.muted ? "Sound on" : "Muted");
      case "audio": {
        const { audioTracks, activeAudioIndex } = controls;
        if (audioTracks.length < 2 || !controls.onAudioSelect) return show("No other audio track");
        const next = (activeAudioIndex + 1) % audioTracks.length;
        controls.onAudioSelect(next, now);
        const track = audioTracks[next];
        return show(`Audio: ${track.title || track.language || next + 1}`);
      }
      case "subtitles": {
        const choices = [null, ...controls.subtitleTracks];
        if (choices.length < 2) return show("No subtitles");
        const next = pick(choices, choices.findIndex((t) => (t ? t.index : null) === controls.activeSubtitleIndex));
        controls.onSubtitleSelect(next ? next.index : null);
        return show(`Subtitles: ${next ? next.label || next.language || next.index : "off"}`);
      }
      case "subtitle-delay": {
        const delay = (controls.subtitleDelayMs || 0) + value;
        controls.onSubtitleDelayChange(delay);
        return show(`Subtitle delay: ${delay} ms`);
      }
      case "fullscreen":
        return controls.onFullscreenToggle();
      case "time":
        return show(`${clock(now)} / ${clock(controls.duration)}`);
      case "info":
        return controls.onTogglePlaybackInfo();
    }
  }

  // ── The phone's remote control ────────────────────────────────────────────
  // Questions from player.js, which speaks with src/remote. Tracks go by their
  // place in Silo's menus.

  /** What Silo's page says went wrong, if it does. */
  function shownError() {
    const alert = document.querySelector('.player-container [role="alert"], .hud [role="alert"]');
    return [...(alert?.querySelectorAll("p") || [])].map((p) => p.textContent.trim()).filter(Boolean).join(" ") || null;
  }

  /** "Japanese · Commentary": the phone's list has no room for Silo's own layout. */
  function trackName({ language, embedded_title, title, label }, fallback) {
    let spoken = "";
    try {
      if (language && !/^(und|zxx|mis|mul)$/i.test(language)) spoken = new Intl.DisplayNames([navigator.language], { type: "language" }).of(language);
    } catch {
      spoken = language; // not a language code
    }
    const name = embedded_title || title || label || "";
    if (!spoken || name.toLowerCase().includes(spoken.toLowerCase())) return name || spoken || fallback;
    return name && name !== language ? `${spoken} · ${name}` : spoken;
  }

  function remoteState() {
    const player = current;
    const controls = player && readPlayer(player.element)?.controls;
    const error = shownError();
    if (!controls) return { isLoading: !error, error, ...(error && { title: "Couldn't play this" }) };
    const waiting = !player.isPaused && !player.isEnded;
    return {
      sessionId: controls.sessionId ?? null,
      title: controls.title || "Zephyr",
      subtitle: controls.subtitleLabel || null,
      isPlaying: !player.isPaused,
      isLoading: !player.shown && !error,
      isBuffering: !!player.shown && waiting && (player.stalled || player.isSeeking),
      currentTime: controls.currentTime || 0,
      duration: controls.duration > 0 ? controls.duration : 0,
      audioTracks: controls.audioTracks.map((t, i) => ({
        kind: "audio", trackId: i, title: trackName(t, `Audio ${i + 1}`), detail: null,
      })),
      subtitleTracks: controls.subtitleTracks.map((t) => ({
        kind: "subtitle", trackId: t.index, title: trackName(t, `Subtitle ${t.index + 1}`), detail: null,
      })),
      selectedAudioTrackId: controls.audioTracks.length ? controls.activeAudioIndex : null,
      selectedSubtitleTrackId: controls.activeSubtitleIndex ?? null,
      qualityOptions: controls.qualityOptions.map((q) => ({ id: q.id, label: q.label, detail: q.sublabel || null })),
      activeQualityId: controls.activeQualityId || "auto",
      playbackSpeed: controls.playbackSpeed || 1,
      videoGravity: controls.videoFit === "cover" ? "fill" : "fit",
      supportsVideoGravity: true,
      subtitleSyncMs: controls.subtitleDelayMs || 0,
      supportsSubtitleDelay: true,
      volume: controls.volume,
      isMuted: !!controls.muted,
      hasNextEpisode: !!controls.hasNextEpisode,
      error,
    };
  }

  /** Does what a button on the phone says. Gives back why not, if it can't. */
  function remoteControl({ name, seconds, trackId, speed, volume, value, enabled, milliseconds }) {
    const player = current;
    const controls = player && readPlayer(player.element)?.controls;
    if (!controls) return { error: "player_not_ready" };
    const refused = { error: "command_failed" };
    const isNumber = Number.isFinite;
    switch (name) {
      case "play":
      case "pause":
      case "play_pause":
        if (name === "play_pause" || (name === "play") === player.isPaused) controls.onPlayPause();
        return {};
      case "seek": {
        if (!isNumber(seconds)) return refused;
        const to = Math.max(0, controls.duration > 0 ? Math.min(seconds, controls.duration - 1) : seconds);
        sought = { at: performance.now(), to };
        controls.onSeek(to);
        return {};
      }
      case "select_audio_track":
        if (!controls.audioTracks[trackId] || !controls.onAudioSelect) return refused;
        if (trackId !== controls.activeAudioIndex) controls.onAudioSelect(trackId, controls.currentTime);
        return {};
      case "select_subtitle_track": {
        const off = trackId == null || trackId < 0;
        if (!off && !controls.subtitleTracks.some((t) => t.index === trackId)) return refused;
        controls.onSubtitleSelect(off ? null : trackId);
        return {};
      }
      case "set_playback_speed":
        if (!isNumber(speed) || !controls.onPlaybackSpeedChange) return refused;
        controls.onPlaybackSpeedChange(Math.min(4, Math.max(0.25, speed)));
        return {};
      case "set_quality":
        if (!controls.qualityOptions.some((q) => q.id === value)) return refused;
        if (value !== controls.activeQualityId) controls.onQualitySelect(value);
        return {};
      case "set_video_gravity":
        if (value !== "fit" && value !== "fill") return refused;
        if ((value === "fill") !== (controls.videoFit === "cover")) controls.onVideoFitToggle();
        return {};
      case "set_subtitle_sync_ms":
        if (!isNumber(milliseconds)) return refused;
        controls.onSubtitleDelayChange(milliseconds);
        return {};
      case "set_volume":
        if (!isNumber(volume)) return refused;
        controls.onVolumeChange(Math.min(1, Math.max(0, volume)));
        return {};
      case "set_muted":
        controls.onMutedChange(!!enabled);
        return {};
      case "play_next":
        if (!controls.hasNextEpisode || !controls.onNextEpisode) return refused;
        controls.onNextEpisode();
        return {};
      default:
        return refused;
    }
  }

  /**
   * The parts of a phone's request that Silo's address for the player has no
   * room for: where to start, when that isn't where the server left off, and
   * the subtitle track, by its place in the server's list for the file.
   */
  function remoteStart({ resume, subtitle, path }) {
    const begun = performance.now();
    const timer = setInterval(() => {
      if (location.pathname !== path || performance.now() - begun > 60_000) return clearInterval(timer);
      const player = current;
      if (!player?.shown) return;
      const controls = readPlayer(player.element)?.controls;
      if (!controls) return;
      clearInterval(timer);
      if (resume > 0 && Math.abs(controls.currentTime - resume) > 15) controls.onSeek(resume);
      if (!(subtitle >= 0)) return;
      // The player lists the files next to the video first, then the tracks in it.
      const tracks = catalogSubtitles(player.element, controls.mediaFileId);
      const picked = tracks?.[subtitle];
      if (!picked) return;
      const index = [...tracks.filter((t) => t.external), ...tracks.filter((t) => !t.external)].indexOf(picked);
      if (index !== controls.activeSubtitleIndex && controls.subtitleTracks.some((t) => t.index === index)) controls.onSubtitleSelect(index);
    }, 200);
    return {};
  }

  /** The server's list of subtitle tracks for a file, from the components above the player. */
  function catalogSubtitles(element, fileId) {
    let fiber = element[Object.keys(element).find((k) => k.startsWith("__reactFiber$"))];
    for (; fiber; fiber = fiber.return) {
      const { versions } = fiber.memoizedProps || {};
      const version = Array.isArray(versions) && versions.find((v) => v?.file_id === fileId);
      if (Array.isArray(version?.subtitle_tracks)) return version.subtitle_tracks;
    }
    return null;
  }

  const QUESTIONS = { state: remoteState, control: remoteControl, start: remoteStart };

  /** Follows Silo's subtitle choice for one <video> address and hands it to mpv. */
  class Subtitles {
    constructor(player) {
      this.player = player;
      this.sent = {};
      this.checkedAt = 0;
      this.since = 0;
      this.id = 0;
      this.key = null;
      this.refused = null; // a choice mpv couldn't show
    }

    /** Sends a message when its content differs from the last one of its type. */
    tell(type, data) {
      const value = JSON.stringify(data);
      if (this.sent[type] === value) return;
      this.sent[type] = value;
      this.player.send(type, data);
    }

    show(key, message) {
      if (key === this.key) return;
      this.key = key;
      // Silo's "loading subtitles" is about its own copy.
      document.documentElement.classList.toggle("zephyr-subtitles-in-file", message.kind === "stream");
      this.player.send("subtitles", { ...message, id: ++this.id });
    }

    /** Silo has a subtitle brightness for each kind of picture. It doesn't know that mpv shows HDR. */
    range(controls, plan) {
      if (!this.player.output?.screen || !this.player.output.video) return controls.activeDynamicRange;
      const dolbyVision = plan.claims?.video?.dolby_vision || plan.effective_recipe?.dynamic_range === "dolby_vision";
      return dolbyVision ? "dolbyVision" : "hdr";
    }

    update(now) {
      if (now - this.checkedAt < 150 || this.player.ready < 2) return;
      this.checkedAt = now;
      this.since ||= now;
      const state = readPlayer(this.player.element);
      if (!state) {
        // The controls appear a moment after the picture.
        if (this.key === null && now - this.since > 3000) setPageDraws(true);
        return;
      }
      const { controls, plan, look, brightness } = state;
      this.tell("subtitle-look", { look, brightness: brightness?.[this.range(controls, plan)] ?? 100 });
      const bar = controls.visible && this.player.element.parentElement?.querySelector("[data-player-seek-slider]")?.getBoundingClientRect();
      this.tell("subtitle-lift", { lift: bar && bar.top > innerHeight / 2 ? Math.round((1 - bar.top / innerHeight) * 1000) / 1000 : 0 });

      const track = controls.subtitleTracks.find((t) => t.index === controls.activeSubtitleIndex);
      if (!track || plan.subtitle.mode === "burn_in") {
        setPageDraws(false);
        return this.show("none", { kind: "none" });
      }
      const delay = (controls.subtitleDelayMs || 0) / 1000;
      const origin = plan.timeline?.timeline_offset_seconds || 0;
      const stream = subtitleStream(plan, track.index);
      const choice = `${plan.plan_id} ${track.index}`;
      if (this.refused === choice) return this.leaveToPage();

      if (stream !== null) {
        setPageDraws(false);
        this.tell("subtitle-delay", { delay });
        return this.show(`${choice} stream`, { kind: "stream", stream, choice });
      }
      if (/^(ass|ssa)$/i.test(track.codec || "")) {
        setPageDraws(false);
        const path = new URL(track.url, location.href).pathname;
        const text = scripts.get(path);
        loadSpared(track);
        if (text === undefined) return this.show("none", { kind: "none" }); // still loading
        const own = fonts.get(path.replace(/\.\w+$/, "")) || [];
        this.tell("subtitle-delay", { delay: delay - origin });
        const same = this.script === text && this.fontCount === own.length;
        if (!same) this.scriptRevision = (this.scriptRevision || 0) + 1;
        this.script = text;
        this.fontCount = own.length;
        return this.show(`${choice} script ${this.scriptRevision}`, { kind: "script", text, fonts: own, choice });
      }
      // Bitmaps of a converted stream come in pieces that only the page can join.
      if (/pgs|dvd|dvb|vobsub/i.test(track.codec || "")) return this.leaveToPage();

      setPageDraws(false);
      const text = this.player.tracks.findLast((t) => t.mode !== "disabled");
      if (!text?.all.length) return this.show("none", { kind: "none" });
      // Cues arrive in bursts, and Silo moves them itself for a delay.
      const version = `${choice} cues ${text.number} ${text.version} ${delay} ${origin}`;
      if (version !== this.version) {
        this.version = version;
        this.versionSince ??= now;
        this.versionAt = now;
      }
      if (version === this.key || (now - this.versionAt < 140 && now - this.versionSince < 1500)) return;
      this.versionSince = null;
      this.tell("subtitle-delay", { delay: 0 });
      const cues = text.all.map((c) => ({ start: c.startTime, end: c.endTime, text: c.text }));
      this.show(version, { kind: "cues", cues, choice });
    }

    leaveToPage() {
      setPageDraws(true);
      this.show("none", { kind: "none" });
    }
  }

  // ── The <video> element ───────────────────────────────────────────────────

  class Ranges {
    constructor(list) {
      this.list = list;
    }
    get length() {
      return this.list.length;
    }
    start(i) {
      return this.list[i][0];
    }
    end(i) {
      return this.list[i][1];
    }
  }

  /** A TextTrack whose cues follow mpv's clock; the element's own never advance. */
  let trackNumber = 0;
  class Track extends EventTarget {
    constructor(kind, label, language) {
      super();
      this.number = ++trackNumber;
      this.version = 0;
      Object.assign(this, { kind, label, language, mode: "disabled", all: [], active: [] });
    }
    get cues() {
      return this.mode === "disabled" ? null : this.all;
    }
    get activeCues() {
      return this.mode === "disabled" ? null : this.active;
    }
    addCue(cue) {
      this.all.push(cue);
      this.version++;
    }
    removeCue(cue) {
      const i = this.all.indexOf(cue);
      if (i < 0) return;
      this.all.splice(i, 1);
      this.version++;
    }
    update(time) {
      const next = this.mode === "disabled" || !pageDraws ? [] : this.all.filter((c) => c.startTime <= time && time < c.endTime);
      if (next.length === this.active.length && next.every((c, i) => c === this.active[i])) return;
      this.active = next;
      this.dispatchEvent(new Event("cuechange"));
    }
  }

  // mpv has no picture in picture, so Silo leaves it out of the More menu.
  Object.defineProperty(Document.prototype, "pictureInPictureEnabled", { configurable: true, get: () => false });

  const SESSION_EVENTS = new Set(["play", "playing", "pause", "seeked", "ratechange", "durationchange", "ended", "error"]);
  const PROPERTIES = [
    "src", "currentSrc", "currentTime", "duration", "paused", "ended", "seeking", "readyState", "networkState",
    "buffered", "seekable", "volume", "muted", "playbackRate", "videoWidth", "videoHeight", "error",
    "webkitDecodedFrameCount", "webkitDroppedFrameCount", "disablePictureInPicture",
  ];
  const METHODS = [
    "play", "pause", "load", "getVideoPlaybackQuality", "requestVideoFrameCallback", "cancelVideoFrameCallback",
    "addTextTrack", "requestPictureInPicture", "removeAttribute",
  ];

  let nextToken = 1;
  /** @type {MpvElement | null} */
  let current = null;

  class MpvElement {
    constructor(element, url) {
      this.element = element;
      this.url = url;
      this.token = nextToken++;
      this.target = 0; // where a seek is heading
      this.position = 0;
      this.positionAt = performance.now();
      this.moving = false; // the clock runs between mpv's reports
      this.length = NaN;
      this.isPaused = true;
      this.isEnded = false;
      this.isSeeking = false;
      this.ready = 0;
      this.stalled = false;
      this.volumeValue = element.volume;
      this.mutedValue = element.muted;
      this.rate = element.defaultPlaybackRate || 1;
      this.width = 0;
      this.height = 0;
      this.fps = 24;
      this.cachedTo = 0;
      this.dropped = 0;
      this.failure = null;
      this.sent = false;
      this.callbacks = new Map();
      this.nextCallback = 1;
      this.presented = 0;
      this.newFrame = false;
      this.lastFrameAt = 0;
      this.lastTimeupdate = 0;
      this.tracks = [];
      this.subtitles = new Subtitles(this);
      const audio = plannedAudio;
      const subtitle = subtitleStream(plan, plan?.selected_tracks?.subtitle?.index);
      // Silo often sets the start position right after the address.
      queueMicrotask(() => {
        if (current !== this) return;
        this.sent = true;
        this.send("load", {
          url: new URL(url, location.href).href,
          audio,
          subtitle,
          start: this.target,
          paused: this.isPaused,
          volume: this.volumeValue,
          muted: this.mutedValue,
          rate: this.rate,
        });
      });
      this.fire("loadstart");
      this.tick = this.tick.bind(this);
      this.frame = requestAnimationFrame(this.tick);
      this.observer = new ResizeObserver(() => this.layout());
      this.observer.observe(element);
      this.classes = new MutationObserver(() => this.layout());
      this.classes.observe(element, { attributes: true, attributeFilter: ["class", "style"] });
    }

    send(type, data = {}) {
      bridge.send(type, { ...data, token: this.token });
    }
    fire(name) {
      this.element.dispatchEvent(new Event(name));
      if (SESSION_EVENTS.has(name)) updateMediaSession(this);
    }

    /** Where the page shows the video, as fractions of the window, and how it fills that box. */
    layout() {
      const box = this.element.getBoundingClientRect();
      const style = getComputedStyle(this.element);
      if (!box.width || !box.height) return;
      this.send("layout", {
        left: box.left / innerWidth,
        right: 1 - box.right / innerWidth,
        top: box.top / innerHeight,
        bottom: 1 - box.bottom / innerHeight,
        cover: style.objectFit === "cover",
      });
    }

    // HTMLMediaElement
    get src() {
      return this.url;
    }
    set src(value) {
      attach(this.element, value);
    }
    get currentSrc() {
      return this.url;
    }
    get currentTime() {
      if (this.isSeeking || this.ready < 1) return this.target;
      if (this.isEnded) return Number.isFinite(this.length) ? this.length : this.position;
      const running = this.moving && !this.isPaused && !this.stalled;
      const time = this.position + (running ? ((performance.now() - this.positionAt) / 1000) * this.rate : 0);
      return Math.max(0, Number.isFinite(this.length) ? Math.min(time, this.length) : time);
    }
    set currentTime(value) {
      const time = Number(value);
      if (!Number.isFinite(time)) throw new TypeError("The provided double value is non-finite.");
      this.target = Math.max(0, Number.isFinite(this.length) ? Math.min(time, this.length) : time);
      if (!this.sent) return; // part of the load
      if (this.ready >= 1) {
        this.isSeeking = true;
        this.isEnded = false;
        this.ready = 1;
        queueMicrotask(() => this.isSeeking && this.fire("seeking"));
      }
      this.send("seek", { time: this.target });
    }
    get duration() {
      return this.length;
    }
    get paused() {
      return this.isPaused;
    }
    get ended() {
      return this.isEnded;
    }
    get seeking() {
      return this.isSeeking;
    }
    get readyState() {
      return this.ready;
    }
    get networkState() {
      return this.failure ? 3 : this.ready >= 3 ? 1 : 2;
    }
    get buffered() {
      if (this.ready < 1) return new Ranges([]);
      const now = this.currentTime;
      return new Ranges([[Math.min(now, this.position), Math.max(now, this.cachedTo)]]);
    }
    get seekable() {
      return new Ranges(Number.isFinite(this.length) ? [[0, this.length]] : []);
    }
    get volume() {
      return this.volumeValue;
    }
    set volume(value) {
      if (!(value >= 0 && value <= 1)) {
        throw new DOMException("The volume provided is outside the range [0, 1].", "IndexSizeError");
      }
      if (value === this.volumeValue) return;
      this.volumeValue = value;
      this.send("volume", { volume: value, muted: this.mutedValue });
      this.fire("volumechange");
    }
    get muted() {
      return this.mutedValue;
    }
    set muted(value) {
      if (!!value === this.mutedValue) return;
      this.mutedValue = !!value;
      this.send("volume", { volume: this.volumeValue, muted: this.mutedValue });
      this.fire("volumechange");
    }
    get playbackRate() {
      return this.rate;
    }
    set playbackRate(value) {
      const rate = Math.min(4, Math.max(0.25, Number(value) || 1));
      if (rate === this.rate) return;
      this.settle();
      this.rate = rate;
      this.send("rate", { rate });
      this.fire("ratechange");
    }
    get videoWidth() {
      return this.width;
    }
    get videoHeight() {
      return this.height;
    }
    get error() {
      return this.failure;
    }
    get webkitDecodedFrameCount() {
      return this.presented;
    }
    get webkitDroppedFrameCount() {
      return this.dropped;
    }
    get disablePictureInPicture() {
      return true;
    }

    async play() {
      if (this.failure) throw new DOMException("The media could not be played.", "NotSupportedError");
      if (!this.isPaused) return;
      if (this.isEnded) this.currentTime = 0;
      this.settle();
      this.isPaused = false;
      if (this.sent) this.send("pause", { paused: false });
      this.fire("play");
      if (this.ready >= 3) this.fire("playing");
    }
    pause() {
      if (this.isPaused) return;
      this.settle();
      this.isPaused = true;
      if (this.sent) this.send("pause", { paused: true });
      this.fire("timeupdate");
      this.fire("pause");
    }
    load() {}
    removeAttribute(name) {
      if (String(name).toLowerCase() === "src") detach(this.element);
      else Element.prototype.removeAttribute.call(this.element, name);
    }
    requestPictureInPicture() {
      return Promise.reject(new DOMException("Picture-in-picture is unavailable with mpv.", "NotSupportedError"));
    }
    getVideoPlaybackQuality() {
      return {
        creationTime: performance.now(),
        totalVideoFrames: this.presented,
        droppedVideoFrames: this.dropped,
        corruptedVideoFrames: 0,
      };
    }
    requestVideoFrameCallback(callback) {
      const id = this.nextCallback++;
      this.callbacks.set(id, callback);
      return id;
    }
    cancelVideoFrameCallback(id) {
      this.callbacks.delete(id);
    }
    addTextTrack(kind, label = "", language = "") {
      const track = new Track(kind, label, language);
      this.tracks.push(track);
      return track;
    }

    /** Freezes the running clock at its current value before its speed changes. */
    settle() {
      this.position = this.currentTime;
      this.positionAt = performance.now();
    }

    /** Silo hides the cursor with its controls. Chromium only notices that while it has the mouse over the page. */
    followCursor() {
      const box = this.element.parentElement;
      const hidden = !!box && getComputedStyle(box).cursor === "none";
      if (hidden === this.cursorHidden) return;
      this.cursorHidden = hidden;
      this.send("cursor", { hidden });
    }

    tick(now) {
      if (current !== this) return;
      this.frame = requestAnimationFrame(this.tick);
      const time = this.currentTime;
      const playing = this.moving && !this.isPaused && !this.isSeeking && !this.stalled && this.ready >= 3;
      this.subtitles.update(now);
      if (now - (this.lookedAt || 0) > 100) {
        this.lookedAt = now;
        this.followCursor();
        showOutput(this);
      }
      for (const track of this.tracks) track.update(time);
      if (playing && now - this.lastTimeupdate >= 250) {
        this.lastTimeupdate = now;
        this.fire("timeupdate");
      }
      // Subtitle renderers draw on these: once per video frame, and once
      // after a seek while paused. With mpv drawing, they have little to do.
      const interval = pageDraws ? 1000 / this.fps - 4 : 1000;
      const due = playing && now - this.lastFrameAt >= interval;
      if (!due && !(this.newFrame && !this.isSeeking)) return;
      this.newFrame = false;
      this.lastFrameAt = now;
      const pending = [...this.callbacks.values()];
      this.callbacks.clear();
      const metadata = {
        presentationTime: now,
        expectedDisplayTime: now,
        width: this.width,
        height: this.height,
        mediaTime: time,
        presentedFrames: this.presented,
        processingDuration: 0,
      };
      for (const callback of pending) {
        try {
          callback(now, metadata);
        } catch (err) {
          console.error("[zephyr] video frame callback failed", err);
        }
      }
    }

    // From mpv
    receive(type, data) {
      switch (type) {
        case "loaded":
          this.length = data.duration > 0 ? data.duration : NaN;
          this.width = data.width;
          this.height = data.height;
          this.fps = data.fps > 0 ? Math.min(60, data.fps) : 24;
          this.position = this.target;
          this.ready = 1;
          this.fire("durationchange");
          this.fire("loadedmetadata");
          if (this.width) this.fire("resize");
          this.layout();
          break;
        case "showing": {
          // A picture is on screen, after loading or after a seek.
          const first = !this.shown;
          this.shown = true;
          if (this.ready < 1 || (this.isSeeking && !data.settled)) break;
          this.position = data.time;
          this.positionAt = performance.now();
          this.moving = true;
          this.ready = 4;
          this.newFrame = true;
          if (this.isSeeking) {
            this.isSeeking = false;
            this.fire("timeupdate");
            this.fire("seeked");
          }
          if (first) this.fire("loadeddata");
          this.fire("canplay");
          this.fire("canplaythrough");
          if (!this.isPaused) this.fire("playing");
          break;
        }
        case "time":
          if (this.isSeeking || this.isEnded || this.ready < 1) break;
          this.position = data.time;
          this.positionAt = performance.now();
          this.presented = data.frames ?? this.presented;
          this.dropped = data.dropped ?? this.dropped;
          break;
        case "video":
          if (data.width === this.width && data.height === this.height) break;
          this.width = data.width;
          this.height = data.height;
          if (this.ready >= 1) this.fire("resize");
          break;
        case "duration":
          if (!(data.duration > 0) || this.ready < 1 || data.duration === this.length) break;
          this.length = data.duration;
          this.fire("durationchange");
          break;
        case "cache":
          this.cachedTo = data.end;
          this.fire("progress");
          if (data.idle) this.fire("suspend");
          break;
        case "stalled":
          if (data.stalled === this.stalled) break;
          this.settle();
          this.stalled = data.stalled;
          if (this.ready < 1 || this.isSeeking) break;
          this.ready = this.stalled ? 2 : 4;
          if (this.stalled) this.fire("waiting");
          else {
            this.fire("canplay");
            if (!this.isPaused) this.fire("playing");
          }
          break;
        case "ended":
          if (this.isEnded) break;
          this.settle();
          this.isEnded = true;
          this.isSeeking = false;
          this.fire("timeupdate");
          if (!this.isPaused) {
            this.isPaused = true;
            this.fire("pause");
          }
          this.fire("ended");
          break;
        case "output":
          this.output = data;
          break;
        case "subtitles-shown":
          settleWaiting(true, data.stream);
          break;
        case "subtitles-failed":
          this.subtitles.refused = data.choice;
          break;
        case "failed":
          this.settle();
          this.moving = false;
          this.failure = { code: data.code, message: data.message };
          this.fire("error");
          break;
      }
    }

    destroy() {
      cancelAnimationFrame(this.frame);
      this.observer.disconnect();
      this.classes.disconnect();
      this.callbacks.clear();
      this.send("stop");
    }
  }

  function attach(element, url) {
    if (current) detach(current.element);
    const player = new MpvElement(element, String(url));
    current = player;
    for (const name of PROPERTIES) {
      Object.defineProperty(element, name, {
        configurable: true,
        enumerable: true,
        get: () => player[name],
        set: (value) => {
          player[name] = value;
        },
      });
    }
    for (const name of METHODS) {
      Object.defineProperty(element, name, { configurable: true, writable: true, value: player[name].bind(player) });
    }
  }

  function detach(element) {
    if (!current || current.element !== element) return;
    const player = current;
    current = null;
    player.destroy();
    updateMediaSession(player);
    for (const name of [...PROPERTIES, ...METHODS]) delete element[name];
    element.volume = player.volumeValue;
    element.muted = player.mutedValue;
    element.dispatchEvent(new Event("emptied"));
  }

  const nativeSrc = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "src");
  Object.defineProperty(HTMLMediaElement.prototype, "src", {
    ...nativeSrc,
    set(value) {
      // The player's own <video>; theme music and previews stay in the page.
      if (this instanceof HTMLVideoElement && this.closest(".player-container")) attach(this, value);
      else nativeSrc.set.call(this, value);
    },
  });

  // ── Fullscreen and media keys ─────────────────────────────────────────────
  // Fullscreen is mpv's window, not this hidden page.
  let fullscreenElement = null;
  const setFullscreen = (element) => {
    if (fullscreenElement === element) return;
    fullscreenElement = element;
    document.dispatchEvent(new Event("fullscreenchange"));
  };
  Object.defineProperty(document, "fullscreenElement", { configurable: true, get: () => fullscreenElement });
  Object.defineProperty(document, "fullscreenEnabled", { configurable: true, get: () => true });
  Element.prototype.requestFullscreen = async function () {
    bridge.send("fullscreen", { on: true });
    setFullscreen(this);
  };
  Document.prototype.exitFullscreen = async function () {
    bridge.send("fullscreen", { on: false });
    setFullscreen(null);
  };

  const handlers = new Map();
  const session = navigator.mediaSession;
  const setActionHandler = session?.setActionHandler.bind(session);
  const mediaKey = (details) => {
    const handler = handlers.get(details.action);
    if (handler) handler(details);
    else if (current && details.action === "play") current.play();
    else if (current && details.action === "pause") current.pause();
    else if (current && details.action === "seekto") current.currentTime = details.seekTime;
  };
  const OWN_ACTIONS = ["play", "pause", "seekto"];
  if (session) {
    for (const action of OWN_ACTIONS) setActionHandler(action, mediaKey);
    session.setActionHandler = (action, handler) => {
      if (handler) handlers.set(action, handler);
      else handlers.delete(action);
      if (!OWN_ACTIONS.includes(action)) setActionHandler(action, handler);
    };
  }

  // Plasma's media controls and keys only reach a page that plays sound, and
  // the sound is mpv's. Silence, looped, stands in for it.
  let silence = null;
  function silentClip() {
    const rate = 8000;
    const samples = rate * 10; // Chromium leaves out anything under five seconds.
    const wav = new DataView(new ArrayBuffer(44 + samples));
    const text = (at, value) => [...value].forEach((c, i) => wav.setUint8(at + i, c.charCodeAt(0)));
    text(0, "RIFF");
    wav.setUint32(4, 36 + samples, true);
    text(8, "WAVEfmt ");
    wav.setUint32(16, 16, true);
    wav.setUint16(20, 1, true); // PCM
    wav.setUint16(22, 1, true); // mono
    wav.setUint32(24, rate, true);
    wav.setUint32(28, rate, true);
    wav.setUint16(32, 1, true);
    wav.setUint16(34, 8, true); // 8-bit, where 128 is silence
    text(36, "data");
    wav.setUint32(40, samples, true);
    new Uint8Array(wav.buffer, 44).fill(128);
    const clip = new Audio(URL.createObjectURL(new Blob([wav.buffer], { type: "audio/wav" })));
    clip.loop = true;
    return clip;
  }
  function updateMediaSession(player) {
    if (!session) return;
    silence ??= silentClip();
    if (player !== current || player.isPaused || player.failure) silence.pause();
    else silence.play().catch(() => {});
    if (player !== current) return;
    session.metadata = new MediaMetadata({ title: document.title.replace(/ · Silo$/, "") });
    session.playbackState = player.isPaused ? "paused" : "playing";
    if (Number.isFinite(player.length) && player.length > 0) {
      session.setPositionState({
        duration: player.length,
        position: Math.min(player.currentTime, player.length),
        playbackRate: player.rate,
      });
    }
  }

  bridge.listen((type, data) => {
    if (type === "fullscreen") {
      setFullscreen(data.on ? (fullscreenElement ?? document.documentElement) : null);
    } else if (type === "leave") {
      // The window is closing: leave the way the browser's Back button does,
      // so Silo ends the session and saves the position.
      history.pushState(null, "", "/");
      dispatchEvent(new PopStateEvent("popstate", { state: null }));
    } else if (type === "media-key") {
      if (data.key === "playpause") mediaKey({ action: current?.isPaused ? "play" : "pause" });
      else mediaKey({ action: data.key });
    } else if (type === "key") {
      runKey(data);
    } else if (type === "ask") {
      let answer = null;
      try {
        answer = QUESTIONS[data.question](data.data);
      } catch (err) {
        console.error("[zephyr] the remote control failed:", err);
      }
      bridge.send("answer", { id: data.id, answer });
    } else if (current && data.token === current.token) {
      current.receive(type, data);
    }
  });
}
