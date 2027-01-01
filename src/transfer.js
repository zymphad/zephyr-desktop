// Moves a file or folder to another NAS share, NAS or disk. Nothing can rename
// across those, so it is copied under a temporary name, checked, given its real
// name in one step, and only then removed from the old place. Until that last
// step the originals are untouched, whatever goes wrong.
//
// Between two shares of one NAS the NAS copies by itself ("server-side copy"),
// so the data doesn't travel to this computer and back.
"use strict";

const fsp = require("node:fs/promises");
const posix = require("node:path").posix;
const crypto = require("node:crypto");
const PacketType = require("node-smb2/dist/protocol/smb2/PacketType").default;
const packets = require("node-smb2/dist/protocol/smb2/packets");
const SmbFile = require("node-smb2/dist/client/File").default;

const PART = 64 * 1024; // the most one request without extra credits may carry
const AT_ONCE = 8;
const SEGMENT = 256 * 1024 * 1024; // written to disk after each, and repeated after a lost connection
const CHUNK = 1024 * 1024; // limits every server keeps to: 16 chunks of 1 MB
const CHUNKS = 16;

const RETRY_AFTER = [2000, 8000, 20000, 40000]; // ms, while the NAS doesn't answer

const ACCESS = { read: 0x81, write: 0x183 }; // data and attributes
const CREATE_NEW = 2;
const RESUME_KEY = 0x00140078;
const COPY_CHUNKS = 0x001480f2;
const COLLISION = 0xc0000035;
// What a server answers that can't copy by itself, at all or between these shares.
const NO_SERVER_COPY = new Set([0xc0000010, 0xc00000bb, 0xc0000002, 0xc000000d, 0xc0000034, 0xc0000022, 0xc0000008]);

// node-smb2 has no "ioctl" request.
const num = (size, defaultValue) => ({ type: Number, size, signedness: "Unsigned", ...(defaultValue ? { defaultValue } : {}) });
const handleId = { type: String, encoding: "hex", size: 16 };
packets.InputOutputControl ??= {
  requestStructure: {
    structureSize: num(2, 57), reserved: num(2), code: num(4), fileId: handleId,
    inputOffset: num(4, 120), inputLength: num(4), maxInput: num(4), outputOffset: num(4), outputLength: num(4),
    maxOutput: num(4, 1024), flags: num(4, 1), reserved2: num(4), buffer: { type: Buffer, sizeFieldName: "inputLength" },
  },
  responseStructure: {
    structureSize: num(2), reserved: num(2), code: num(4), fileId: handleId,
    inputOffset: num(4), inputLength: num(4), outputOffset: num(4), outputLength: num(4),
    flags: num(4), reserved2: num(4), buffer: { type: Buffer, sizeFieldName: "outputLength" },
  },
};

const ioctl = (file, code, buffer = Buffer.alloc(0)) =>
  file.tree.request({ type: PacketType.InputOutputControl }, { code, fileId: file._id, buffer }).then((r) => r.body.buffer);

const offsetOf = (n) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(n));
  return b;
};

class Cancelled extends Error {
  constructor() {
    super("Cancelled.");
    this.cancelled = true;
  }
}

/** One open file to read from or write to, on a NAS or on this computer. */
function smbEnd(file) {
  return {
    file,
    size: async () => Number(file.fileSize),
    async read(offset, length) {
      const size = Buffer.alloc(4);
      size.writeUInt32LE(length);
      const res = await file.tree.request({ type: PacketType.Read }, { fileId: file._id, length: size, offset: offsetOf(offset) });
      return res.body.buffer;
    },
    async write(offset, data) {
      const res = await file.tree.request({ type: PacketType.Write }, { fileId: file._id, buffer: data, offset: offsetOf(offset) });
      if (res.body.count !== data.length) throw new Error("The NAS didn't take all of the data.");
    },
    flush: () => file.tree.request({ type: PacketType.Flush }, { fileId: file._id }),
    setTime: (ms) => {
      const info = Buffer.alloc(40); // zero leaves a value as it is
      info.writeBigUInt64LE((BigInt(Math.round(ms)) + 11644473600000n) * 10000n, 16);
      return file.setInfo(4, info);
    },
  };
}

