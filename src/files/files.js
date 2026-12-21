"use strict";

const api = window.siloDesktop?.files;
const { preview, naturalCompare } = window.ZephyrRename;
const $ = (id) => document.getElementById(id);

const state = {
  dir: null,
  parent: null,
  entries: [],
  selected: new Set(),
  sort: { key: "name", desc: false },
  showHidden: false,
  filter: "",
  silo: { hasApiKey: false, rescan: true, mappings: [], server: null },
  lastClicked: null,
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
function formatDate(ms) {
  return ms ? dateFmt.format(new Date(ms)) : "";
}

function fileIcon(e) {
  if (e.isDir) return "📁";
  const ext = e.name.split(".").pop().toLowerCase();
  if (["mkv", "mp4", "avi", "m4v", "mov", "webm", "ts", "wmv"].includes(ext)) return "🎬";
  if (["mp3", "flac", "m4a", "m4b", "ogg", "opus", "aac", "wav"].includes(ext)) return "🎵";
  if (["srt", "ass", "ssa", "vtt", "sub", "idx"].includes(ext)) return "💬";
  if (["jpg", "jpeg", "png", "webp", "gif"].includes(ext)) return "🖼️";
  if (["epub", "pdf", "cbz", "cbr", "mobi", "azw3"].includes(ext)) return "📖";
  if (["nfo", "txt", "xml", "json"].includes(ext)) return "📄";
  return "📄";
}

function visibleEntries() {
  const f = state.filter.toLowerCase();
  const list = state.entries.filter((e) => (state.showHidden || !e.hidden) && (!f || e.name.toLowerCase().includes(f)));
  const { key, desc } = state.sort;
  list.sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    let c;
    if (key === "name") c = naturalCompare(a.name, b.name);
    else c = (a[key] ?? -1) - (b[key] ?? -1) || naturalCompare(a.name, b.name);
    return desc ? -c : c;
  });
  return list;
}

/** Selected entries in the order shown, which is the order renaming numbers them. */
function selectedEntries() {
  return visibleEntries().filter((e) => state.selected.has(e.path));
}

// ── rendering ─────────────────────────────────────────────────────────────

function renderCrumbs() {
  const nav = $("crumbs");
  nav.replaceChildren();
  if (!state.dir) return;
  const parts = state.dir.split("/").filter(Boolean);
  const mk = (label, target) => {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = label;
    b.title = target;
    b.addEventListener("click", () => load(target));
    return b;
  };
  nav.append(mk("/", "/"));
  parts.forEach((p, i) => {
    if (i > 0) {
      const s = document.createElement("span");
      s.className = "sep";
      s.textContent = "/";
      nav.append(s);
    }
    nav.append(mk(p, "/" + parts.slice(0, i + 1).join("/")));
  });
  nav.scrollLeft = nav.scrollWidth;
}

