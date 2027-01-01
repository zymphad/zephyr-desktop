"use strict";

const api = window.siloDesktop?.files;
const { preview, detectEpisode, naturalCompare } = window.ZephyrRename;
const $ = (id) => document.getElementById(id);

const state = {
  dir: null,
  parent: null,
  entries: [],
  selected: new Set(),
  sort: { key: "name", desc: false },
  showHidden: false,
  silo: { hasApiKey: false, rescan: true, mappings: [], nas: [], server: null },
  places: { libraries: [], nas: [], mounts: [] },
  lastClicked: null,
  cameFrom: null, // the subfolder just left, marked in the list after going up
};

// ── helpers ───────────────────────────────────────────────────────────────

function cleanError(err) {
  return String(err?.message || err || "Something went wrong.").replace(/^Error invoking remote method '[^']+': (Error: )?/, "");
}

function toast(message, kind = "info", ms = 6000) {
  const el = document.createElement("div");
  el.className = `toast ${kind}`;
  el.textContent = message;
  $("toasts").append(el);
  setTimeout(() => el.remove(), ms);
}

function formatSize(bytes) {
  if (bytes === null || bytes === undefined) return "";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let v = bytes;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v >= 10 || i === 0 ? v.toFixed(0) : v.toFixed(1)} ${units[i]}`;
}

const dateFmt = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
const formatDate = (ms) => (ms ? dateFmt.format(new Date(ms)) : "");

function fileIcon(e) {
  if (e.isDir) return "📁";
  const ext = e.name.split(".").pop().toLowerCase();
  if (["mkv", "mp4", "avi", "m4v", "mov", "webm", "ts", "wmv"].includes(ext)) return "🎬";
  if (["mp3", "flac", "m4a", "m4b", "ogg", "opus", "aac", "wav"].includes(ext)) return "🎵";
  if (["srt", "ass", "ssa", "vtt", "sub", "idx"].includes(ext)) return "💬";
  if (["jpg", "jpeg", "png", "webp", "gif"].includes(ext)) return "🖼️";
  if (["epub", "pdf", "cbz", "cbr", "mobi", "azw3"].includes(ext)) return "📖";
  return "📄";
}

/** "MKV video", "SRT subtitles", "Folder"… for the Type column and its sort. */
function fileType(e) {
  if (e.isDir) return "Folder";
  const i = e.name.lastIndexOf(".");
  if (i <= 0 || i === e.name.length - 1) return "File";
  const ext = e.name.slice(i + 1).toLowerCase();
  const kind =
    ["mkv", "mp4", "avi", "m4v", "mov", "webm", "ts", "wmv", "m2ts", "mpg", "mpeg", "flv"].includes(ext) ? "video"
    : ["mp3", "flac", "m4a", "m4b", "ogg", "opus", "aac", "wav"].includes(ext) ? "audio"
    : ["srt", "ass", "ssa", "vtt", "sub", "idx", "sup"].includes(ext) ? "subtitles"
    : ["jpg", "jpeg", "png", "webp", "gif", "tbn"].includes(ext) ? "image"
    : ["epub", "pdf", "cbz", "cbr", "mobi", "azw3"].includes(ext) ? "book"
    : ext === "nfo" ? "metadata"
    : ["txt", "md", "log"].includes(ext) ? "text"
    : ["part", "!qb", "tmp", "crdownload"].includes(ext) ? "partial download"
    : "file";
  return `${ext.toUpperCase()} ${kind}`;
}

/** Splits a location into crumbs: "smb://nas/Media/TV" → [nas · Media, TV]. */
function crumbsOf(loc) {
  const m = /^smb:\/\/([^/]+)\/([^/]+)(\/.*)?$/i.exec(loc);
  if (m) {
    const root = `smb://${m[1]}/${m[2]}`;
    const parts = (m[3] || "").split("/").filter(Boolean);
    return [{ label: `${m[2]} on ${m[1]}`, loc: root }, ...parts.map((p, i) => ({ label: p, loc: `${root}/${parts.slice(0, i + 1).join("/")}` }))];
  }
  const parts = loc.split("/").filter(Boolean);
  return [{ label: "/", loc: "/" }, ...parts.map((p, i) => ({ label: p, loc: "/" + parts.slice(0, i + 1).join("/") }))];
}

function visibleEntries() {
  const f = $("filter").value.toLowerCase(); // as typed, also in the moment before the list follows
  const list = state.entries.filter((e) => (state.showHidden || !e.hidden) && (!f || e.name.toLowerCase().includes(f)));
  const { key, desc } = state.sort;
  list.sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    const c =
      key === "name" ? naturalCompare(a.name, b.name)
      : key === "type" ? naturalCompare(fileType(a), fileType(b)) || naturalCompare(a.name, b.name)
      : (a[key] ?? -1) - (b[key] ?? -1) || naturalCompare(a.name, b.name);
    return desc ? -c : c;
  });
  return list;
}

/** Selected entries in the order shown, which is the order renaming numbers them. */
const selectedEntries = () => visibleEntries().filter((e) => state.selected.has(e.path));

// ── places sidebar ────────────────────────────────────────────────────────

function placeButton(label, sub, loc) {
  const b = document.createElement("button");
  b.type = "button";
  b.className = "place";
  b.title = loc;
  b.dataset.loc = loc;
  b.textContent = label;
  if (sub) {
    const s = document.createElement("small");
    s.textContent = sub;
    b.append(s);
  }
  b.addEventListener("click", () => load(loc));
  return b;
}