function localEnd(handle) {
  return {
    size: async () => (await handle.stat()).size,
    read: async (offset, length) => {
      const { bytesRead, buffer } = await handle.read(Buffer.allocUnsafe(length), 0, length, offset);
      return buffer.subarray(0, bytesRead);
    },
    write: async (offset, data) => {
      for (let done = 0; done < data.length; ) done += (await handle.write(data, done, data.length - done, offset + done)).bytesWritten;
    },
    flush: () => handle.sync(),
    setTime: (ms) => handle.utimes(ms / 1000, ms / 1000),
  };
}

/**
 * @param files   storage.js: list, exists, makeDir, renameOne, removeEntry
 * @param paths   storage.js: parse, format, join, basename
 * @param run     (host, share, fn(tree, again)) on a connection for transfers only
 * @param withOpen (handle, path, options, fn)
 */
function createTransfer({ files, paths, run, withOpen }) {
  const { parse, join, basename } = paths;
  const noServerCopy = new Set(); // hosts

  function openEnd(loc, mode, fn) {
    const p = parse(loc);
    if (p.kind === "local") {
      return fsp.open(p.path, mode === "read" ? "r" : "r+").then(async (handle) => {
        try {
          return await fn(localEnd(handle));
        } finally {
          await handle.close();
        }
      });
    }
    return run(p.host, p.share, (tree) =>
      withOpen(new SmbFile(tree), p.path, { desiredAccess: ACCESS[mode] }, (file) => fn(smbEnd(file))),
    );
  }

  async function createEmpty(loc) {
    const p = parse(loc);
    if (p.kind === "local") return (await fsp.open(p.path, "wx")).close();
    return run(p.host, p.share, (tree, again) =>
      withOpen(new SmbFile(tree), p.path, { desiredAccess: ACCESS.write, createDisposition: CREATE_NEW }, () => {}).catch((err) => {
        if (!(again && err?.header?.status === COLLISION)) throw err;
      }),
    );
  }

  /** Everything in a file or folder, as paths relative to it ("" is itself). */
  async function walk(loc, isDir, signal) {
    const tree = { dirs: [], files: [], bytes: 0 };
    const local = parse(loc).kind === "local";
    const visit = async (at, rel, entry) => {
      if (signal.aborted) throw new Cancelled();
      if (local && (await fsp.lstat(at)).isSymbolicLink()) throw new Error(`“${basename(at)}” is a link, which can't be moved to another disk.`);
      if (!entry.isDir) {
        tree.files.push({ rel, size: entry.size, mtime: entry.mtime });
        tree.bytes += entry.size;
        return;
      }
      tree.dirs.push(rel);
      for (const e of await files.list(at)) await visit(e.path, rel ? `${rel}/${e.name}` : e.name, e);
    };
    await visit(loc, "", isDir);
    return tree;
  }

  /** The NAS copies a range by itself. */
  async function serverCopy(source, target, start, end, tick, signal) {
    const key = (await ioctl(source.file, RESUME_KEY)).subarray(0, 24);
    for (let at = start; at < end; ) {
      if (signal.aborted) throw new Cancelled();
      const chunks = [];
      let length = 0;
      while (chunks.length < CHUNKS && at + length < end) {
        const n = Math.min(CHUNK, end - at - length);
        const chunk = Buffer.alloc(24);
        chunk.writeBigUInt64LE(BigInt(at + length), 0);
        chunk.writeBigUInt64LE(BigInt(at + length), 8);
        chunk.writeUInt32LE(n, 16);
        chunks.push(chunk);
        length += n;
      }
      const head = Buffer.alloc(8);
      head.writeUInt32LE(chunks.length);
      const answer = await ioctl(target.file, COPY_CHUNKS, Buffer.concat([key, head, ...chunks]));
      if (answer.length < 12 || answer.readUInt32LE(8) !== length) throw new Error("The NAS didn't copy all of the data.");
      at += length;
      tick(length);
    }
  }

  /** Through this computer, a few requests at a time. */
  async function streamCopy(source, target, start, end, tick, signal) {
    let next = start;
    let failed = false;
    const worker = async () => {
      while (next < end && !failed) {
        if (signal.aborted) throw new Cancelled();
        let at = next;
        const stop = (next = Math.min(next + PART, end));
        while (at < stop) {
          const data = await source.read(at, stop - at);
          if (!data.length) throw new Error("The original became shorter while it was copied.");
          await target.write(at, data);
          at += data.length;
          tick(data.length);
        }
      }
    };
    const work = Array.from({ length: AT_ONCE }, () =>
      worker().catch((err) => {
        failed = true;
        throw err;
      }),
    );
    const results = await Promise.allSettled(work); // none may still use the files when they are closed
    const bad = results.find((r) => r.status === "rejected");
    if (bad) throw bad.reason;
  }

  /** Tries again for about a minute when the connection breaks. */
  async function patiently(signal, fn) {
    for (let tries = 0; ; tries++) {
      try {
        return await fn();
      } catch (err) {
        if (!err.offline || tries === RETRY_AFTER.length) throw err;
        for (let waited = 0; waited < RETRY_AFTER[tries]; waited += 250) {
          if (signal.aborted) throw new Cancelled();
          await new Promise((r) => setTimeout(r, 250));
        }
      }
    }
  }

  async function copyFile(from, to, { size, mtime }, tick, signal) {
    const a = parse(from);
    const b = parse(to);
    const sameNas = a.kind === "smb" && b.kind === "smb" && a.host === b.host;
    await createEmpty(to);
    for (let start = 0; start < size; start += SEGMENT) {
      const end = Math.min(start + SEGMENT, size);
      let counted = 0;
      const count = (n) => {
        counted += n;
        tick(n);
      };
      const part = () => openEnd(from, "read", (source) =>
        openEnd(to, "write", async (target) => {
          // Starting this part over after a lost connection.
          tick(-counted);
          counted = 0;
          let copied = false;
          if (sameNas && !noServerCopy.has(a.host)) {
            try {
              await serverCopy(source, target, start, end, count, signal);
              copied = true;
            } catch (err) {
              if (!NO_SERVER_COPY.has(err?.header?.status)) throw err;
              noServerCopy.add(a.host);
              tick(-counted);
              counted = 0;
            }
          }
          if (!copied) await streamCopy(source, target, start, end, count, signal);
          await target.flush();
        }),
      );
      await patiently(signal, part);
    }
    await openEnd(to, "write", async (target) => {
      if ((await target.size()) !== size) throw new Error("The copy doesn't have the same size as the original.");
      if (mtime) await target.setTime(mtime).catch(() => {}); // some disks don't keep it
    });
    await openEnd(from, "read", async (source) => {
      if ((await source.size()) !== size) throw new Error("The original changed while it was copied.");
    });
  }

  /** Removes exactly what was copied. A file added meanwhile keeps its folder in place. */
  async function removeTree(loc, tree) {
    let error = null;
    const remove = async (rel) => {
      try {
        await files.removeEntry(rel ? join(loc, rel) : loc);
      } catch (err) {
        error ??= err;
      }
    };
    for (const f of tree.files) await remove(f.rel);
    for (const d of [...tree.dirs].reverse()) await remove(d);
    return error;
  }

  /** Sizes everything first: { items: [{ from, tree }], failed, bytes }. */
  async function plan(items, signal) {
    const ready = [];
    const failed = [];
    for (const item of items) {
      try {
        ready.push({ ...item, tree: await walk(item.from, item.entry, signal) });
      } catch (err) {
        if (err.cancelled) throw err;
        failed.push({ path: item.from, error: err.message });
      }
    }
    return { ready, failed, bytes: ready.reduce((n, i) => n + i.tree.bytes, 0) };
  }

  /** Moves one planned item into toDir. `note` is set when the original is still there. */
  async function move({ from, tree }, toDir, tick, signal) {
    const name = basename(from);
    const target = join(toDir, name);
    if (await files.exists(target)) throw new Error(`“${name}” already exists there.`);
    // Silo leaves hidden files and folders alone, so it won't pick up half a film.
    const temp = join(toDir, `.zephyr-move-${crypto.randomBytes(4).toString("hex")}`);
    const made = { dirs: [], files: [] };
    const inside = (base, rel) => (rel ? join(base, rel) : base);
    try {
      for (const rel of tree.dirs) {
        await files.makeDir(inside(temp, rel));
        made.dirs.push(rel);
      }
      for (const f of tree.files) {
        if (signal.aborted) throw new Cancelled();
        made.files.push(f);
        await copyFile(inside(from, f.rel), inside(temp, f.rel), f, tick, signal);
      }
      if (signal.aborted) throw new Cancelled();
      await files.renameOne(temp, target);
    } catch (err) {
      const left = await removeTree(temp, made);
      if (left && (await files.exists(temp).catch(() => true))) {
        err.message += ` An unfinished copy is left there as “${basename(temp)}” (hidden).`;
      }
      throw err;
    }
    const left = await removeTree(from, tree);
    return { target, note: left ? `It was copied, but the original couldn't be removed: ${left.message}` : null };
  }

  return { plan, move };
}

module.exports = { createTransfer };