function render() {
  renderCrumbs();
  $("empty").hidden = !!state.dir;
  $("table").hidden = !state.dir;
  $("up").disabled = !state.parent;
  $("refresh").disabled = !state.dir;

  for (const th of document.querySelectorAll("th.sortable")) {
    th.classList.toggle("sorted", th.dataset.sort === state.sort.key);
    th.classList.toggle("desc", th.dataset.sort === state.sort.key && state.sort.desc);
  }

  const tbody = $("rows");
  tbody.replaceChildren();
  const list = visibleEntries();
  for (const e of list) {
    const tr = document.createElement("tr");
    tr.className = `${e.isDir ? "dir" : "file"}${e.hidden ? " hidden-file" : ""}${state.selected.has(e.path) ? " selected" : ""}`;
    tr.dataset.path = e.path;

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
    if (e.isDir) a.addEventListener("click", (ev) => {
      ev.stopPropagation();
      load(e.path);
    });
    tdName.append(ico, a);

    const tdSize = document.createElement("td");
    tdSize.className = "num";
    tdSize.textContent = e.isDir ? "" : formatSize(e.size);
    const tdDate = document.createElement("td");
    tdDate.className = "date";
    tdDate.textContent = formatDate(e.mtime);

    tr.append(tdCheck, tdName, tdSize, tdDate);
    tr.addEventListener("click", (ev) => toggleSelect(e, ev.shiftKey, ev.ctrlKey || ev.metaKey));
    tr.addEventListener("dblclick", () => e.isDir && load(e.path));
    tbody.append(tr);
  }

  const all = $("select-all");
  const selVisible = list.filter((e) => state.selected.has(e.path)).length;
  all.checked = list.length > 0 && selVisible === list.length;
  all.indeterminate = selVisible > 0 && selVisible < list.length;

  const n = state.selected.size;
  $("actionbar").hidden = n === 0;
  $("selection-count").textContent = `${n} selected`;
  if (!$("rename-panel").hidden) renderPreview();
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

// ── loading ───────────────────────────────────────────────────────────────

async function load(dir, keepSelection = false) {
  try {
    const res = await api.list(dir);
    const changedDir = res.dir !== state.dir;
    state.dir = res.dir;
    state.parent = res.parent;
    state.entries = res.entries;
    if (changedDir || !keepSelection) state.selected.clear();
    else {
      const present = new Set(res.entries.map((e) => e.path));
      for (const p of [...state.selected]) if (!present.has(p)) state.selected.delete(p);
    }
    if (changedDir) $("filter").value = state.filter = "";
    render();
  } catch (err) {
    toast(`Couldn't open ${dir}: ${cleanError(err)}`, "error");
  }
}

// ── Silo rescan ───────────────────────────────────────────────────────────

async function rescanAfterChange(dir) {
  if (!state.silo.rescan || !state.silo.hasApiKey) return;
  try {
    const { results, unmapped } = await api.scan([dir]);
    if (unmapped.length) {
      toast("Silo wasn't asked to rescan: this folder isn't matched to a Silo library yet. Set it up in Silo Settings.", "info", 9000);
      return;
    }
    const failed = results.filter((r) => !r.ok);
    if (failed.length) toast(`Silo rescan failed: ${failed[0].error}`, "error", 9000);
    else if (results.length) toast(`Silo is rescanning ${results[0].path}`, "ok");
  } catch (err) {
    toast(`Silo rescan failed: ${cleanError(err)}`, "error", 9000);
  }
}

// ── actions ───────────────────────────────────────────────────────────────

async function trashSelected() {
  const paths = [...state.selected];
  if (!paths.length) return;
  const res = await api.trash(paths);
  if (res.done.length) toast(`Moved ${res.done.length} item${res.done.length === 1 ? "" : "s"} to the Trash.`, "ok");
  if (res.failed.length) {
    toast(
      `${res.failed.length} item${res.failed.length === 1 ? "" : "s"} couldn't go to the Trash (${res.failed[0].error}).\nSome NAS shares have no Trash: use “Delete Permanently” for those.`,
      "error",
      10000,
    );
  }
  await load(state.dir, true);
  if (res.done.length) rescanAfterChange(state.dir);
}

async function deleteSelected() {
  const paths = [...state.selected];
  if (!paths.length) return;
  const res = await api.delete(paths);
  if (res.cancelled) return;
  if (res.done.length) toast(`Deleted ${res.done.length} item${res.done.length === 1 ? "" : "s"}.`, "ok");
  if (res.failed.length) toast(`Couldn't delete ${res.failed.length}: ${res.failed[0].error}`, "error", 10000);
  await load(state.dir, true);
  if (res.done.length) rescanAfterChange(state.dir);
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
    start: Number($("r-start").value || 1),
    step: Number($("r-step").value || 1),
    caseMode: $("r-casemode").value,
    dotsToSpaces: $("r-dots").checked,
    keepExt: $("r-keepext").checked,
  };
}

function currentPreview() {
  const parentName = state.dir ? state.dir.split("/").filter(Boolean).pop() || "" : "";
  const files = selectedEntries().map((e) => ({ name: e.name, isDir: e.isDir, parent: parentName }));
  const rows = preview(files, rules());
  // A new name that matches a file that isn't being renamed would overwrite it.
  const renaming = new Set(files.map((f) => f.name));
  const others = new Set(state.entries.filter((e) => !renaming.has(e.name)).map((e) => e.name));
  for (const r of rows) if (r.changed && !r.error && others.has(r.to)) r.error = "A file with this name already exists";
  return rows;
}

