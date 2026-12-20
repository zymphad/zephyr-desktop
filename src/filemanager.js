// Main-process side of Zephyr's file manager: list folders on the computer
// (such as a NAS share mounted at /mnt/nas), move files to the Trash, delete
// them, batch-rename them, and ask Silo to rescan what changed.
//
// Only Zephyr's own local pages may call these handlers; pages served by a
// Silo server never get file access.
"use strict";

const { BrowserWindow, dialog, ipcMain, net, safeStorage, shell } = require("electron");
const fsp = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");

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

function absolute(p) {
  if (typeof p !== "string" || !path.isAbsolute(p)) throw new Error("Expected an absolute path.");
  return path.resolve(p);
}

/** Maps a path on this computer to the path the Silo server sees. */
function toServerPath(localPath, mappings) {
  let best = null;
  for (const m of mappings || []) {
    if (!m || !m.local || !m.server) continue;
    const local = path.resolve(m.local);
    if (localPath === local || localPath.startsWith(local + path.sep)) {
      if (!best || local.length > path.resolve(best.local).length) best = m;
    }
  }
  if (!best) return null;
  const rest = path.relative(path.resolve(best.local), localPath);
  const server = best.server.replace(/\/+$/, "") || "/";
  return rest ? path.posix.join(server, ...rest.split(path.sep)) : server;
}

