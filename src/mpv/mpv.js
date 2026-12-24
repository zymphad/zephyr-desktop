// One mpv process, controlled over its JSON IPC socket. Knows nothing about
// Silo or Electron.
"use strict";

const { spawn, spawnSync } = require("node:child_process");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");

/** ZEPHYR_MPV, the copy inside the Flatpak, or mpv from the system. */
function mpvCommand() {
  if (process.env.ZEPHYR_MPV) return process.env.ZEPHYR_MPV;
  if (process.env.FLATPAK_ID && fs.existsSync("/app/bin/mpv")) return "/app/bin/mpv";
  return "mpv";
}

let version;
/** The installed mpv's [major, minor], or null when there is none. */
function mpvVersion() {
  if (version !== undefined) return version;
  const res = spawnSync(mpvCommand(), ["--no-config", "--version"], { encoding: "utf8", timeout: 5000 });
  const m = /^mpv v?(\d+)\.(\d+)/m.exec(res.stdout || "");
  version = m ? [Number(m[1]), Number(m[2])] : null;
  return version;
}

/** overlay-add takes a display size, which the controls need, from mpv 0.38. */
function mpvUsable() {
  const v = mpvVersion();
  return !!v && (v[0] > 0 || v[1] >= 38);
}

let options;
function mpvHasOption(name) {
  options ??= spawnSync(mpvCommand(), ["--no-config", "--list-options"], { encoding: "utf8", timeout: 5000 }).stdout || "";
  return options.includes(` --${name} `);
}

/** Emits "event" (mpv events), "property" (name, value) and "exit" (error or null). */
class Mpv extends EventEmitter {
  constructor(options) {
    super();
    this.closed = false;
    this.nextId = 1;
    this.pending = new Map();
    this.recentLog = [];
    this.dir = fs.mkdtempSync(path.join(os.tmpdir(), "zephyr-mpv-"));
    const socketPath = path.join(this.dir, "ipc");
    const args = ["--no-config", `--input-ipc-server=${socketPath}`];
    for (const [name, value] of Object.entries(options)) args.push(`--${name}=${value}`);
    this.process = spawn(mpvCommand(), args, { stdio: ["ignore", "pipe", "pipe"] });
    const remember = (chunk) => {
      // Stream addresses carry access tokens, so they never reach a log.
      const lines = String(chunk).replace(/\bhttps?:\/\/\S+/g, "<address>").split("\n").filter((l) => l.trim());
      this.recentLog = [...this.recentLog, ...lines].slice(-40);
    };
    this.process.stdout.on("data", remember);
    this.process.stderr.on("data", remember);
    this.process.on("error", (err) => this.finish(err));
    this.process.on("exit", (code) => this.finish(code ? new Error(`mpv stopped (code ${code})`) : null));
    this.ready = this.connect(socketPath);
    this.ready.catch((err) => this.finish(err));
  }

  async connect(socketPath) {
    const deadline = Date.now() + 10_000;
    for (;;) {
      if (this.closed) throw new Error("mpv stopped while starting");
      try {
        this.socket = await new Promise((resolve, reject) => {
          const s = net.connect(socketPath);
          s.once("connect", () => resolve(s));
          s.once("error", reject);
        });
        break;
      } catch (err) {
        if (Date.now() > deadline) throw new Error(`mpv did not answer: ${err.message}`);
        await new Promise((r) => setTimeout(r, 30));
      }
    }
    this.socket.on("error", () => {});
    let buffered = "";
    this.socket.setEncoding("utf8");
    this.socket.on("data", (chunk) => {
      buffered += chunk;
      const lines = buffered.split("\n");
      buffered = lines.pop();
      for (const line of lines) if (line) this.receive(line);
    });
    this.clientName = await this.command("client_name");
  }

  receive(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg.event === "property-change") {
      this.emit("property", msg.name, msg.data);
    } else if (msg.event) {
      this.emit("event", msg);
    } else if (this.pending.has(msg.request_id)) {
      const { resolve, reject } = this.pending.get(msg.request_id);
      this.pending.delete(msg.request_id);
      if (msg.error === "success") resolve(msg.data);
      else reject(new Error(msg.error));
    }
  }

  /** `command("seek", 10)` or `command({ name: "overlay-add", … })`. */
  command(first, ...rest) {
    if (this.closed || !this.socket) return Promise.reject(new Error("mpv is not running"));
    const id = this.nextId++;
    const command = typeof first === "object" ? first : [first, ...rest];
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.socket.write(`${JSON.stringify({ command, request_id: id })}\n`);
    });
  }

  set(name, value) {
    return this.command("set_property", name, value);
  }

  get(name) {
    return this.command("get_property", name);
  }

  observe(...names) {
    return Promise.all(names.map((name) => this.command("observe_property", this.nextId, name)));
  }

  finish(err) {
    if (this.closed) return;
    this.closed = true;
    for (const { reject } of this.pending.values()) reject(new Error("mpv is not running"));
    this.pending.clear();
    this.socket?.destroy();
    if (this.process.exitCode === null) this.process.kill();
    fs.rmSync(this.dir, { recursive: true, force: true });
    this.emit("exit", err);
  }

  close() {
    if (this.closed) return;
    this.command("quit").catch(() => {});
    // mpv normally leaves at once; a stuck one is not allowed to linger.
    const timer = setTimeout(() => this.process.kill("SIGKILL"), 3000);
    this.process.once("exit", () => clearTimeout(timer));
  }
}

module.exports = { Mpv, mpvCommand, mpvHasOption, mpvUsable, mpvVersion };
