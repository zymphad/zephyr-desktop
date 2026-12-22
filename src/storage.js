// Where the file manager reads and changes files. A "location" is a string:
//   /mnt/nas/TV/Show              a folder this computer can open, or
//   smb://nas.local/Media/TV/Show  a folder on a NAS share, reached by Zephyr
//                                  itself over SMB (no Dolphin, no mount).
// Both use "/" separators, so the same path helpers work for either.
"use strict";

const fsp = require("node:fs/promises");
const posix = require("node:path").posix;
const { shell } = require("electron");
const smb2 = require("node-smb2");

const SMB_RE = /^smb:\/\/([^/]+)\/([^/]+)(\/.*)?$/i;
const STATUS_COLLISION = 0xc0000035;
const STATUS_NOT_FOUND = [0xc0000034, 0xc000003a];

function isSmb(loc) {
  return SMB_RE.test(loc);
}

function parse(loc) {
  if (typeof loc !== "string" || !loc) throw new Error("Expected a folder or file location.");
  const m = SMB_RE.exec(loc);
  if (m) {
    const inner = posix.normalize(m[3] || "/");
    if (inner.startsWith("/..")) throw new Error("Invalid location.");
    return { kind: "smb", host: m[1].toLowerCase(), share: m[2], path: inner === "." ? "/" : inner };
  }
  if (!loc.startsWith("/")) throw new Error("Expected an absolute path.");
  return { kind: "local", path: posix.normalize(loc) };
}

function format(p) {
  if (p.kind === "local") return p.path;
  return `smb://${p.host}/${p.share}${p.path === "/" ? "" : p.path}`;
}

function join(loc, ...names) {
  const p = parse(loc);
  return format({ ...p, path: posix.join(p.path, ...names) });
}

function dirname(loc) {
  const p = parse(loc);
  return format({ ...p, path: posix.dirname(p.path) });
}

function basename(loc) {
  return posix.basename(parse(loc).path);
}

/** The parent folder, or null at the top of a disk or share. */
function parent(loc) {
  const p = parse(loc);
  if (p.path === "/") return null;
  return format({ ...p, path: posix.dirname(p.path) });
}

function smbError(err) {
  const status = err?.header?.status;
  if (status === STATUS_COLLISION) return new Error("A file with that name already exists.");
  if (STATUS_NOT_FOUND.includes(status)) return new Error("Not found on the NAS.");
  if (status === 0xc0000022) return new Error("The NAS refused access (check the share's permissions).");
  if (status === 0xc000006d) return new Error("The NAS rejected the user name or password.");
  if (status === 0xc0000101) return new Error("The folder isn't empty.");
  if (status === 0xc0000043) return new Error("The file is in use on the NAS.");
  if (status) return new Error(`The NAS answered with error 0x${status.toString(16)}.`);
  return err instanceof Error ? err : new Error(String(err));
}

// ── SMB connections ─────────────────────────────────────────────────────────

class SmbPool {
  constructor(getCredentials) {
    this.getCredentials = getCredentials; // (host, share) => {username, password, domain} | null
    this.clients = new Map(); // host -> { client, session, trees: Map(share -> tree) }
  }

  async tree(host, share) {
    let entry = this.clients.get(host);
    if (!entry) {
      const cred = this.getCredentials(host, share);
      if (!cred) throw new Error(`Zephyr has no sign-in for ${host}. Add it under “Connect to NAS”.`);
      const client = new smb2.Client(host, { connectTimeout: 8000, requestTimeout: 20000 });
      client.on("error", () => this.drop(host));
      const session = await client.authenticate({
        domain: cred.domain || "WORKGROUP",
        username: cred.username,
        password: cred.password,
        forceNtlmVersion: "v2",
      });
      entry = { client, session, trees: new Map() };
      this.clients.set(host, entry);
    }
    let tree = entry.trees.get(share.toLowerCase());
    if (!tree) {
      tree = await entry.session.connectTree(share);
      entry.trees.set(share.toLowerCase(), tree);
    }
    return tree;
  }

  drop(host) {
    const entry = this.clients.get(host);
    this.clients.delete(host);
    entry?.client.close().catch(() => {});
  }

  /** Runs fn(tree), reconnecting once if the connection went stale. */
  async run(host, share, fn) {
    try {
      return await fn(await this.tree(host, share));
    } catch (err) {
      if (err?.header?.status) throw smbError(err);
      this.drop(host);
      try {
        return await fn(await this.tree(host, share));
      } catch (err2) {
        throw smbError(err2);
      }
    }
  }

  closeAll() {
    for (const host of [...this.clients.keys()]) this.drop(host);
  }
}

/** Checks a NAS sign-in and share without keeping the connection. */
async function testSmb({ host, share, username, password, domain }) {
  const client = new smb2.Client(host, { connectTimeout: 8000, requestTimeout: 15000 });
  client.on("error", () => {});
  try {
    const session = await client.authenticate({ domain: domain || "WORKGROUP", username, password, forceNtlmVersion: "v2" });
    const tree = await session.connectTree(share);
    await tree.readDirectory("/");
  } catch (err) {
    if (err?.code === "ECONNREFUSED" || err?.code === "EHOSTUNREACH" || err?.code === "ENOTFOUND") {
      throw new Error(`Couldn't reach ${host} on the SMB port (445).`);
    }
    if (err?.header?.status === 0xc00000cc) throw new Error(`The NAS has no share named “${share}”.`);
    throw smbError(err);
  } finally {
    client.close().catch(() => {});
  }
}

