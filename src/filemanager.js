// Main-process side of Zephyr's file manager. It is shown inside the main
// Zephyr window (not as a separate window, and without the desktop's file
// dialogs) and works on folders this computer can open or, through Zephyr's
// own SMB client, directly on a NAS share. After a rename or delete it asks
// Silo to rescan the folder that changed.
//
// Only Zephyr's own local pages may call these handlers. Pages served by the
// Silo server can only ask to open a title's files ("Open File Source").
"use strict";

const { WebContentsView, ipcMain, net, powerSaveBlocker, safeStorage } = require("electron");
const fsp = require("node:fs/promises");
const path = require("node:path");
const posix = path.posix;
const crypto = require("node:crypto");
const storage = require("./storage");

const NAME_INVALID = /[\/\0]/;

function fromLocalPage(event) {
  return (event.senderFrame?.url || "").startsWith("file://");
}

function guard(handler) {
  return async (event, ...args) => {
    if (!fromLocalPage(event)) throw new Error("Not allowed.");
    return handler(event, ...args);
  };
}

function location(loc) {
  return storage.format(storage.parse(loc));
}

function under(loc, base) {
  const b = base.replace(/\/+$/, "");
  return loc === b || loc.startsWith(b + "/");
}

/** Maps a location on this computer or NAS share to the path the Silo server sees. */
function toServerPath(loc, mappings) {
  let best = null;
  for (const m of mappings || []) {
    if (m?.location && m.server && under(loc, m.location) && (!best || m.location.length > best.location.length)) best = m;
  }
  if (!best) return null;
  const rest = loc.slice(best.location.replace(/\/+$/, "").length).replace(/^\/+/, "");
  const server = best.server.replace(/\/+$/, "") || "/";
  return rest ? posix.join(server, rest) : server;
}

/** Maps a path the Silo server sees to the same place on this computer or NAS share. */
function toLocation(serverPath, mappings) {
  let best = null;
  for (const m of mappings || []) {
    if (m?.location && m.server && under(serverPath, m.server) && (!best || m.server.length > best.server.length)) best = m;
  }
  if (!best) return null;
  const rest = serverPath.slice(best.server.replace(/\/+$/, "").length).replace(/^\/+/, "");
  return rest ? storage.join(best.location, ...rest.split("/")) : best.location;
}

/** The deepest folder that holds every location. */
function commonDir(locs) {
  if (!locs.length) return null;
  let parts = storage.dirname(locs[0]).split("/");
  for (const l of locs.slice(1)) {
    const other = storage.dirname(l).split("/");
    let i = 0;
    while (i < parts.length && i < other.length && parts[i] === other[i]) i++;
    parts = parts.slice(0, i);
  }
  return parts.join("/") || "/";
}

/** Network shares and removable drives mounted on this computer. */
async function detectMounts() {
  const found = new Map();
  const add = (p, label) => {
    if (p && !found.has(p)) found.set(p, label || p);
  };
  try {
    const text = await fsp.readFile("/proc/mounts", "utf8");
    for (const line of text.split("\n")) {
      const [src, rawTarget, type] = line.split(" ");
      if (!rawTarget) continue;
      const target = rawTarget.replace(/\\040/g, " ");
      const network = /^(cifs|smb3|nfs4?|fuse\.(kio-fuse|gvfsd-fuse|sshfs|rclone))$/.test(type);
      const userPlace = /^\/(mnt|media|run\/media)\//.test(target);
      if (network || userPlace) add(target, network && src ? `${target}  (${src})` : target);
    }
  } catch {
    // no /proc/mounts: fall back to the folders below
  }
  for (const base of ["/mnt", "/media"]) {
    try {
      for (const d of await fsp.readdir(base, { withFileTypes: true })) if (d.isDirectory()) add(posix.join(base, d.name));
    } catch {
      // not there or not allowed
    }
  }
  const gvfs = process.env.XDG_RUNTIME_DIR && posix.join(process.env.XDG_RUNTIME_DIR, "gvfs");
  if (gvfs) {
    try {
      for (const d of await fsp.readdir(gvfs)) add(posix.join(gvfs, d), d.replace(/^smb-share:/, "smb: "));
    } catch {
      // no GNOME network mounts
    }
  }
  return [...found].map(([loc, label]) => ({ location: loc, label }));
}