function renderPlaces() {
  const { libraries, nas, mounts } = state.places;
  const fill = (id, items, empty) => {
    const ul = $(id);
    ul.replaceChildren();
    if (!items.length) {
      const li = document.createElement("li");
      li.className = "none";
      li.textContent = empty;
      ul.append(li);
    }
    for (const it of items) ul.append(it);
  };
  fill(
    "places-libraries",
    libraries.map((l) => {
      const li = document.createElement("li");
      li.append(placeButton(l.label, l.location.replace(/^smb:\/\//, ""), l.location));
      return li;
    }),
    "Not matched yet: open Silo Settings.",
  );
  fill(
    "places-nas",
    nas.map((n) => {
      const li = document.createElement("li");
      const forget = document.createElement("button");
      forget.type = "button";
      forget.className = "forget";
      forget.textContent = "✕";
      forget.title = `Forget ${n.label}`;
      forget.addEventListener("click", async () => {
        await api.nasRemove(n.id);
        await refreshPlaces();
      });
      li.append(placeButton(n.label, "SMB", n.location), forget);
      return li;
    }),
    "None connected.",
  );
  fill(
    "places-mounts",
    mounts.map((m) => {
      const li = document.createElement("li");
      li.append(placeButton(m.location.split("/").pop() || m.location, m.label, m.location));
      return li;
    }),
    "No mounted shares found.",
  );
  markActivePlace();
}

function markActivePlace() {
  let best = null;
  for (const b of document.querySelectorAll(".places .place")) {
    b.classList.remove("active");
    const loc = b.dataset.loc;
    if (state.dir && (state.dir === loc || state.dir.startsWith(loc.replace(/\/$/, "") + "/")) && (!best || loc.length > best.dataset.loc.length)) best = b;
  }
  best?.classList.add("active");
}

async function refreshPlaces() {
  try {
    state.places = await api.places();
  } catch (err) {
    toast(cleanError(err), "error");
  }
  renderPlaces();
}

// ── listing ───────────────────────────────────────────────────────────────

function renderCrumbs() {
  const nav = $("crumbs");
  nav.replaceChildren();
  if (!state.dir) return;
  crumbsOf(state.dir).forEach((c, i) => {
    if (i > 0) {
      const s = document.createElement("span");
      s.className = "sep";
      s.textContent = "/";
      nav.append(s);
    }
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = c.label;
    b.title = c.loc;
    b.addEventListener("click", () => load(c.loc));
    nav.append(b);
  });
  nav.scrollLeft = nav.scrollWidth;
}

function render() {
  renderCrumbs();
  markActivePlace();
  $("empty").hidden = !!state.dir;
  $("table").hidden = !state.dir;
  $("up").disabled = !state.parent;
  $("refresh").disabled = !state.dir;
  $("new-folder").disabled = !state.dir;
  const onNas = state.dir?.startsWith("smb://");
  $("act-trash").hidden = !!onNas; // a NAS share has no desktop Trash

  for (const th of document.querySelectorAll("th.sortable")) {
    th.classList.toggle("sorted", th.dataset.sort === state.sort.key);
    th.classList.toggle("desc", th.dataset.sort === state.sort.key && state.sort.desc);
  }

  const tbody = $("rows");
  tbody.replaceChildren();
  const list = visibleEntries();
  for (const e of list) {
    const tr = document.createElement("tr");
    tr.className = `${e.isDir ? "dir" : "file"}${e.hidden ? " hidden-file" : ""}${state.selected.has(e.path) ? " selected" : ""}${e.path === state.cameFrom ? " came-from" : ""}`;

    const tdCheck = document.createElement("td");
    tdCheck.className = "check";
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.checked = state.selected.has(e.path);
    cb.setAttribute("aria-label", `Select ${e.name}`);
    cb.addEventListener("click", (ev) => {
      ev.stopPropagation();
      toggleSelect(e, ev.shiftKey, true);
    });
    tdCheck.append(cb);

    const tdName = document.createElement("td");
    tdName.className = "name";
    const ico = document.createElement("span");
    ico.className = "ico";
    ico.textContent = fileIcon(e);
    const a = document.createElement("a");
    a.textContent = e.name;
    a.title = e.name;
    if (e.isDir) {
      a.addEventListener("click", (ev) => {
        ev.stopPropagation();
        load(e.path);
      });
    }
    tdName.append(ico, a);

    const tdType = document.createElement("td");
    tdType.className = "type";
    tdType.textContent = fileType(e);

    const tdSize = document.createElement("td");
    tdSize.className = "num";
    tdSize.textContent = e.isDir ? "" : formatSize(e.size);
    const tdDate = document.createElement("td");
    tdDate.className = "date";
    tdDate.textContent = formatDate(e.mtime);

    tr.append(tdCheck, tdName, tdType, tdSize, tdDate);
    tr.addEventListener("click", (ev) => toggleSelect(e, ev.shiftKey, ev.ctrlKey || ev.metaKey));
    tr.addEventListener("dblclick", () => e.isDir && load(e.path));
    tbody.append(tr);
  }

  const all = $("select-all");
  const selVisible = list.filter((e) => state.selected.has(e.path)).length;
  all.checked = list.length > 0 && selVisible === list.length;
  all.indeterminate = selVisible > 0 && selVisible < list.length;

  // Actions only touch what the list shows, so only that is counted.
  $("actionbar").hidden = selVisible === 0;
  $("selection-count").textContent = `${selVisible} selected`;
  if (!$("rename-panel").hidden) renderPreview();
}

// ── column widths ─────────────────────────────────────────────────────────

const COLUMN_DEFAULTS = { name: null, type: 144, size: 112, mtime: 176 }; // null: takes the space left
const COLUMN_MIN = { name: 120, type: 56, size: 56, mtime: 72 };
const COLUMN_MAX = 2400;
let columnWidths = { ...COLUMN_DEFAULTS };

const headerOf = (key) => document.querySelector(`th[data-sort="${key}"]`);

function applyColumns() {
  const table = $("table");
  const sized = columnWidths.name !== null;
  let total = headerOf("name").previousElementSibling.offsetWidth || 38;
  for (const [key, width] of Object.entries(columnWidths)) {
    table.querySelector(`col[data-col="${key}"]`).style.width = width === null ? "" : `${width}px`;
    total += width ?? COLUMN_MIN.name;
  }
  // Until a column is resized, Name fills the window. After that every width is
  // the user's, and the list scrolls sideways when they don't all fit.
  table.classList.toggle("sized", sized);
  table.style.minWidth = `${total}px`;
}

function setColumn(key, width) {
  if (columnWidths.name === null) {
    for (const k of Object.keys(columnWidths)) columnWidths[k] = headerOf(k).offsetWidth;
  }
  columnWidths[key] = Math.round(Math.min(COLUMN_MAX, Math.max(COLUMN_MIN[key], width)));
  applyColumns();
}

function saveColumns(widths = columnWidths) {
  api.saveColumns(widths).catch((err) => toast(`Couldn't save the column widths: ${cleanError(err)}`, "error"));
}

function restoreColumns(saved) {
  if (saved && Object.keys(COLUMN_DEFAULTS).every((k) => saved[k] >= COLUMN_MIN[k] && saved[k] <= COLUMN_MAX)) {
    columnWidths = Object.fromEntries(Object.keys(COLUMN_DEFAULTS).map((k) => [k, saved[k]]));
  }
  applyColumns();
}

/** Width that shows the longest text in a column. */
function fitColumn(key) {
  const th = headerOf(key);
  let widest = 0;
  const range = document.createRange();
  for (const cell of [th, ...document.querySelectorAll(`#rows td:nth-child(${th.cellIndex + 1})`)]) {
    range.selectNodeContents(cell);
    if (cell === th) range.setEndBefore(cell.querySelector(".col-resize"));
    const style = getComputedStyle(cell);
    const sortArrow = cell === th ? 18 : 0;
    widest = Math.max(
      widest,
      range.getBoundingClientRect().width + parseFloat(style.paddingLeft) + parseFloat(style.paddingRight) + sortArrow,
    );
  }
  setColumn(key, Math.ceil(widest) + 1);
}

function setupColumns() {
  for (const key of Object.keys(COLUMN_DEFAULTS)) {
    const th = headerOf(key);
    const grip = document.createElement("span");
    grip.className = "col-resize";
    grip.tabIndex = 0;
    grip.title = "Drag to resize. Double-click to fit. Right-click to reset all columns.";
    grip.setAttribute("role", "separator");
    grip.setAttribute("aria-orientation", "vertical");
    grip.setAttribute("aria-label", `Resize ${th.textContent.trim()} column`);

    let drag = null;
    grip.addEventListener("pointerdown", (ev) => {
      if (ev.button !== 0) return;
      drag = { x: ev.clientX, width: th.offsetWidth, moved: false };
      grip.setPointerCapture(ev.pointerId);
      grip.classList.add("dragging");
    });
    grip.addEventListener("pointermove", (ev) => {
      if (!drag || (!drag.moved && Math.abs(ev.clientX - drag.x) < 3)) return;
      drag.moved = true;
      setColumn(key, drag.width + ev.clientX - drag.x);
    });
    grip.addEventListener("lostpointercapture", () => {
      if (drag?.moved) saveColumns();
      drag = null;
      grip.classList.remove("dragging");
    });
    grip.addEventListener("click", (ev) => ev.stopPropagation()); // don't sort
    grip.addEventListener("dblclick", () => {
      fitColumn(key);
      saveColumns();
    });
    grip.addEventListener("contextmenu", (ev) => {
      ev.preventDefault();
      columnWidths = { ...COLUMN_DEFAULTS };
      saveColumns(null);
      applyColumns();
    });
    grip.addEventListener("keydown", (ev) => {
      if (ev.key !== "ArrowLeft" && ev.key !== "ArrowRight") return;
      ev.preventDefault();
      ev.stopPropagation();
      setColumn(key, th.offsetWidth + (ev.key === "ArrowRight" ? 16 : -16));
      saveColumns();
    });
    th.append(grip);
  }
  applyColumns();
}

function toggleSelect(entry, range, additive) {
  const list = visibleEntries();
  if (range && state.lastClicked) {
    const a = list.findIndex((e) => e.path === state.lastClicked);
    const b = list.findIndex((e) => e.path === entry.path);
    if (a >= 0 && b >= 0) {
      const [lo, hi] = a < b ? [a, b] : [b, a];
      for (let i = lo; i <= hi; i++) state.selected.add(list[i].path);
      render();
      return;
    }
  }
  if (additive) {
    if (state.selected.has(entry.path)) state.selected.delete(entry.path);
    else state.selected.add(entry.path);
  } else {
    const only = state.selected.size === 1 && state.selected.has(entry.path);
    state.selected.clear();
    if (!only) state.selected.add(entry.path);
  }
  state.lastClicked = entry.path;
  render();
}

const scrollPositions = new Map(); // folder → how far its list was scrolled when left

/** The entry in the current folder that is, or contains, the folder just left. */
function entryLeading(from) {
  if (!from) return null;
  const smb = from.startsWith("smb://"); // NAS names ignore case
  const norm = (p) => (smb ? p.toLowerCase() : p);
  return state.entries.find((e) => e.isDir && (norm(from) === norm(e.path) || norm(from).startsWith(`${norm(e.path)}/`))) || null;
}

/** Back where you were after going up; at the top of any other folder. */
function restorePlace() {
  const box = document.querySelector(".listing");
  const row = document.querySelector("tr.came-from");
  box.scrollTop = row ? scrollPositions.get(state.dir) ?? 0 : 0;
  if (!row) return;
  const view = box.getBoundingClientRect();
  const r = row.getBoundingClientRect();
  const header = document.querySelector("#table thead").offsetHeight;
  if (r.top < view.top + header || r.bottom > view.bottom) row.scrollIntoView({ block: "center", inline: "nearest" });
}

let loadCount = 0;

async function load(dir, keepSelection = false) {
  const turn = ++loadCount;
  $("loading").hidden = false;
  try {
    const res = await api.list(dir);
    if (turn !== loadCount) return false; // another folder was opened meanwhile
    const changedDir = res.dir !== state.dir;
    const from = state.dir;
    if (changedDir && from) scrollPositions.set(from, document.querySelector(".listing").scrollTop);
    state.dir = res.dir;
    state.parent = res.parent;
    state.entries = res.entries;
    if (changedDir || !keepSelection) state.selected.clear();
    else {
      const present = new Set(res.entries.map((e) => e.path));
      for (const p of [...state.selected]) if (!present.has(p)) state.selected.delete(p);
    }
    if (changedDir) {
      $("filter").value = "";
      // Numbers meant for one folder's season would be wrong in the next.
      $("r-season").value = $("r-start").value = "";
      $("r-step").value = "1";
      state.cameFrom = entryLeading(from)?.path ?? null;
    }
    render();
    if (changedDir) restorePlace();
    return true;
  } catch (err) {
    if (turn === loadCount) toast(`Couldn't open ${plainPath(dir)}: ${cleanError(err)}`, "error", 9000);
    return false;
  } finally {
    if (turn === loadCount) $("loading").hidden = true;
  }
}

// ── Silo rescan ───────────────────────────────────────────────────────────

async function rescanAfterChange(...dirs) {
  if (!state.silo.rescan || !state.silo.hasApiKey) return;
  try {
    const { results, unmapped } = await api.scan(dirs);
    if (unmapped.length && !results.length) {
      toast("Silo wasn't asked to rescan: this folder isn't matched to a Silo library. Open Silo Settings → Match Automatically.", "info", 9000);
      return;
    }
    const failed = results.filter((r) => !r.ok);
    if (failed.length) toast(`Silo rescan failed: ${failed[0].error}`, "error", 9000);
    else if (results.length) toast(`Silo is rescanning ${results.map((r) => r.path).join(" and ")}`, "ok");
  } catch (err) {
    toast(`Silo rescan failed: ${cleanError(err)}`, "error", 9000);
  }
}

// ── new folder / move ─────────────────────────────────────────────────────

const plainPath = (loc) => loc.replace(/^smb:\/\//, "");

/** Asks for a name and creates the folder. Resolves to its location, or null. */
function newFolder(dir) {
  return new Promise((resolve) => {
    const dlg = $("folder-dialog");
    let made = null;
    $("folder-where").textContent = `In ${plainPath(dir)}`;
    $("folder-name").value = "";
    $("folder-error").hidden = true;
    $("folder-ok").disabled = false;
    $("folder-cancel").onclick = () => dlg.close();
    $("folder-form").onsubmit = async (e) => {
      e.preventDefault(); // stay open until the folder exists
      if ($("folder-ok").disabled) return;
      $("folder-ok").disabled = true;
      $("folder-error").hidden = true;
      try {
        made = await api.mkdir(dir, $("folder-name").value);
        dlg.close();
      } catch (err) {
        $("folder-error").textContent = cleanError(err);
        $("folder-error").hidden = false;
        $("folder-ok").disabled = false;
      }
    };
    dlg.addEventListener("close", () => resolve(made), { once: true });
    dlg.showModal();
    $("folder-name").focus();
  });
}

async function newFolderHere() {
  if (!state.dir) return toast("Open a folder first.", "error");
  const made = await newFolder(state.dir);
  if (!made) return;
  await load(state.dir, true);
  toast(`Created “${made.split("/").pop()}”.`, "ok");
}

async function moveSelected() {
  const entries = selectedEntries();
  if (!entries.length) return;
  const from = state.dir;
  const n = entries.length;
  const what = n === 1 ? `“${entries[0].name}”` : `${n} items`;
  const to = await browseFolder(from, { title: `Move ${what} to…`, ok: "Move Here", moving: entries.map((e) => e.path) });
  if (!to) {
    if (state.dir) load(state.dir, true); // a folder may have been created while browsing
    return;
  }
  const far = shareOf(to) !== shareOf(from);
  if (!far) $("loading").hidden = false; // otherwise the progress bar shows, and browsing goes on
  try {
    const res = await api.move(entries.map((e) => e.path), to);
    if (res.cancelled) toast("Stopped moving. What hadn't finished stays where it was.", "info");
    if (res.done.length) toast(`Moved ${res.done.length} item${res.done.length === 1 ? "" : "s"} to ${plainPath(to)}.`, "ok");
    if (res.failed.length) {
      const f = res.failed[0];
      const kept = res.failed.filter((x) => !res.done.includes(x.path)).length;
      toast(`${kept ? `${kept} not moved. ` : ""}${f.path.split("/").pop()}: ${f.error}`, "error", 12000);
    }
    // The new place first, so Silo can recognise the files as moved.
    if (res.done.length) rescanAfterChange(to, from);
  } catch (err) {
    toast(`Couldn't move: ${cleanError(err)}`, "error", 10000);
  } finally {
    await reloadAfter(from);
  }
}

// ── progress of a move to another share ───────────────────────────────────

const transferRate = { at: 0, done: 0, perSecond: 0 };

function formatTime(seconds) {
  if (seconds < 60) return "less than a minute left";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `about ${minutes} minute${minutes === 1 ? "" : "s"} left`;
  return `about ${Math.floor(minutes / 60)} h ${minutes % 60} min left`;
}

function showTransfer(p) {
  $("transfer").hidden = !p;
  if (!p) {
    Object.assign(transferRate, { at: 0, done: 0, perSecond: 0 });
    $("transfer-cancel").disabled = false;
    return;
  }
  const now = performance.now();
  if (!transferRate.at || p.done < transferRate.done) Object.assign(transferRate, { at: now, done: p.done });
  else if (now - transferRate.at >= 1500) {
    const speed = ((p.done - transferRate.done) * 1000) / (now - transferRate.at);
    transferRate.perSecond = transferRate.perSecond ? transferRate.perSecond * 0.8 + speed * 0.2 : speed;
    Object.assign(transferRate, { at: now, done: p.done });
  }
  const rate = transferRate.perSecond;
  const bar = $("transfer-bar");
  if (p.total) bar.value = Math.min(1, p.done / p.total);
  else bar.removeAttribute("value");
  $("transfer-text").textContent = $("transfer-cancel").disabled
    ? "Stopping…"
    : !p.item
      ? `Getting ready to move ${p.count} item${p.count === 1 ? "" : "s"}…`
      : [
          `Moving ${p.count > 1 ? `${p.item} of ${p.count}: ` : ""}${p.name}`,
          `${formatSize(p.done)} of ${formatSize(p.total)}`,
          ...(rate > 0 ? [`${formatSize(rate)}/s`, formatTime((p.total - p.done) / rate)] : []),
        ].join("  ·  ");
}

/** Shows a folder's new contents after a change, unless another one was opened meanwhile. */
async function reloadAfter(dir) {
  if (state.dir === dir) await load(dir, true);
  else $("loading").hidden = true;
}

// ── delete / trash ────────────────────────────────────────────────────────

function confirmDialog(title, body, okLabel) {
  return new Promise((resolve) => {
    const dlg = $("confirm-dialog");
    $("confirm-title").textContent = title;
    $("confirm-body").textContent = body;
    $("confirm-ok").textContent = okLabel;
    dlg.addEventListener("close", () => resolve(dlg.returnValue === "ok"), { once: true });
    dlg.returnValue = "";
    dlg.showModal();
  });
}

async function trashSelected() {
  const paths = selectedEntries().map((e) => e.path);
  if (!paths.length) return;
  const dir = state.dir;
  if (dir.startsWith("smb://")) return deleteSelected();
  try {
    const res = await api.trash(paths);
    if (res.done.length) toast(`Moved ${res.done.length} item${res.done.length === 1 ? "" : "s"} to the Trash.`, "ok");
    if (res.failed.length) toast(`${res.failed.length} couldn't go to the Trash: ${res.failed[0].error}`, "error", 10000);
    if (res.done.length) rescanAfterChange(dir);
  } catch (err) {
    toast(`Couldn't move to the Trash: ${cleanError(err)}`, "error", 10000);
  } finally {
    await reloadAfter(dir);
  }
}

async function deleteSelected() {
  const entries = selectedEntries();
  if (!entries.length) return;
  const dir = state.dir;
  const names = entries.slice(0, 8).map((e) => `• ${e.name}${e.isDir ? "/" : ""}`).join("\n");
  const more = entries.length > 8 ? `\n…and ${entries.length - 8} more` : "";
  const nasNote = state.dir.startsWith("smb://")
    ? "\n\nThis deletes them on the NAS. If the share's Recycle Bin is on in TOS, they go there; otherwise this can't be undone."
    : "\n\nThis can't be undone.";
  const folders = entries.some((e) => e.isDir) ? " Folders are deleted with everything inside them." : "";
  const ok = await confirmDialog(
    `Delete ${entries.length} item${entries.length === 1 ? "" : "s"}?`,
    `${names}${more}${nasNote}${folders}`,
    "Delete",
  );
  if (!ok) return;
  $("loading").hidden = false;
  try {
    const res = await api.delete(entries.map((e) => e.path));
    if (res.done.length) toast(`Deleted ${res.done.length} item${res.done.length === 1 ? "" : "s"}.`, "ok");
    if (res.failed.length) toast(`Couldn't delete ${res.failed.length}: ${res.failed[0].error}`, "error", 10000);
    if (res.done.length) rescanAfterChange(dir);
  } catch (err) {
    toast(`Couldn't delete: ${cleanError(err)}`, "error", 10000);
  } finally {
    await reloadAfter(dir);
  }
}

// ── rename panel ──────────────────────────────────────────────────────────

function rules() {
  return {
    find: $("r-find").value,
    replace: $("r-replace").value,
    regex: $("r-regex").checked,
    matchCase: $("r-case").checked,
    template: $("r-template").value || "{name}",
    show: $("r-show").value,
    season: $("r-season").value,
    year: $("r-year").value.trim(),
    tvdb: $("r-tvdb").value.trim(),
    tmdb: $("r-tmdb").value.trim(),
    imdb: $("r-imdb").value.trim(),
    start: $("r-start").value,
    step: Number($("r-step").value || 1),
    caseMode: $("r-casemode").value,
    dotsToSpaces: $("r-dots").checked,
    keepExt: $("r-keepext").checked,
  };
}

function currentPreview() {
  const parentName = state.dir ? state.dir.split("/").filter(Boolean).pop() || "" : "";
  const files = selectedEntries().map((e) => ({ name: e.name, isDir: e.isDir, parent: parentName }));
  // NAS shares ignore case: "Film.mkv" and "film.mkv" are the same file there.
  const ignoreCase = !!state.dir?.startsWith("smb://");
  const same = (name) => (ignoreCase ? name.toLowerCase() : name);
  const rows = preview(files, { ...rules(), ignoreCase });
  // A new name that matches a file that isn't being renamed would overwrite it.
  const renaming = new Set(files.map((f) => f.name));
  const others = new Set(state.entries.filter((e) => !renaming.has(e.name)).map((e) => same(e.name)));
  for (const r of rows) if (r.changed && !r.error && others.has(same(r.to))) r.error = "A file with this name already exists";
  return rows;
}

/** Says where the season and episode numbers come from, below their fields. */
function renderNumbersHint() {
  const { template, season, start, step } = rules();
  const uses = (token) => new RegExp(`\\{(${token})(:\\d+)?\\}`).test(template);
  const typed = [season !== "" && !uses("se|season") && "Season", start !== "" && !uses("se|episode|n") && "Start"].filter(Boolean);
  const noSeason = season === "" && uses("se|season") && selectedEntries().some((e) => detectEpisode(e.name).season === null);
  const episodes = start === "" && step === 1 ? "from the file names, or counted from 1 if they have none" : `counted from ${start || 1} in the order listed`;
  $("r-numbers").textContent = typed.length
    ? `${typed.join(" and ")} ${typed.length > 1 ? "aren't" : "isn't"} in the new name yet. Click S01E01 above to add the numbers.`
    : noSeason
      ? "Some file names have no season. Type one in Season."
      : `Season: ${season === "" ? "from the file names" : season}. Episodes: ${episodes}.`;
}

function renderPreview() {
  renderParts();
  renderNumbersHint();
  const rows = currentPreview();
  const list = $("r-preview");
  list.replaceChildren();
  // A sample is enough: the first few, plus any name with a problem.
  const SAMPLE = 3;
  const shown = rows.filter((r, i) => i < SAMPLE || r.error);
  for (const r of shown) {
    const li = document.createElement("li");
    if (r.error) li.className = "bad";
    const from = document.createElement("div");
    from.className = "from";
    from.textContent = r.from;
    const to = document.createElement("div");
    to.className = `to${r.changed ? "" : " same"}`;
    to.textContent = `→ ${r.to}${r.changed ? "" : "  (unchanged)"}`;
    li.append(from, to);
    if (r.error) {
      const e = document.createElement("div");
      e.className = "err";
      e.textContent = r.error;
      li.append(e);
    }
    list.append(li);
  }
  if (rows.length > shown.length) {
    const more = document.createElement("li");
    more.className = "more";
    const n = rows.length - shown.length;
    more.textContent = `…and ${n} more like these`;
    list.append(more);
  }
  const changes = rows.filter((r) => r.changed).length;
  const errors = rows.filter((r) => r.error).length;
  $("r-summary").textContent = `${changes} of ${rows.length} will change${errors ? `, ${errors} with problems` : ""}`;
  $("r-apply").disabled = changes === 0 || errors > 0;
  $("r-apply").textContent = changes ? `Rename ${changes} item${changes === 1 ? "" : "s"}` : "Rename";
}

function openRename() {
  if (!selectedEntries().length) return;
  $("rename-panel").hidden = false;
  renderPreview();
  $("r-find").focus();
}

async function applyRename() {
  const rows = currentPreview().filter((r) => r.changed);
  if (!rows.length || rows.some((r) => r.error)) return;
  $("r-apply").disabled = true;
  const dir = state.dir;
  try {
    const results = await api.rename(dir, rows.map((r) => ({ from: r.from, to: r.to })));
    const ok = results.filter((r) => r.ok);
    const bad = results.filter((r) => !r.ok);
    if (ok.length) toast(`Renamed ${ok.length} item${ok.length === 1 ? "" : "s"}.`, "ok");
    if (bad.length) toast(`${bad.length} couldn't be renamed: ${bad[0].error}`, "error", 10000);
    // Keep the renamed files selected so another pass is easy.
    if (state.dir === dir) for (const r of ok) state.selected.add(`${dir.replace(/\/$/, "")}/${r.to}`);
    await reloadAfter(dir);
    if (ok.length) rescanAfterChange(dir);
  } catch (err) {
    toast(cleanError(err), "error", 10000);
  } finally {
    renderPreview();
  }
}

// ── connect to NAS ────────────────────────────────────────────────────────

function openNas() {
  $("nas-error").hidden = true;
  $("nas-pass").value = "";
  $("nas-dialog").showModal();
  $("nas-host").focus();
}

async function connectNas(event) {
  if (event.submitter?.value !== "connect") return;
  event.preventDefault(); // keep the dialog open until the NAS answers
  const btn = $("nas-connect");
  btn.disabled = true;
  btn.textContent = "Connecting…";
  $("nas-error").hidden = true;
  try {
    const { location } = await api.nasAdd({
      host: $("nas-host").value,
      share: $("nas-share").value,
      username: $("nas-user").value,
      password: $("nas-pass").value,
      domain: $("nas-domain").value,
    });
    $("nas-dialog").close();
    toast(`Connected to ${location.replace(/^smb:\/\//, "")}.`, "ok");
    await refreshPlaces();
    await load(location);
    if (state.silo.hasApiKey && !state.places.libraries.length) openSilo(true);
  } catch (err) {
    $("nas-error").textContent = cleanError(err);
    $("nas-error").hidden = false;
  } finally {
    btn.disabled = false;
    btn.textContent = "Connect";
  }
}

// ── Zephyr's folder browser ───────────────────────────────────────────────

const shareOf = (loc) => (/^smb:\/\/[^/]+\/[^/]+/i.exec(loc)?.[0] || "local").toLowerCase();

function browseFolder(start, { title = "Choose a Folder", ok = "Use This Folder", moving = [] } = {}) {
  return new Promise((resolve) => {
    const dlg = $("browse-dialog");
    let current = null;
    let parent = null;
    let request = 0;
    $("browse-title").textContent = title;
    $("browse-ok").textContent = ok;

    const show = async (loc) => {
      const mine = ++request;
      const list = $("browse-list");
      const far = moving.length > 0 && shareOf(loc) !== shareOf(moving[0]);
      $("browse-note").hidden = !far;
      $("browse-note").textContent =
        "This is another share, so the files are copied there first and then removed here. Large files take a while. " +
        "If the recycle bin is on for the old share, the NAS keeps the originals in it until you empty it.";
      // Nothing can be picked until the folder shown is the folder used.
      current = null;
      $("browse-ok").disabled = $("browse-new").disabled = $("browse-up").disabled = true;
      $("browse-path").textContent = plainPath(loc);
      list.replaceChildren();
      try {
        const res = await api.list(loc);
        if (mine !== request) return;
        current = res.dir;
        parent = res.parent;
        $("browse-path").textContent = plainPath(current);
        const dirs = res.entries.filter((e) => e.isDir && !e.hidden).sort((a, b) => naturalCompare(a.name, b.name));
        if (!dirs.length) {
          const li = document.createElement("li");
          li.className = "none";
          li.textContent = "No folders here.";
          list.append(li);
        }
        for (const d of dirs) {
          const li = document.createElement("li");
          const b = document.createElement("button");
          b.type = "button";
          b.textContent = `📁 ${d.name}`;
          b.disabled = moving.includes(d.path); // a folder can't go into itself
          b.addEventListener("click", () => show(d.path));
          li.append(b);
          list.append(li);
        }
      } catch (err) {
        if (mine !== request) return;
        $("browse-path").textContent = `${plainPath(loc)}: ${cleanError(err)}`;
      }
      $("browse-up").disabled = !parent;
      $("browse-new").disabled = !current;
      $("browse-ok").disabled = !current || (moving.length > 0 && current === state.dir);
    };

    const places = $("browse-places");
    places.replaceChildren();
    const shortcuts = [...(moving.length ? state.places.libraries : []), ...state.places.nas, ...state.places.mounts];
    for (const p of shortcuts) {
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = "chip";
      chip.textContent = p.label;
      chip.addEventListener("click", () => show(p.location));
      places.append(chip);
    }
    $("browse-up").onclick = () => parent && show(parent);
    $("browse-new").onclick = async () => {
      const made = current && (await newFolder(current));
      if (made) show(made);
    };
    dlg.addEventListener("close", () => resolve(dlg.returnValue === "ok" ? current : null), { once: true });
    dlg.returnValue = "";
    dlg.showModal();
    const first = start || state.places.nas[0]?.location || state.places.mounts[0]?.location || "/";
    show(first);
  });
}

// ── Silo settings dialog ─────────────────────────────────────────────────

function mappingRow(m) {
  const wrap = document.createElement("div");
  wrap.className = "mapping";
  const lib = document.createElement("div");
  lib.className = "lib";
  const strong = document.createElement("strong");
  strong.textContent = m.library || "Library folder";
  const code = document.createElement("code");
  code.textContent = m.server;
  code.title = "Where Silo sees this library";
  lib.append(strong, code);
  const input = document.createElement("input");
  input.type = "text";
  input.placeholder = "Not found yet: Browse… or connect the NAS share";
  input.value = m.location || "";
  input.dataset.server = m.server;
  input.dataset.library = m.library || "";
  const pick = document.createElement("button");
  pick.type = "button";
  pick.className = "btn";
  pick.textContent = "Browse…";
  pick.addEventListener("click", async () => {
    const dir = await browseFolder(input.value || undefined);
    if (dir) input.value = dir;
  });
  wrap.append(lib, input, pick);
  if (m.auto !== undefined) {
    const note = document.createElement("div");
    note.className = m.location ? "found" : "notfound";
    note.textContent = m.location ? "✓ Found on your NAS" : "Not found on a connected share";
    wrap.append(note);
  }
  return wrap;
}

function renderMappings(mappings) {
  $("s-mappings").replaceChildren(...mappings.map(mappingRow));
}

async function autoMatch() {
  const btn = $("s-match");
  btn.disabled = true;
  btn.textContent = "Matching…";
  try {
    const key = $("s-key").value.trim();
    if (key) {
      await api.saveSilo({ apiKey: key });
      state.silo = await api.state();
    }
    const rows = await api.autoMatch();
    renderMappings(rows.map((r) => ({ ...r, auto: true })));
    const missing = rows.filter((r) => !r.location).length;
    if (!rows.length) toast("Silo returned no library folders.", "info");
    else if (missing) toast(`${missing} librar${missing === 1 ? "y wasn't" : "ies weren't"} found. Connect the NAS share that holds ${missing === 1 ? "it" : "them"}, or use Browse….`, "info", 9000);
  } catch (err) {
    toast(cleanError(err), "error", 9000);
  } finally {
    btn.disabled = false;
    btn.textContent = "Match Automatically";
  }
}

async function openSilo(runMatch) {
  state.silo = await api.state();
  const s = state.silo;
  $("silo-server").textContent = s.server ? `Server: ${s.server.name} (${s.server.url})` : "Connect to a Silo server in Zephyr first.";
  $("s-key").value = "";
  $("s-key").placeholder = s.hasApiKey ? "Saved. Type a new key to replace it." : "sa_…";
  $("s-rescan").checked = s.rescan;
  renderMappings(s.mappings.map((m) => ({ ...m })));
  $("silo-dialog").showModal();
  if (runMatch === true || (s.hasApiKey && !s.mappings.length)) autoMatch();
}

async function saveSilo() {
  const mappings = [...$("s-mappings").querySelectorAll("input")]
    .filter((i) => i.value.trim())
    .map((i) => ({ server: i.dataset.server, location: i.value.trim(), library: i.dataset.library || null }));
  const key = $("s-key").value.trim();
  try {
    await api.saveSilo({ ...(key ? { apiKey: key } : {}), mappings, rescan: $("s-rescan").checked });
    state.silo = await api.state();
    await refreshPlaces();
    if ($("context").classList.contains("error")) setContext("");
    toast("Silo settings saved.", "ok");
  } catch (err) {
    toast(cleanError(err), "error", 9000);
  }
}

// ── "Open File Source" from a show or movie ──────────────────────────────

function setContext(text, isError, action) {
  $("context").hidden = !text;
  $("context").classList.toggle("error", !!isError);
  $("context-text").textContent = text || "";
  const btn = $("context-action");
  btn.hidden = !action;
  if (action) {
    btn.textContent = action.label;
    btn.onclick = action.run;
  }
}

async function reveal(r) {
  if (!r) return;
  if (r.error) {
    setContext(`${r.title ? `${r.title}: ` : ""}${r.error}`, true, { label: "Silo Settings", run: () => openSilo() });
    return;
  }
  if (!(await load(r.dir))) return;
  state.selected = new Set(r.select);
  if (r.select[0]) state.lastClicked = r.select[0];
  if (r.title) $("r-show").value = r.title;
  // Year and IDs from Silo; cleared when this title has none, so another
  // title's values never end up in these names.
  const meta = r.meta || {};
  $("r-year").value = meta.year || "";
  $("r-tvdb").value = meta.tvdb || "";
  $("r-tmdb").value = meta.tmdb || "";
  $("r-imdb").value = meta.imdb || "";
  render();
  setContext(`Files for ${r.title || "this title"}`);
  document.querySelector("tr.selected")?.scrollIntoView({ block: "center" });
}

api?.onProgress?.(showTransfer);
$("transfer-cancel").addEventListener("click", () => {
  $("transfer-cancel").disabled = true;
  $("transfer-text").textContent = "Stopping…";
  api.cancelMove();
});

// ── Select menu: by type, by name pattern, invert ─────────────────────────

/** "*-thumb.jpg, *.nfo" → a test. Without * or ?, plain text matches anywhere. */
function nameMatcher(text) {
  const parts = text.split(",").map((p) => p.trim()).filter(Boolean);
  if (!parts.length) return null;
  const res = parts.map((p) => {
    if (!/[*?]/.test(p)) return new RegExp(p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
    const body = p.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
    return new RegExp(`^${body}$`, "i");
  });
  return (name) => res.some((re) => re.test(name));
}

function selectWhere(test, add = true) {
  let n = 0;
  for (const e of visibleEntries()) {
    if (!test(e)) continue;
    if (add) state.selected.add(e.path);
    else state.selected.delete(e.path);
    n++;
  }
  render();
  return n;
}

function invertSelection() {
  for (const e of visibleEntries()) {
    if (state.selected.has(e.path)) state.selected.delete(e.path);
    else state.selected.add(e.path);
  }
  render();
}

function renderSelectTypes() {
  const box = $("sel-types");
  box.replaceChildren();
  const counts = new Map();
  for (const e of visibleEntries()) counts.set(fileType(e), (counts.get(fileType(e)) || 0) + 1);
  if (!counts.size) {
    box.textContent = "Nothing in this folder.";
    return;
  }
  for (const [type, count] of [...counts].sort((a, b) => naturalCompare(a[0], b[0]))) {
    const ofType = visibleEntries().filter((e) => fileType(e) === type);
    const allOn = ofType.every((e) => state.selected.has(e.path));
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = `chip${allOn ? " on" : ""}`;
    chip.textContent = `${type} (${count})`;
    chip.title = allOn ? `Deselect every ${type}` : `Select every ${type}`;
    chip.addEventListener("click", () => {
      selectWhere((e) => fileType(e) === type, !allOn);
      renderSelectTypes();
    });
    box.append(chip);
  }
}

function toggleSelectMenu(show = $("select-menu").hidden) {
  $("select-menu").hidden = !show;
  $("select-menu-btn").setAttribute("aria-expanded", String(show));
  if (show) renderSelectTypes();
}

function selectByPattern(add) {
  const test = nameMatcher($("sel-pattern").value);
  if (!test) return toast("Type a name or pattern first, like *.nfo", "error");
  const n = selectWhere((e) => test(e.name), add);
  toast(n ? `${add ? "Selected" : "Deselected"} ${n} item${n === 1 ? "" : "s"}.` : "Nothing in this folder matches.", n ? "ok" : "error");
  renderSelectTypes();
}

$("select-menu-btn").addEventListener("click", (e) => {
  e.stopPropagation();
  if (!state.dir) return toast("Open a folder first.", "error");
  toggleSelectMenu();
});
$("select-menu").addEventListener("click", (e) => e.stopPropagation());
document.addEventListener("click", () => !$("select-menu").hidden && toggleSelectMenu(false));
$("sel-all").addEventListener("click", () => { selectWhere(() => true); renderSelectTypes(); });
$("sel-none").addEventListener("click", () => { state.selected.clear(); render(); renderSelectTypes(); });
$("sel-invert").addEventListener("click", () => { invertSelection(); renderSelectTypes(); });
$("sel-pattern-add").addEventListener("click", () => selectByPattern(true));
$("sel-pattern-remove").addEventListener("click", () => selectByPattern(false));
$("sel-pattern").addEventListener("keydown", (e) => {
  if (e.key === "Enter") selectByPattern(!e.shiftKey);
});

// ── Name builder: click parts to add them in order ────────────────────────

const builderHistory = [];
let templateCaret = null; // where the next part goes; null = at the end

/** What each part would give for the first selected file, shown on its button. */
function partSample(part) {
  const first = selectedEntries()[0];
  if (!first) return "";
  const parentName = state.dir ? state.dir.split("/").filter(Boolean).pop() || "" : "";
  const r = { ...rules(), template: part, find: "", keepExt: true, caseMode: "keep", dotsToSpaces: false };
  const row = preview([{ name: first.name, isDir: first.isDir, parent: parentName }], r)[0];
  const ext = first.isDir ? "" : (first.name.match(/\.[^.]+$/) || [""])[0];
  return row.to.endsWith(ext) ? row.to.slice(0, row.to.length - ext.length) : row.to;
}

function renderParts() {
  for (const b of document.querySelectorAll(".part[data-part]")) {
    const sample = partSample(b.dataset.part);
    b.replaceChildren(document.createTextNode(b.dataset.label));
    b.classList.toggle("empty", !sample);
    b.title = sample ? `Adds “${sample}”` : `Adds ${b.dataset.part} (empty for the first selected file)`;
    if (sample) {
      const v = document.createElement("span");
      v.className = "val";
      v.textContent = sample;
      b.append(v);
    }
  }
}

function addPart(text, isSep) {
  const input = $("r-template");
  builderHistory.push(input.value);
  // The default "{name}" is a placeholder: the first part replaces it.
  let value = input.value === "{name}" && !isSep ? "" : input.value;
  const at = templateCaret === null || templateCaret > value.length ? value.length : templateCaret;
  let before = value.slice(0, at);
  const after = value.slice(at);
  // Parts get a space between them unless a separator is already there.
  if (!isSep && before && !/[\s.\-_(\[]$/.test(before)) before += " ";
  value = before + text + after;
  input.value = value;
  templateCaret = before.length + text.length;
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

for (const b of document.querySelectorAll(".part")) {
  b.addEventListener("mousedown", (e) => e.preventDefault()); // keep the caret in the name field
  b.addEventListener("click", () => (b.dataset.sep !== undefined ? addPart(b.dataset.sep, true) : addPart(b.dataset.part, false)));
}
$("r-template").addEventListener("keyup", (e) => (templateCaret = e.target.selectionStart));
$("r-template").addEventListener("click", (e) => (templateCaret = e.target.selectionStart));
$("b-undo").addEventListener("click", () => {
  if (!builderHistory.length) return;
  $("r-template").value = builderHistory.pop();
  templateCaret = null;
  $("r-template").dispatchEvent(new Event("input", { bubbles: true }));
});
$("b-clear").addEventListener("click", () => {
  builderHistory.push($("r-template").value);
  $("r-template").value = "";
  templateCaret = null;
  $("r-template").focus();
  $("r-template").dispatchEvent(new Event("input", { bubbles: true }));
});

// ── wiring ────────────────────────────────────────────────────────────────

function debounce(fn, ms) {
  let t;
  return (...a) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...a), ms);
  };
}

$("back").addEventListener("click", () => api.close());
$("up").addEventListener("click", () => state.parent && load(state.parent));
$("refresh").addEventListener("click", () => state.dir && load(state.dir, true));
$("hidden").addEventListener("change", (e) => {
  state.showHidden = e.target.checked;
  render();
});
$("filter").addEventListener(
  "input",
  debounce(render, 120),
);
$("select-all").addEventListener("change", (e) => {
  const list = visibleEntries();
  if (e.target.checked) list.forEach((x) => state.selected.add(x.path));
  else list.forEach((x) => state.selected.delete(x.path));
  render();
});
setupColumns();

for (const th of document.querySelectorAll("th.sortable")) {
  th.addEventListener("click", () => {
    const key = th.dataset.sort;
    state.sort = { key, desc: state.sort.key === key ? !state.sort.desc : false };
    render();
  });
}
$("new-folder").addEventListener("click", newFolderHere);
$("act-rename").addEventListener("click", openRename);
$("act-move").addEventListener("click", moveSelected);
$("act-trash").addEventListener("click", trashSelected);
$("act-delete").addEventListener("click", deleteSelected);
$("rename-close").addEventListener("click", () => ($("rename-panel").hidden = true));
for (const id of ["r-find", "r-replace", "r-template", "r-show", "r-year", "r-season", "r-tvdb", "r-tmdb", "r-imdb", "r-start", "r-step"]) {
  $(id).addEventListener("input", debounce(renderPreview, 80));
}
for (const id of ["r-regex", "r-case", "r-casemode", "r-dots", "r-keepext"]) $(id).addEventListener("change", renderPreview);
for (const chip of document.querySelectorAll(".presets .chip")) {
  chip.addEventListener("click", () => {
    $("r-template").value = chip.dataset.template;
    renderPreview();
  });
}
$("r-apply").addEventListener("click", applyRename);
$("context-close").addEventListener("click", () => setContext(""));
$("nas-add").addEventListener("click", openNas);
$("nas-form").addEventListener("submit", connectNas);
$("silo").addEventListener("click", () => openSilo());
$("s-match").addEventListener("click", autoMatch);
$("silo-form").addEventListener("submit", (e) => {
  if (e.submitter?.value === "save") saveSilo();
});
api?.onReveal((r) => reveal(r));

document.addEventListener("keydown", (e) => {
  const dialogOpen = [...document.querySelectorAll("dialog")].some((d) => d.open);
  if (dialogOpen) return;
  if (e.key === "Escape") {
    e.preventDefault();
    if (!$("select-menu").hidden) toggleSelectMenu(false);
    else if (!$("rename-panel").hidden) $("rename-panel").hidden = true;
    else api.close();
    return;
  }
  const typing = /^(INPUT|SELECT|TEXTAREA)$/.test(document.activeElement?.tagName);
  if (typing) return;
  if (e.key === "Delete" && state.selected.size) {
    e.preventDefault();
    if (e.shiftKey || state.dir.startsWith("smb://")) deleteSelected();
    else trashSelected();
  } else if (e.key === "F2" && state.selected.size) {
    e.preventDefault();
    openRename();
  } else if (e.key === "F6" && state.selected.size) {
    e.preventDefault();
    moveSelected();
  } else if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === "n" && state.dir) {
    e.preventDefault();
    newFolderHere();
  } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "a" && state.dir) {
    e.preventDefault();
    visibleEntries().forEach((x) => state.selected.add(x.path));
    render();
  } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "i" && state.dir) {
    e.preventDefault();
    invertSelection();
  } else if (e.key === "Backspace" && state.parent) {
    e.preventDefault();
    load(state.parent);
  } else if (e.key === "F5" && state.dir) {
    e.preventDefault();
    load(state.dir, true);
  }
});

(async () => {
  if (!api) {
    toast("Zephyr's file bridge is unavailable. Restart the app.", "error", 20000);
    return;
  }
  state.silo = await api.state();
  restoreColumns(state.silo.columns);
  await refreshPlaces();
  const pending = await api.pendingReveal();
  if (pending && !pending.error) await reveal(pending);
  else {
    if (state.silo.lastDir) await load(state.silo.lastDir);
    if (pending) await reveal(pending);
  }
  render();
})();
