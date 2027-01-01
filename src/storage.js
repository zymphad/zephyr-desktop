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
const SmbFile = require("node-smb2/dist/client/File").default;
const { createTransfer } = require("./transfer");
const SmbDirectory = require("node-smb2/dist/client/Directory").default;

const SMB_RE = /^smb:\/\/([^/]+)\/([^/]+)(\/.*)?$/i;
const STATUS_COLLISION = 0xc0000035;
const STATUS_NOT_FOUND = [0xc0000034, 0xc000003a];
const STATUS_NO_MORE_FILES = 0x80000006;
const STATUS_PENDING = 0x103;
const DELETE_ACCESS = 0x00010000;
const READ_ATTRIBUTES = 0x80;
const PACKET_CHANGE_NOTIFY = 15;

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

/** An error to show. Marked, so that another connection's run() doesn't try again. */
function smbError(err) {
  if (err?.final || err?.cancelled) return err;
  return Object.assign(describeError(err), { final: true, offline: isOffline(err) });
}

function describeError(err) {
  const status = err?.header?.status;
  if (status === STATUS_COLLISION) return new Error("A file with that name already exists.");
  if (STATUS_NOT_FOUND.includes(status)) return new Error("Not found on the NAS.");
  if (status === 0xc0000022) return new Error("The NAS refused access (check the share's permissions).");
  if (status === 0xc000006d) return new Error("The NAS rejected the user name or password.");
  if (status === 0xc0000101) return new Error("The folder isn't empty.");
  if (status === 0xc0000033) return new Error("The NAS doesn't allow this name.");
  if (status === 0xc0000121) return new Error("The NAS won't delete it: the file is marked read-only.");
  if (status === 0xc0000056) return new Error("The NAS is still deleting it.");
  if (status === 0xc000007f) return new Error("The NAS is full.");
  if (status === 0xc0000234) return new Error("The NAS has locked this account after too many wrong passwords.");
  if (status === 0xc0000043) return new Error("The file is in use on the NAS.");
  if (status) return new Error(`The NAS answered with error 0x${status.toString(16)}.`);
  if (isOffline(err)) return new Error("The NAS isn't answering. Check that it's on and connected to the network.");
  return err instanceof Error ? err : new Error(String(err));
}

function isOffline(err) {
  return (
    ["ECONNREFUSED", "ECONNRESET", "EHOSTUNREACH", "ENETUNREACH", "ENOTFOUND", "EAI_AGAIN", "ETIMEDOUT", "EPIPE"].includes(err?.code) ||
    /^(connect_timeout|not_connected|connection_closed|request_timeout)/.test(err?.message || "")
  );
}

// ── SMB connections ─────────────────────────────────────────────────────────

/** Signs in and gives { session, closed }, where `closed` rejects when the NAS hangs up. */
async function signIn(client, { username, password, domain }) {
  // A NAS that needs a moment, such as one waking its disks, first answers
  // "pending". node-smb2 takes that for the answer, so a folder looked empty.
  const onResponse = client.onResponse;
  client.onResponse = function (response) {
    if (response.header.status === STATUS_PENDING && response.header.type !== PACKET_CHANGE_NOTIFY) return;
    onResponse.call(this, response);
  };
  client.on("error", () => {});
  try {
    await client.connect();
    const closed = new Promise((_resolve, reject) => {
      const gone = () => reject(new Error("connection_closed"));
      client.socket.once("end", gone).once("close", gone);
    });
    closed.catch(() => {});
    const session = await Promise.race([
      client.authenticate({ domain: domain || "WORKGROUP", username, password, forceNtlmVersion: "v2" }),
      closed,
    ]);
    return { session, closed };
  } catch (err) {
    hangUp(client);
    throw err;
  }
}

/** Closes a connection, also one that no longer answers. */
function hangUp(client) {
  const socket = client.socket;
  client.close().catch(() => {});
  setTimeout(() => socket?.destroy(), 2000).unref();
}

class SmbPool {
  constructor(getCredentials, requestTimeout = 20000) {
    this.requestTimeout = requestTimeout;
    this.getCredentials = getCredentials; // (host, share) => {username, password, domain} | null
    this.clients = new Map(); // host -> Promise<{ client, session, closed, trees: Map(share -> Promise<tree>) }>
  }

  /** Several requests at once share one sign-in. */
  connect(host, share) {
    let entry = this.clients.get(host);
    if (!entry) {
      const cred = this.getCredentials(host, share);
      if (!cred) throw new Error(`Zephyr has no sign-in for ${host}. Add it under “Connect to NAS”.`);
      const client = new smb2.Client(host, { connectTimeout: 8000, requestTimeout: this.requestTimeout });
      entry = signIn(client, cred).then((s) => ({ client, ...s, trees: new Map() }));
      this.clients.set(host, entry);
      entry.catch(() => this.forget(host, entry));
    }
    return entry;
  }