function renderPreview() {
  const rows = currentPreview();
  const list = $("r-preview");
  list.replaceChildren();
  for (const r of rows) {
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
  const changes = rows.filter((r) => r.changed).length;
  const errors = rows.filter((r) => r.error).length;
  $("r-summary").textContent = `${changes} of ${rows.length} will change${errors ? `, ${errors} with problems` : ""}`;
  $("r-apply").disabled = changes === 0 || errors > 0;
  $("r-apply").textContent = changes ? `Rename ${changes} item${changes === 1 ? "" : "s"}` : "Rename";
}

function openRename() {
  if (!state.selected.size) return;
  $("rename-panel").hidden = false;
  renderPreview();
  $("r-find").focus();
}

async function applyRename() {
  const rows = currentPreview().filter((r) => r.changed);
  if (!rows.length || rows.some((r) => r.error)) return;
  $("r-apply").disabled = true;
  try {
    const results = await api.rename(
      state.dir,
      rows.map((r) => ({ from: r.from, to: r.to })),
    );
    const ok = results.filter((r) => r.ok);
    const bad = results.filter((r) => !r.ok);
    if (ok.length) toast(`Renamed ${ok.length} item${ok.length === 1 ? "" : "s"}.`, "ok");
    if (bad.length) toast(`${bad.length} couldn't be renamed: ${bad[0].error}`, "error", 10000);
    // Keep the renamed files selected so another pass is easy.
    state.selected = new Set(ok.map((r) => `${state.dir.replace(/\/$/, "")}/${r.to}`));
    await load(state.dir, true);
    if (ok.length) rescanAfterChange(state.dir);
  } catch (err) {
    toast(cleanError(err), "error", 10000);
  } finally {
    renderPreview();
  }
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
  lib.append(strong, code);
  const input = document.createElement("input");
  input.type = "text";
  input.placeholder = "Same folder on this computer, e.g. /mnt/nas/Movies";
  input.value = m.local || "";
  input.dataset.server = m.server;
  input.dataset.library = m.library || "";
  const pick = document.createElement("button");
  pick.type = "button";
  pick.className = "btn";
  pick.textContent = "Choose…";
  pick.addEventListener("click", async () => {
    const dir = await api.pickFolder(input.value || state.dir || undefined);
    if (dir) input.value = dir;
  });
  wrap.append(lib, input, pick);
  return wrap;
}

function renderMappings(mappings) {
  const box = $("s-mappings");
  box.replaceChildren(...mappings.map(mappingRow));
}

async function openSilo() {
  const s = await api.state();
  state.silo = s;
  $("silo-server").textContent = s.server ? `Server: ${s.server.name} (${s.server.url})` : "Connect to a Silo server in the main window first.";
  $("s-key").value = "";
  $("s-key").placeholder = s.hasApiKey ? "Saved. Type a new key to replace it, or leave blank." : "sa_…";
  $("s-rescan").checked = s.rescan;
  renderMappings(s.mappings.map((m) => ({ ...m })));
  $("silo-dialog").showModal();
}

async function loadLibraries() {
  const btn = $("s-load");
  btn.disabled = true;
  btn.textContent = "Loading…";
  try {
    const key = $("s-key").value.trim();
    if (key) await api.saveSilo({ apiKey: key });
    const libs = await api.libraries();
    const existing = new Map(
      [...$("s-mappings").querySelectorAll("input")].map((i) => [i.dataset.server, i.value]),
    );
    const rows = [];
    for (const lib of libs) {
      for (const p of lib.paths) rows.push({ server: p, library: `${lib.name} (${lib.type})`, local: existing.get(p) || "" });
    }
    renderMappings(rows);
    if (!rows.length) toast("Silo returned no library folders.", "info");
  } catch (err) {
    toast(cleanError(err), "error", 9000);
  } finally {
    btn.disabled = false;
    btn.textContent = "Load Libraries from Silo";
  }
}

async function saveSilo() {
  const mappings = [...$("s-mappings").querySelectorAll("input")]
    .filter((i) => i.value.trim())
    .map((i) => ({ server: i.dataset.server, local: i.value.trim(), library: i.dataset.library || null }));
  const key = $("s-key").value.trim();
  await api.saveSilo({ ...(key ? { apiKey: key } : {}), mappings, rescan: $("s-rescan").checked });
  state.silo = await api.state();
  toast("Silo settings saved.", "ok");
}

// ── "Open File Source" from a show or movie page ───────────────────────────

function setContext(text, isError) {
  $("context").hidden = !text;
  $("context").classList.toggle("error", !!isError);
  $("context-text").textContent = text || "";
}

async function reveal(r) {
  if (!r) return;
  if (r.error) {
    setContext(`${r.title ? `${r.title}: ` : ""}${r.error}`, true);
    return;
  }
  await load(r.dir);
  state.selected = new Set(r.select);
  if (r.select[0]) state.lastClicked = r.select[0];
  render();
  if (r.title) $("r-show").value = r.title;
  const n = r.select.length;
  setContext(`Files for ${r.title || "this item"}${n ? ` · ${n} selected` : ""}`);
  document.querySelector("tr.selected")?.scrollIntoView({ block: "center" });
}

// ── wiring ────────────────────────────────────────────────────────────────

function debounce(fn, ms) {
  let t;
  return (...a) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...a), ms);
  };
}

