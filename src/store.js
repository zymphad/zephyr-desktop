// Tiny JSON settings store kept in Electron's userData directory.
// Inside the Flatpak this lands in ~/.var/app/io.github.zymphad.Zephyr/config/.
"use strict";

const fs = require("node:fs");
const path = require("node:path");

const DEFAULTS = {
  servers: [], // [{ id, url, name, lastUsed }]
  lastServerId: null,
  closeToTray: true,
  startHidden: false,
  // Off by default. Replaces "hardwareDecoding", which was saved as on for
  // everyone, so existing installs get the new default too.
  hardwareVideo: false,
  // Tell Silo's player that HEVC and Matroska can't be played directly, so
  // Auto picks a stream Chromium is sure to play (see preload.js).
  compatiblePlayback: true,
  // Play videos with mpv instead of Chromium (see docs/mpv-player.md).
  mpvPlayer: true,
  // Send HDR videos to the screen as HDR when it has HDR turned on.
  hdrOutput: true,
  // Let Silo's phone app control Zephyr (see docs/remote-control.md). The name
  // is what phones show, and the id is made when this is first turned on.
  remoteControl: { enabled: false, name: null, id: null },
  // 1 is normal size. Null until someone chooses one (see textsize.js).
  textSize: null,
  window: { width: 1440, height: 900, maximized: false },
  // File manager: Silo API key (encrypted when the keyring allows), the
  // NAS-folder-to-Silo-path mappings used for rescans, and the last folder.
  files: { apiKey: null, apiKeyEncrypted: false, mappings: [], nas: [], lastDir: null, rescan: true, columns: null },
};

class Store {
  constructor(dir) {
    this.file = path.join(dir, "settings.json");
    this.data = structuredClone(DEFAULTS);
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, "utf8"));
      this.data = {
        ...this.data,
        ...raw,
        window: { ...DEFAULTS.window, ...(raw.window || {}) },
        files: { ...DEFAULTS.files, ...(raw.files || {}) },
        remoteControl: { ...DEFAULTS.remoteControl, ...(raw.remoteControl || {}) },
      };
      if (!Array.isArray(this.data.servers)) this.data.servers = [];
    } catch {
      // First run or unreadable file: keep defaults.
    }
  }

  get(key) {
    return this.data[key];
  }

  set(key, value) {
    this.data[key] = value;
    this.save();
  }

  save() {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2));
      fs.renameSync(tmp, this.file);
    } catch (err) {
      console.error("[zephyr] could not save settings:", err);
    }
  }

  upsertServer(server) {
    const servers = this.data.servers.filter((s) => s.id !== server.id);
    servers.unshift({ ...server, lastUsed: Date.now() });
    this.data.servers = servers;
    this.data.lastServerId = server.id;
    this.save();
  }

  removeServer(id) {
    this.data.servers = this.data.servers.filter((s) => s.id !== id);
    if (this.data.lastServerId === id) this.data.lastServerId = null;
    this.save();
  }

  lastServer() {
    return this.data.servers.find((s) => s.id === this.data.lastServerId) || null;
  }
}

module.exports = { Store };