  async tree(entry, share) {
    const key = share.toLowerCase();
    if (!entry.trees.has(key)) {
      const tree = entry.session.connectTree(share);
      entry.trees.set(key, tree);
      tree.catch(() => entry.trees.delete(key));
    }
    return entry.trees.get(key);
  }

  forget(host, entry) {
    if (this.clients.get(host) === entry) this.clients.delete(host);
    entry.then((e) => hangUp(e.client), () => {});
  }

  drop(host) {
    const entry = this.clients.get(host);
    if (entry) this.forget(host, entry);
  }

  /**
   * Runs fn(tree, again), reconnecting once if the connection went stale.
   * `again` tells that the first try may already have done its work.
   */
  async run(host, share, fn) {
    for (let again = false; ; again = true) {
      let entry = null;
      try {
        entry = this.connect(host, share);
        const e = await entry;
        return await Promise.race([this.tree(e, share).then((tree) => fn(tree, again)), e.closed]);
      } catch (err) {
        if (err?.header?.status || err?.final || err?.cancelled || !entry) throw smbError(err);
        const signedIn = await entry.then(() => true, () => false);
        this.forget(host, entry);
        if (again || !signedIn) throw smbError(err);
      }
    }
  }

  closeAll() {
    for (const host of [...this.clients.keys()]) this.drop(host);
  }
}

// node-smb2's own versions of these leave the file open on the NAS when a step
// fails, and the NAS then refuses or postpones later changes to that file.

async function withOpen(handle, path, options, fn) {
  await handle.open(path, options);
  try {
    return await fn(handle);
  } finally {
    await handle.close().catch(() => {});
  }
}

/** Every entry of a folder. The NAS sends a long list in parts. */
function readFolder(tree, path) {
  return withOpen(new SmbDirectory(tree), path, {}, async (dir) => {
    const all = [];
    for (;;) {
      try {
        const part = await dir.read();
        // Only "." and ".." can be left out of a part, so keep asking.
        all.push(...part);
      } catch (err) {
        if (err?.header?.status === STATUS_NO_MORE_FILES) return all;
        throw err;
      }
    }
  });
}

// Works for files and folders, and never replaces what has the new name.
const renameEntry = (tree, from, to) =>
  withOpen(new SmbFile(tree), from, { desiredAccess: DELETE_ACCESS | READ_ATTRIBUTES }, (f) => f.rename(to));

const removeEntry = (tree, path) =>
  withOpen(new SmbFile(tree), path, { desiredAccess: DELETE_ACCESS }, (f) => f.remove());

const entryExists = (tree, path) =>
  withOpen(new SmbFile(tree), path, { desiredAccess: READ_ATTRIBUTES }, () => true).catch((err) => {
    if (STATUS_NOT_FOUND.includes(err?.header?.status)) return false;
    throw err;
  });

const notFound = (err) => STATUS_NOT_FOUND.includes(err?.header?.status);

/** Checks a NAS sign-in and share without keeping the connection. */
async function testSmb({ host, share, username, password, domain }) {
  const client = new smb2.Client(host, { connectTimeout: 8000, requestTimeout: 15000 });
  try {
    const { session } = await signIn(client, { username, password, domain });
    await readFolder(await session.connectTree(share), "/");
  } catch (err) {
    if (err?.code === "ECONNREFUSED" || err?.code === "EHOSTUNREACH" || err?.code === "ENOTFOUND") {
      throw new Error(`Couldn't reach ${host} on the SMB port (445).`);
    }
    if (err?.header?.status === 0xc00000cc) throw new Error(`The NAS has no share named “${share}”.`);
    throw smbError(err);
  } finally {
    hangUp(client);
  }
}

// ── operations ──────────────────────────────────────────────────────────────