function register({ store, getServer, getWindow, background, preload, onPage }) {
  /** @type {import("electron").WebContentsView | null} */
  let view = null;
  let visible = false;
  let pendingReveal = null;

  // ── settings ──────────────────────────────────────────────────────────────

  function settings() {
    const s = store.get("files");
    // Earlier test builds stored { local } instead of { location }.
    s.mappings = (s.mappings || []).map((m) => ({ ...m, location: m.location || m.local })).filter((m) => m.location);
    s.nas = s.nas || [];
    return s;
  }

  function saveSettings(patch) {
    store.set("files", { ...settings(), ...patch });
  }

  function seal(secret) {
    if (safeStorage.isEncryptionAvailable()) return { value: safeStorage.encryptString(secret).toString("base64"), encrypted: true };
    return { value: secret, encrypted: false };
  }

  function unseal(value, encrypted) {
    if (!value) return null;
    if (!encrypted) return value;
    try {
      return safeStorage.decryptString(Buffer.from(value, "base64"));
    } catch {
      return null;
    }
  }

  function apiKey() {
    const s = settings();
    return unseal(s.apiKey, s.apiKeyEncrypted);
  }

  const files = storage.createStorage({
    getCredentials(host, share) {
      const nas = settings().nas;
      const n =
        nas.find((x) => x.host === host && x.share.toLowerCase() === share.toLowerCase()) || nas.find((x) => x.host === host);
      if (!n) return null;
      return { username: n.username, password: unseal(n.password, n.encrypted) || "", domain: n.domain };
    },
  });

  // ── Silo API ──────────────────────────────────────────────────────────────

  async function siloFetch(pathname, init = {}) {
    const server = getServer();
    if (!server) throw new Error("Connect to a Silo server first.");
    const key = apiKey();
    if (!key) throw new Error("Add a Silo admin API key in the file manager's Silo Settings.");
    const res = await net.fetch(`${server.url}${pathname}`, {
      ...init,
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${key}`,
        ...(init.body ? { "Content-Type": "application/json" } : {}),
      },
    });
    const text = await res.text();
    let body = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    if (!res.ok) {
      if (res.status === 401) throw new Error("Silo refused the API key. Check it in Silo Settings.");
      if (res.status === 403) throw new Error("This API key isn't an admin key, so Silo won't share file locations or start scans.");
      throw new Error(`Silo answered: ${body?.detail || body?.title || `HTTP ${res.status}`}`);
    }
    return body;
  }

  async function libraries() {
    const body = await siloFetch("/api/v2/libraries");
    return (body?.items || []).map((l) => ({ id: l.id, name: l.name, type: l.type, paths: l.paths || [] }));
  }

  // ── the view inside the main window ───────────────────────────────────────

  function layout() {
    const win = getWindow();
    if (!view || !win || win.isDestroyed()) return;
    const [width, height] = win.getContentSize();
    view.setBounds({ x: 0, y: 0, width, height });
  }

  function ensureView() {
    if (view) return view;
    view = new WebContentsView({
      webPreferences: { preload, contextIsolation: true, sandbox: true, nodeIntegration: false, spellcheck: false },
    });
    view.setBackgroundColor(background);
    onPage(view.webContents);
    view.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    view.webContents.on("will-navigate", (e) => e.preventDefault());
    // Start over in the folder that was open if the page ever stops.
    view.webContents.on("render-process-gone", (_e, { reason }) => {
      if (reason !== "clean-exit") view.webContents.reload();
    });
    view.webContents.loadFile(path.join(__dirname, "files", "index.html"));
    return view;
  }

  function open() {
    const win = getWindow();
    if (!win) return;
    ensureView();
    if (!visible) {
      win.contentView.addChildView(view);
      win.on("resize", layout);
      visible = true;
    }
    layout();
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    view.webContents.focus();
  }

  function close() {
    const win = getWindow();
    if (view && win && visible) {
      win.contentView.removeChildView(view);
      win.off("resize", layout);
    }
    visible = false;
    win?.webContents.focus();
  }

  // ── handlers ──────────────────────────────────────────────────────────────

  ipcMain.handle("files:close", guard(() => close()));

  ipcMain.handle(
    "files:state",
    guard(() => {
      const s = settings();
      const server = getServer();
      return {
        lastDir: s.lastDir,
        rescan: s.rescan,
        columns: s.columns,
        hasApiKey: !!apiKey(),
        mappings: s.mappings,
        nas: s.nas.map(({ id, host, share, username, domain }) => ({ id, host, share, username, domain })),
        server: server ? { name: server.name, url: server.url } : null,
      };
    }),
  );

  ipcMain.handle(
    "files:places",
    guard(async () => {
      const s = settings();
      return {
        libraries: s.mappings.map((m) => ({ label: m.library || posix.basename(m.server), location: m.location, server: m.server })),
        nas: s.nas.map((n) => ({ id: n.id, label: `${n.share} on ${n.host}`, location: `smb://${n.host}/${n.share}` })),
        mounts: await detectMounts(),
      };
    }),
  );

  ipcMain.handle(
    "files:list",
    guard(async (_event, loc) => {
      loc = location(loc);
      const entries = (await files.list(loc)).map((e) => ({ ...e, hidden: e.name.startsWith(".") }));
      saveSettings({ lastDir: loc });
      return { dir: loc, parent: storage.parent(loc), entries };
    }),
  );

  async function each(locs, fn) {
    const done = [];
    const failed = [];
    for (const loc of locs.map(location)) {
      try {
        await fn(loc);
        done.push(loc);
      } catch (err) {
        failed.push({ path: loc, error: err.message });
      }
    }
    return { done, failed };
  }

  // Column widths in px, or null for the defaults.
  ipcMain.handle(
    "files:saveColumns",
    guard((_e, columns) => {
      const width = (key) => Math.round(Number(columns[key])) || null;
      saveSettings({
        columns: columns && { name: width("name"), type: width("type"), size: width("size"), mtime: width("mtime") },
      });
    }),
  );

  ipcMain.handle("files:trash", guard((_e, locs) => each(locs, (l) => files.trashOne(l))));
  // The page asks for confirmation in its own dialog before calling this.
  ipcMain.handle("files:delete", guard((_e, locs) => each(locs, (l) => files.removeOne(l))));

  ipcMain.handle(
    "files:mkdir",
    guard(async (_event, dir, name) => {
      name = String(name ?? "").trim();
      if (!name || name === "." || name === "..") throw new Error("Enter a folder name.");
      if (NAME_INVALID.test(name) || /[\\:*?"<>|]/.test(name)) throw new Error('Folder names can\'t contain / \\ : * ? " < > |');
      if (name.endsWith(".")) throw new Error("Folder names can't end with a dot on a NAS.");
      if (Buffer.byteLength(name) > 255) throw new Error("That name is too long.");
      const loc = storage.join(location(dir), name);
      await files.makeDir(loc);
      return loc;
    }),
  );

  /** @type {AbortController | null} The move to another share or disk that is running. */
  let transfer = null;

  function report(progress) {
    if (view && !view.webContents.isDestroyed()) view.webContents.send("files:progress", progress);
  }

  // Never overwrites: an item whose name is taken at the destination stays put.
  // `done` and `failed` list the items, `cancelled` is true when it was stopped.
  ipcMain.handle(
    "files:move",
    guard(async (_event, locs, toDir) => {
      toDir = location(toDir);
      if (!(await files.isDir(toDir))) throw new Error("The destination folder isn't there any more.");
      const near = [];
      const far = [];
      for (const loc of locs.map(location)) ((await files.samePlace(loc, toDir)) ? near : far).push(loc);
      if (far.length && transfer) throw new Error("Another move is still running. Wait until it's done, or cancel it.");
      const result = await each(near, (l) => files.moveOne(l, toDir));
      if (far.length) await moveFar(far, toDir, result);
      return result;
    }),
  );

  async function moveFar(locs, toDir, result) {
    transfer = new AbortController();
    const { signal } = transfer;
    const progress = { count: locs.length, to: toDir, name: "", item: 0, done: 0, total: 0 };
    const timer = setInterval(() => report(progress), 500);
    const asleep = powerSaveBlocker.start("prevent-app-suspension");
    try {
      report(progress);
      const entries = new Map();
      for (const dir of new Set(locs.map(storage.dirname))) for (const e of await files.list(dir)) entries.set(e.path, e);
      const items = [];
      for (const from of locs) {
        const entry = entries.get(from);
        if (entry) items.push({ from, entry });
        else result.failed.push({ path: from, error: "It isn't there any more." });
      }
      const plan = await files.transfer.plan(items, signal);
      result.failed.push(...plan.failed);
      progress.total = plan.bytes;
      for (const item of plan.ready) {
        if (signal.aborted) break;
        progress.item++;
        progress.name = storage.basename(item.from);
        const before = progress.done;
        try {
          const { note } = await files.transfer.move(item, toDir, (n) => (progress.done += n), signal);
          result.done.push(item.from);
          if (note) result.failed.push({ path: item.from, error: note });
        } catch (err) {
          // What is skipped no longer counts.
          progress.total -= item.tree.bytes;
          progress.done = before;
          if (!err.cancelled || err.message !== "Cancelled.") result.failed.push({ path: item.from, error: err.message });
        }
      }
    } catch (err) {
      if (!err.cancelled) throw err;
    } finally {
      result.cancelled = signal.aborted;
      clearInterval(timer);
      powerSaveBlocker.stop(asleep);
      transfer = null;
      report(null);
    }
  }

  ipcMain.handle("files:cancelMove", guard(() => transfer?.abort()));

  // Never overwrites anything. Names that another file in the batch still has,
  // as in the swap "b → a, a → b", are freed first through temporary names.
  ipcMain.handle(
    "files:rename",
    guard(async (_event, dir, pairs) => {
      dir = location(dir);
      const at = (name) => storage.join(dir, name);
      // NAS shares ignore case: "Film.mkv" and "film.mkv" are the same file there.
      const same = storage.isSmb(dir) ? (n) => n.toLowerCase() : (n) => n;
      pairs = pairs.filter((p) => p && p.from !== p.to);
      const froms = new Set(pairs.map((p) => same(String(p.from))));
      const tos = new Map();
      for (const pair of pairs) {
        for (const n of [pair.from, pair.to]) {
          if (typeof n !== "string" || !n || n === "." || n === ".." || NAME_INVALID.test(n)) throw new Error(`Invalid name: ${n}`);
        }
        if (tos.has(same(pair.to))) throw new Error(`Two files would be named "${pair.to}".`);
        tos.set(same(pair.to), pair);
      }
      const taken = new Set((await files.list(dir)).map((e) => same(e.name)));
      for (const { to } of pairs) {
        if (!froms.has(same(to)) && taken.has(same(to))) throw new Error(`"${to}" already exists in this folder.`);
      }

      const tag = crypto.randomBytes(4).toString("hex");
      const direct = [];
      const staged = [];
      const results = [];
      for (const [i, pair] of pairs.entries()) {
        const claimedBy = tos.get(same(pair.from));
        if (!claimedBy || claimedBy === pair) {
          direct.push({ ...pair, now: pair.from });
          continue;
        }
        const temp = `.zephyr-rename-${tag}-${i}`;
        try {
          await files.renameOne(at(pair.from), at(temp));
          staged.push({ ...pair, now: temp });
        } catch (err) {
          results.push({ ...pair, ok: false, error: err.message });
        }
      }
      for (const { from, to, now } of [...staged, ...direct]) {
        try {
          await files.renameOne(at(now), at(to));
          results.push({ from, to, ok: true });
        } catch (err) {
          let error = err.message;
          if (now !== from) {
            await files.renameOne(at(now), at(from)).catch(() => {
              error += ` It is now called "${now}" (a hidden file).`;
            });
          }
          results.push({ from, to, ok: false, error });
        }
      }
      return results;
    }),
  );

  // ── NAS sign-ins ──────────────────────────────────────────────────────────

  ipcMain.handle(
    "files:nasAdd",
    guard(async (_event, cfg) => {
      const host = String(cfg?.host || "").trim().replace(/^smb:\/\//i, "").replace(/\/.*$/, "").toLowerCase();
      const share = String(cfg?.share || "").trim().replace(/^\/+|\/+$/g, "");
      const username = String(cfg?.username || "").trim();
      const password = String(cfg?.password || "");
      const domain = String(cfg?.domain || "").trim() || "WORKGROUP";
      if (!host || !share || !username) throw new Error("Enter the NAS address, share name and user name.");
      if (!/^[\w.\-:\[\]]+$/.test(host)) throw new Error("That NAS address doesn't look right.");
      await storage.testSmb({ host, share, username, password, domain });
      const sealed = seal(password);
      const nas = settings().nas.filter((n) => !(n.host === host && n.share.toLowerCase() === share.toLowerCase()));
      nas.push({ id: crypto.randomUUID(), host, share, username, domain, password: sealed.value, encrypted: sealed.encrypted });
      saveSettings({ nas });
      files.drop(host);
      return { location: `smb://${host}/${share}` };
    }),
  );

  ipcMain.handle(
    "files:nasRemove",
    guard((_event, id) => {
      const nas = settings().nas;
      const gone = nas.find((n) => n.id === id);
      saveSettings({ nas: nas.filter((n) => n.id !== id) });
      if (gone) files.drop(gone.host);
      return true;
    }),
  );

  // ── Silo settings, libraries and rescans ──────────────────────────────────

  ipcMain.handle(
    "files:saveSilo",
    guard((_event, { apiKey: key, mappings, rescan }) => {
      const patch = {};
      if (typeof key === "string") {
        const trimmed = key.trim();
        const sealed = trimmed ? seal(trimmed) : { value: null, encrypted: false };
        patch.apiKey = sealed.value;
        patch.apiKeyEncrypted = sealed.encrypted;
      }
      if (Array.isArray(mappings)) {
        patch.mappings = mappings
          .filter((m) => m && typeof m.server === "string" && typeof m.location === "string" && m.server && m.location)
          .map((m) => ({ server: m.server.trim(), location: location(m.location.trim()), library: m.library || null }));
      }
      if (typeof rescan === "boolean") patch.rescan = rescan;
      saveSettings(patch);
      return true;
    }),
  );

  ipcMain.handle("files:libraries", guard(() => libraries()));

  // Finds each library folder on a connected NAS share or a mounted folder by
  // matching the end of Silo's path: Silo's /Volume1/Media/TV is the same
  // folder as smb://nas/Media/TV or /mnt/nas/TV.
  ipcMain.handle(
    "files:autoMatch",
    guard(async () => {
      const libs = await libraries();
      const s = settings();
      // A NAS that is off would otherwise be tried again for every folder.
      const shares = s.nas.map((n) => `smb://${n.host}/${n.share}`);
      const answers = await Promise.all(shares.map((share) => files.isDir(share)));
      const places = [
        ...shares.filter((_share, i) => answers[i]),
        ...(await detectMounts()).map((m) => m.location),
      ];
      const rows = [];
      for (const lib of libs) {
        for (const server of lib.paths) {
          const parts = server.split("/").filter(Boolean);
          let match = s.mappings.find((m) => m.server === server)?.location || null;
          for (let k = parts.length; k >= 1 && !match; k--) {
            const suffix = parts.slice(parts.length - k);
            for (const place of places) {
              const candidate = storage.join(place, ...suffix);
              if (await files.isDir(candidate)) {
                match = candidate;
                break;
              }
            }
          }
          rows.push({ server, library: `${lib.name} (${lib.type})`, location: match });
        }
      }
      return rows;
    }),
  );

  ipcMain.handle(
    "files:scan",
    guard(async (_event, locs) => {
      const mappings = settings().mappings;
      const targets = new Set();
      const unmapped = [];
      for (const loc of locs.map(location)) {
        const server = toServerPath(loc, mappings);
        if (server) targets.add(server);
        else unmapped.push(loc);
      }
      const results = [];
      for (const target of targets) {
        try {
          const body = await siloFetch("/api/v2/scan", { method: "POST", body: JSON.stringify({ path: target }) });
          results.push({ path: target, ok: true, mode: body?.mode });
        } catch (err) {
          results.push({ path: target, ok: false, error: err.message });
        }
      }
      return { results, unmapped };
    }),
  );

  // ── "Open File Source" from Silo's item menus ─────────────────────────────

  /** Year and provider IDs for the rename tokens. Optional: renaming works without them. */
  async function itemMeta(itemId) {
    const clean = (v, re) => (typeof v === "string" || typeof v === "number") && re.test(String(v).trim()) ? String(v).trim() : "";
    try {
      const d = await siloFetch(`/api/v2/catalog/items/${encodeURIComponent(itemId)}`);
      return {
        year: clean(d?.year, /^\d{4}$/),
        tvdb: clean(d?.tvdb_id, /^\d{1,12}$/),
        tmdb: clean(d?.tmdb_id, /^\d{1,12}$/),
        imdb: clean(d?.imdb_id, /^tt\d{1,12}$/),
      };
    } catch {
      return null;
    }
  }

  ipcMain.handle("files:openItem", async (event, itemId, title) => {
    const server = getServer();
    let allowed = false;
    try {
      allowed = !!server && new URL(event.senderFrame?.url || "").origin === new URL(server.url).origin;
    } catch {
      allowed = false;
    }
    if (!allowed || typeof itemId !== "string" || !/^[\w-]{1,64}$/.test(itemId)) throw new Error("Not allowed.");

    const reveal = { title: typeof title === "string" ? title.slice(0, 200) : "", dir: null, select: [], error: null };
    try {
      const serverPaths = [];
      let cursor = null;
      for (let page = 0; page < 50; page++) {
        const q = new URLSearchParams({ limit: "200" });
        if (cursor) q.set("cursor", cursor);
        const body = await siloFetch(`/api/v2/admin/items/${encodeURIComponent(itemId)}/files?${q}`);
        for (const f of body?.items || []) if (f.file_path) serverPaths.push(f.file_path);
        if (!body?.page?.has_more || !body.page.next_cursor) break;
        cursor = body.page.next_cursor;
      }
      if (!serverPaths.length) throw new Error("Silo has no files for this title.");
      reveal.meta = await itemMeta(itemId);
      const mappings = settings().mappings;
      const locs = serverPaths.map((p) => toLocation(p, mappings));
      const missing = locs.findIndex((l) => !l);
      if (missing >= 0) {
        throw new Error(
          `Zephyr doesn't know where Silo's ${posix.dirname(serverPaths[missing])} is yet. Open Silo Settings and click “Match Automatically”.`,
        );
      }
      reveal.dir = locs.length === 1 ? storage.dirname(locs[0]) : commonDir(locs);
      reveal.select = locs.filter((l) => storage.dirname(l) === reveal.dir);
      if (!reveal.select.length) {
        // A series: select the season folders that hold its files.
        const prefix = reveal.dir.replace(/\/+$/, "") + "/";
        reveal.select = [...new Set(locs.map((l) => prefix + l.slice(prefix.length).split("/")[0]))];
      }
    } catch (err) {
      reveal.error = err.message;
    }

    if (view && !view.webContents.isLoading()) view.webContents.send("files:reveal", reveal);
    else pendingReveal = reveal;
    open();
    return { ok: !reveal.error };
  });

  ipcMain.handle(
    "files:pendingReveal",
    guard(() => {
      const r = pendingReveal;
      pendingReveal = null;
      return r;
    }),
  );

  return {
    open,
    close,
    toggle: () => (visible ? close() : open()),
    isOpen: () => visible,
    /** Whether files are being copied to another share, and stopping that. */
    isMoving: () => !!transfer,
    async stopMoving() {
      transfer?.abort();
      for (let i = 0; transfer && i < 100; i++) await new Promise((r) => setTimeout(r, 100));
    },
    dispose: () => files.closeAll(),
  };
}

module.exports = { register, toServerPath, toLocation, commonDir };