$("choose").addEventListener("click", async () => {
  const dir = await api.pickFolder(state.dir || undefined);
  if (dir) load(dir);
});
$("up").addEventListener("click", () => state.parent && load(state.parent));
$("refresh").addEventListener("click", () => state.dir && load(state.dir, true));
$("hidden").addEventListener("change", (e) => {
  state.showHidden = e.target.checked;
  render();
});
$("filter").addEventListener("input", debounce((e) => {
  state.filter = e.target.value;
  render();
}, 120));
$("select-all").addEventListener("change", (e) => {
  const list = visibleEntries();
  if (e.target.checked) list.forEach((x) => state.selected.add(x.path));
  else list.forEach((x) => state.selected.delete(x.path));
  render();
});
for (const th of document.querySelectorAll("th.sortable")) {
  th.addEventListener("click", () => {
    const key = th.dataset.sort;
    state.sort = { key, desc: state.sort.key === key ? !state.sort.desc : false };
    render();
  });
}
$("act-rename").addEventListener("click", openRename);
$("act-trash").addEventListener("click", trashSelected);
$("act-delete").addEventListener("click", deleteSelected);
$("rename-close").addEventListener("click", () => ($("rename-panel").hidden = true));
for (const id of ["r-find", "r-replace", "r-template", "r-show", "r-season", "r-start", "r-step"]) {
  $(id).addEventListener("input", debounce(renderPreview, 80));
}
for (const id of ["r-regex", "r-case", "r-casemode", "r-dots", "r-keepext"]) $(id).addEventListener("change", renderPreview);
for (const chip of document.querySelectorAll(".chip")) {
  chip.addEventListener("click", () => {
    $("r-template").value = chip.dataset.template;
    renderPreview();
  });
}
$("r-apply").addEventListener("click", applyRename);
$("context-close").addEventListener("click", () => setContext(""));
api?.onReveal((r) => reveal(r));
$("silo").addEventListener("click", openSilo);
$("s-load").addEventListener("click", loadLibraries);
$("silo-form").addEventListener("submit", (e) => {
  if (e.submitter?.value === "save") saveSilo();
});

document.addEventListener("keydown", (e) => {
  const typing = /^(INPUT|SELECT|TEXTAREA)$/.test(document.activeElement?.tagName) || $("silo-dialog").open;
  if (typing) return;
  if (e.key === "Delete" && state.selected.size) {
    e.preventDefault();
    if (e.shiftKey) deleteSelected();
    else trashSelected();
  } else if (e.key === "F2" && state.selected.size) {
    e.preventDefault();
    openRename();
  } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "a" && state.dir) {
    e.preventDefault();
    visibleEntries().forEach((x) => state.selected.add(x.path));
    render();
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
  const pending = await api.pendingReveal();
  if (pending && !pending.error) await reveal(pending);
  else {
    if (state.silo.lastDir) await load(state.silo.lastDir);
    if (pending) await reveal(pending);
  }
  render();
})();