function createStorage({ getCredentials }) {
  const pool = new SmbPool(getCredentials);
  // Long copies get a connection of their own, so that browsing stays quick.
  const transferPool = new SmbPool(getCredentials, 120000);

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
    const entries = await pool.run(p.host, p.share, (tree) => readFolder(tree, p.path));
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
    // Not being able to tell must not read as "free to use".
    return pool.run(p.host, p.share, (tree) => entryExists(tree, p.path));
  }

  async function isDir(loc) {
    const p = parse(loc);
    if (p.kind === "local") return fsp.stat(p.path).then((s) => s.isDirectory(), () => false);
    if (p.path === "/") return exists(loc);
    // Opening it as a folder to look inside fails for a file.
    return pool
      .run(p.host, p.share, (tree) =>
        withOpen(new SmbDirectory(tree), p.path, { createOptions: 0x1 /* must be a folder */, desiredAccess: READ_ATTRIBUTES }, () => true),
      )
      .catch(() => false);
  }

  async function renameOne(fromLoc, toLoc) {
    const a = parse(fromLoc);
    const b = parse(toLoc);
    if (a.kind === "local") {
      const [from, taken] = await Promise.all([fsp.lstat(a.path), fsp.lstat(b.path).catch(() => null)]);
      // The same file under both names: a change of case on a disk that ignores case.
      if (taken && !(taken.ino === from.ino && taken.dev === from.dev)) throw new Error("A file with that name already exists.");
      return fsp.rename(a.path, b.path);
    }
    return pool.run(a.host, a.share, async (tree, again) => {
      try {
        await renameEntry(tree, a.path, b.path);
      } catch (err) {
        // The connection broke after the NAS had renamed it.
        if (again && notFound(err) && (await entryExists(tree, b.path))) return;
        throw err;
      }
    });
  }

  async function makeDir(loc) {
    if (await exists(loc)) throw new Error(`“${basename(loc)}” already exists in this folder.`);
    const p = parse(loc);
    if (p.kind === "local") return fsp.mkdir(p.path);
    return pool.run(p.host, p.share, (tree) => tree.createDirectory(p.path));
  }

  /**
   * Moves a file or folder into another folder on the same disk or share (see
   * samePlace). Nothing is copied and size doesn't matter.
   */
  async function moveOne(fromLoc, toDir) {
    const a = parse(fromLoc);
    const b = parse(toDir);
    const name = posix.basename(a.path);
    if (a.path === "/") throw new Error("A whole share can't be moved.");
    // SMB names ignore case.
    const norm = (s) => (a.kind === "smb" ? s.toLowerCase() : s).replace(/\/$/, "");
    if (norm(posix.dirname(a.path)) === norm(b.path)) throw new Error("It's already in that folder.");
    if (`${norm(b.path)}/`.startsWith(`${norm(a.path)}/`)) throw new Error("A folder can't be moved into itself.");
    const target = join(toDir, name);
    if (await exists(target)) throw new Error(`“${name}” already exists there.`);
    await renameOne(fromLoc, target);
  }

  /** Whether moveOne can do it. Otherwise it takes a copy, see transfer.js. */
  async function samePlace(fromLoc, toDir) {
    const a = parse(fromLoc);
    const b = parse(toDir);
    if (a.kind !== b.kind) return false;
    if (a.kind === "smb") return a.host === b.host && a.share.toLowerCase() === b.share.toLowerCase();
    const [from, to] = await Promise.all([fsp.lstat(a.path), fsp.stat(b.path)]);
    return from.dev === to.dev;
  }

  /** Removes one file or empty folder. */
  async function removeSingle(loc) {
    const p = parse(loc);
    if (p.kind === "local") return (await fsp.lstat(p.path)).isDirectory() ? fsp.rmdir(p.path) : fsp.unlink(p.path);
    return pool.run(p.host, p.share, (tree, again) =>
      removeEntry(tree, p.path).catch((err) => {
        if (!(again && notFound(err))) throw err;
      }),
    );
  }

  async function removeOne(loc) {
    const p = parse(loc);
    if (p.kind === "local") return fsp.rm(p.path, { recursive: true, force: false });
    if (await isDir(loc)) for (const child of await list(loc)) await removeOne(child.path);
    return removeSingle(loc);
  }

  /** Local files go to the desktop Trash; a NAS share has none (its own recycle bin may keep them). */
  async function trashOne(loc) {
    const p = parse(loc);
    if (p.kind !== "local") throw new Error("NAS shares have no Trash here. Use Delete (the NAS's recycle bin keeps them if it's on).");
    return shell.trashItem(p.path);
  }

  const transfer = createTransfer({
    files: { list, exists, makeDir, renameOne, removeEntry: removeSingle },
    paths: { parse, join, basename },
    run: (host, share, fn) => transferPool.run(host, share, fn),
    withOpen,
  });

  const pools = [pool, transferPool];
  return {
    list, exists, isDir, makeDir, moveOne, renameOne, removeOne, trashOne, samePlace, transfer,
    closeAll: () => pools.forEach((p) => p.closeAll()),
    drop: (h) => pools.forEach((p) => p.drop(h)),
  };
}

module.exports = { createStorage, testSmb, parse, format, join, dirname, basename, parent, isSmb };
