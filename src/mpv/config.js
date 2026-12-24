// The user's own mpv.conf. Zephyr's mpv reads it last, so it wins over
// Zephyr's settings (see player.js).
"use strict";

const { app } = require("electron");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { mpvCommand } = require("./mpv");
const { configProblems } = require("./convert");

const MAX_LENGTH = 256 * 1024;
const configFile = () => path.join(app.getPath("userData"), "mpv.conf");

function readConfig() {
  try {
    return fs.readFileSync(configFile(), "utf8");
  } catch {
    return "";
  }
}

/** Lets mpv read the file without playing anything. It skips the lines it doesn't understand. */
function checkConfig(file) {
  const args = ["--no-config", "--vo=null", "--ao=null", "--msg-color=no", `--include=${file}`, "--idle=no", "--force-window=no"];
  const { stdout, stderr } = spawnSync(mpvCommand(), args, { encoding: "utf8", timeout: 5000 });
  return configProblems(`${stdout || ""}${stderr || ""}`);
}

/** Resolves to `{ ok, problems: [{ line, message }] }`, or `{ ok: false, error }`. */
function saveConfig(text) {
  if (text.length > MAX_LENGTH) return { ok: false, error: "The file is too long." };
  const file = configFile();
  try {
    if (!text.trim()) {
      fs.rmSync(file, { force: true });
      return { ok: true, problems: [] };
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(`${file}.tmp`, text.endsWith("\n") ? text : `${text}\n`);
    fs.renameSync(`${file}.tmp`, file);
    return { ok: true, problems: checkConfig(file) };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

module.exports = { configFile, readConfig, saveConfig };