function register({ store, getServer, iconPath, background, preload }) {
  let win = null;

  function settings() {
    return store.get("files");
  }

  function saveSettings(patch) {
    store.set("files", { ...settings(), ...patch });
  }

  function apiKey() {
    const s = settings();
    if (!s.apiKey) return null;
    if (!s.apiKeyEncrypted) return s.apiKey;
    try {
      return safeStorage.decryptString(Buffer.from(s.apiKey, "base64"));
    } catch {
      return null;
    }
  }

  async function siloFetch(pathname, init = {}) {
    const server = getServer();
    if (!server) throw new Error("Connect to a Silo server first.");
    const key = apiKey();
    if (!key) throw new Error("Add a Silo admin API key in the file manager's Silo settings.");
    const res = await net.fetch(`${server.url}${pathname}`, {
      ...init,
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${key}`,
        ...(init.body ? { "Content-Type": "application/json" } : {}),
        ...(init.headers || {}),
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
      const detail = body?.detail || body?.title || `HTTP ${res.status}`;
      if (res.status === 401) throw new Error("Silo refused the API key. Check it in Silo settings.");
      if (res.status === 403) throw new Error("This API key is not an admin key, so it can't start scans.");
      throw new Error(`Silo answered: ${detail}`);
    }
    return body;
  }

  function open() {
    if (win) {
      if (win.isMinimized()) win.restore();
      win.show();
      return win.focus();
    }
    win = new BrowserWindow({
      width: 1280,
      height: 820,
      minWidth: 860,
      minHeight: 520,
      title: "Zephyr File Manager",
      icon: iconPath,
      backgroundColor: background,
      autoHideMenuBar: true,
      webPreferences: { preload, contextIsolation: true, sandbox: true, nodeIntegration: false, spellcheck: false },
    });
    win.setMenu(null);
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    win.webContents.on("will-navigate", (e) => e.preventDefault());
    win.loadFile(path.join(__dirname, "files", "index.html"));
    win.on("closed", () => {
      win = null;
    });
  }

  ipcMain.handle(
    "files:state",
    guard(() => {
      const s = settings();
      const server = getServer();
      return {
        lastDir: s.lastDir,
        mappings: s.mappings,
        rescan: s.rescan,
        hasApiKey: !!apiKey(),
        server: server ? { name: server.name, url: server.url } : null,
      };
    }),
  );

  ipcMain.handle(
    "files:pickFolder",
    guard(async (event, startDir) => {
      const parent = BrowserWindow.fromWebContents(event.sender);
      const result = await dialog.showOpenDialog(parent, {
        title: "Choose a folder",
        defaultPath: startDir || settings().lastDir || "/mnt",
        properties: ["openDirectory"],
      });
      return result.canceled ? null : result.filePaths[0];
    }),
  );

  ipcMain.handle(
    "files:list",
    guard(async (_event, dir) => {
      dir = absolute(dir);
      const dirents = await fsp.readdir(dir, { withFileTypes: true });
      const entries = await Promise.all(
        dirents.map(async (d) => {
          const full = path.join(dir, d.name);
          try {
            const st = await fsp.stat(full);
            return {
              name: d.name,
              path: full,
              isDir: st.isDirectory(),
              size: st.isDirectory() ? null : st.size,
              mtime: st.mtimeMs,
              hidden: d.name.startsWith("."),
            };
          } catch {
            return { name: d.name, path: full, isDir: false, size: null, mtime: null, broken: true, hidden: d.name.startsWith(".") };
          }
        }),
      );
      saveSettings({ lastDir: dir });
      const parent = path.dirname(dir);
      return { dir, parent: parent === dir ? null : parent, entries };
    }),
  );

  ipcMain.handle(
    "files:trash",
    guard(async (_event, paths) => {
      const done = [];
      const failed = [];
      for (const p of paths.map(absolute)) {
        try {
          await shell.trashItem(p);
          done.push(p);
        } catch (err) {
          failed.push({ path: p, error: err.message });
        }
      }
      return { done, failed };
    }),
  );

  ipcMain.handle(
    "files:delete",
    guard(async (event, paths) => {
      paths = paths.map(absolute);
      const parent = BrowserWindow.fromWebContents(event.sender);
      const list = paths.slice(0, 8).map((p) => `• ${path.basename(p)}`).join("\n");
      const more = paths.length > 8 ? `\n…and ${paths.length - 8} more` : "";
      const { response } = await dialog.showMessageBox(parent, {
        type: "warning",
        title: "Delete permanently?",
        message: `Permanently delete ${paths.length} item${paths.length === 1 ? "" : "s"}?`,
        detail: `${list}${more}\n\nThis can't be undone. Folders are deleted with everything inside them.`,
        buttons: ["Delete Permanently", "Cancel"],
        defaultId: 1,
        cancelId: 1,
      });
      if (response !== 0) return { cancelled: true, done: [], failed: [] };
      const done = [];
      const failed = [];
      for (const p of paths) {
        try {
          await fsp.rm(p, { recursive: true, force: false });
          done.push(p);
        } catch (err) {
          failed.push({ path: p, error: err.message });
        }
      }
      return { done, failed };
    }),
  );

  // Renames in two steps (to temporary names, then to the final ones) so that
  // swaps such as "b → a, a → b" work, and refuses to overwrite anything.
  ipcMain.handle(
    "files:rename",
    guard(async (_event, dir, pairs) => {
      dir = absolute(dir);
      pairs = pairs.filter((p) => p && p.from !== p.to);
      const fromSet = new Set(pairs.map((p) => p.from));
      const toSet = new Set();
      for (const { from, to } of pairs) {
        for (const n of [from, to]) {
          if (typeof n !== "string" || !n || n === "." || n === ".." || NAME_INVALID.test(n)) {
            throw new Error(`Invalid name: ${n}`);
          }
        }
        if (toSet.has(to)) throw new Error(`Two files would be named "${to}".`);
        toSet.add(to);
        if (!fromSet.has(to)) {
          const exists = await fsp.lstat(path.join(dir, to)).then(() => true, () => false);
          if (exists) throw new Error(`"${to}" already exists in this folder.`);
        }
      }

      const tag = crypto.randomBytes(4).toString("hex");
      const staged = [];
      const results = [];
      for (const [i, pair] of pairs.entries()) {
        const temp = `.zephyr-rename-${tag}-${i}`;
        try {
          await fsp.rename(path.join(dir, pair.from), path.join(dir, temp));
          staged.push({ ...pair, temp });
        } catch (err) {
          results.push({ ...pair, ok: false, error: err.message });
        }
      }
      for (const s of staged) {
        try {
          await fsp.rename(path.join(dir, s.temp), path.join(dir, s.to));
          results.push({ from: s.from, to: s.to, ok: true });
        } catch (err) {
          // Put it back under its old name rather than leave a temp name behind.
          await fsp.rename(path.join(dir, s.temp), path.join(dir, s.from)).catch(() => {});
          results.push({ from: s.from, to: s.to, ok: false, error: err.message });
        }
      }
      return results;
    }),
  );

  ipcMain.handle(
    "files:saveSilo",
    guard((_event, { apiKey: key, mappings, rescan }) => {
      const patch = {};
      if (typeof key === "string") {
        const trimmed = key.trim();
        if (!trimmed) {
          patch.apiKey = null;
          patch.apiKeyEncrypted = false;
        } else if (safeStorage.isEncryptionAvailable()) {
          patch.apiKey = safeStorage.encryptString(trimmed).toString("base64");
          patch.apiKeyEncrypted = true;
        } else {
          patch.apiKey = trimmed;
          patch.apiKeyEncrypted = false;
        }
      }
      if (Array.isArray(mappings)) {
        patch.mappings = mappings
          .filter((m) => m && typeof m.local === "string" && typeof m.server === "string" && m.local && m.server)
          .map((m) => ({ local: path.resolve(m.local), server: m.server.trim(), library: m.library || null }));
      }
      if (typeof rescan === "boolean") patch.rescan = rescan;
      saveSettings(patch);
      return true;
    }),
  );

  ipcMain.handle(
    "files:libraries",
    guard(async () => {
      const body = await siloFetch("/api/v2/libraries");
      return (body?.items || []).map((l) => ({ id: l.id, name: l.name, type: l.type, paths: l.paths || [] }));
    }),
  );

  // Asks Silo to rescan the folders that changed. Paths are on this computer
  // and are mapped to the server's view through the saved mappings.
  ipcMain.handle(
    "files:scan",
    guard(async (_event, localPaths) => {
      const mappings = settings().mappings;
      const targets = new Set();
      const unmapped = [];
      for (const p of localPaths.map(absolute)) {
        const server = toServerPath(p, mappings);
        if (server) targets.add(server);
        else unmapped.push(p);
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

  return { open };
}

module.exports = { register, toServerPath };