// ── operations ──────────────────────────────────────────────────────────────

function createStorage({ getCredentials }) {
  const pool = new SmbPool(getCredentials);

  async function list(loc) {
    const p = parse(loc);
    if (p.kind === "local") {
      const dirents = await fsp.readdir(p.path, { withFileTypes: true });
      return Promise.all(
        dirents.map(async (d) => {
          const full = posix.join(p.path, d.name);
          try {
            const st = await fsp.stat(full);
            return { name: d.name, path: full, isDir: st.isDirectory(), size: st.isDirectory() ? null : st.size, mtime: st.mtimeMs };
          } catch {
            return { name: d.name, path: full, isDir: false, size: null, mtime: null, broken: true };
          }
        }),
      );
    }
    const entries = await pool.run(p.host, p.share, (tree) => tree.readDirectory(p.path));
    return entries
      .map((e) => ({ ...e, filename: String(e.filename).replace(/^\.\//, "") }))
      .filter((e) => e.filename && e.filename !== "." && e.filename !== "..")
      .map((e) => ({
        name: e.filename,
        path: format({ ...p, path: posix.join(p.path, e.filename) }),
        isDir: e.type === "Directory",
        size: e.type === "Directory" ? null : Number(e.fileSize),
        mtime: e.lastWriteTime ? new Date(e.lastWriteTime).getTime() : null,
      }));
  }

  async function exists(loc) {
    const p = parse(loc);
    if (p.kind === "local") return fsp.lstat(p.path).then(() => true, () => false);
    if (p.path === "/") return pool.run(p.host, p.share, async () => true).catch(() => false);
    return pool.run(p.host, p.share, (tree) => tree.exists(p.path)).catch(() => false);
  }

  async function isDir(loc) {
    const p = parse(loc);
    if (p.kind === "local") return fsp.stat(p.path).then((s) => s.isDirectory(), () => false);
    if (p.path === "/") return exists(loc);
    const up = posix.dirname(p.path);
    const name = posix.basename(p.path);
    try {
      const entries = await list(format({ ...p, path: up }));
      return entries.some((e) => e.name === name && e.isDir);
    } catch {
      return false;
    }
  }

  async function renameOne(fromLoc, toLoc) {
    const a = parse(fromLoc);
    const b = parse(toLoc);
    if (a.kind === "local") return fsp.rename(a.path, b.path);
    const dir = await isDir(fromLoc);
    return pool.run(a.host, a.share, (tree) => (dir ? tree.renameDirectory(a.path, b.path) : tree.renameFile(a.path, b.path)));
  }

  async function makeDir(loc) {
    if (await exists(loc)) throw new Error(`“${basename(loc)}” already exists in this folder.`);
    const p = parse(loc);
    if (p.kind === "local") return fsp.mkdir(p.path);
    return pool.run(p.host, p.share, (tree) => tree.createDirectory(p.path));
  }

  /**
   * Moves a file or folder into another folder on the same disk or share. The
   * NAS does it in place, so nothing is copied and size doesn't matter.
   */
  async function moveOne(fromLoc, toDir) {
    const a = parse(fromLoc);
    const b = parse(toDir);
    const name = posix.basename(a.path);
    const samePlace = a.kind === b.kind && (a.kind === "local" || (a.host === b.host && a.share.toLowerCase() === b.share.toLowerCase()));
    if (!samePlace) throw new Error("Zephyr can only move within the same NAS share.");
    if (a.path === "/") throw new Error("A whole share can't be moved.");
    // SMB names ignore case.
    const norm = (s) => (a.kind === "smb" ? s.toLowerCase() : s).replace(/\/$/, "");
    if (norm(posix.dirname(a.path)) === norm(b.path)) throw new Error("It's already in that folder.");
    if (`${norm(b.path)}/`.startsWith(`${norm(a.path)}/`)) throw new Error("A folder can't be moved into itself.");
    const target = join(toDir, name);
    if (await exists(target)) throw new Error(`“${name}” already exists there.`);
    try {
      await renameOne(fromLoc, target);
    } catch (err) {
      if (err.code === "EXDEV") throw new Error("Zephyr can only move within the same disk.");
      throw err;
    }
  }

  async function removeOne(loc) {
    const p = parse(loc);
    if (p.kind === "local") return fsp.rm(p.path, { recursive: true, force: false });
    if (await isDir(loc)) {
      for (const child of await list(loc)) await removeOne(child.path);
      return pool.run(p.host, p.share, (tree) => tree.removeDirectory(p.path));
    }
    return pool.run(p.host, p.share, (tree) => tree.removeFile(p.path));
  }

  /** Local files go to the desktop Trash; a NAS share has none (its own recycle bin may keep them). */
  async function trashOne(loc) {
    const p = parse(loc);
    if (p.kind !== "local") throw new Error("NAS shares have no Trash here. Use Delete (the NAS's recycle bin keeps them if it's on).");
    return shell.trashItem(p.path);
  }

  return { list, exists, isDir, makeDir, moveOne, renameOne, removeOne, trashOne, closeAll: () => pool.closeAll(), drop: (h) => pool.drop(h) };
}

module.exports = { createStorage, testSmb, parse, format, join, dirname, basename, parent, isSmb };
