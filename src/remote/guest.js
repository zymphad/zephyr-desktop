// Lets a phone play with its own profile, as on a Silo TV.
//
// When the phone uses another account or profile than Zephyr, Zephyr asks the
// server for a "remote playback" session and shows the phone its code. The
// phone's app approves it, without a question to the viewer, and the server
// gives Zephyr a session that can only play videos, for that one profile, for a
// day at most. It is kept in memory, apart from Zephyr's own sign-in, and
// signed out when the phone is done.
"use strict";

const { session } = require("electron");
const crypto = require("node:crypto");

const PURPOSE = "remote_playback";
const REQUEST_MS = 10_000;

class Guest {
  constructor(server, offer) {
    this.server = server;
    this.profileId = offer.profileId;
    this.ended = false;
    // Not saved to disk: the name has no "persist:".
    this.partition = `zephyr-guest-${crypto.randomUUID()}`;
    this.session = session.fromPartition(this.partition);
    this.session.setPermissionRequestHandler((_wc, permission, callback) => callback(permission === "fullscreen"));
  }

  async request(method, path, { body, headers } = {}) {
    const response = await this.session.fetch(`${this.server.url}/api/v2${path}`, {
      method,
      headers: { Accept: "application/json", ...(body && { "Content-Type": "application/json" }), ...headers },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_MS),
    });
    if (!response.ok) throw new Error(`The Silo server answered ${response.status}.`);
    return response.status === 204 ? null : response.json();
  }

  /** `challenge` shows the phone the code. `approved` is how it says that it has approved it. */
  async signIn({ deviceName, challenge, approved, signal }) {
    const able = await this.request("GET", "/auth/device/capability").catch(() => null);
    if (!able?.remote_playback_handoff) throw new Error("This Silo server can't let a phone play with its own profile here.");
    const started = await this.request("POST", "/auth/device/start", {
      body: { client_purpose: PURPOSE, temporary: true, device_name: deviceName, device_platform: "linux" },
    });
    if (started.client_purpose !== PURPOSE || !started.temporary) throw new Error("The Silo server didn't make a session for the phone.");
    challenge({ userCode: started.user_code, matchCode: started.match_code, expiresAt: started.expires_at });

    const wait = (seconds) => new Promise((resolve) => setTimeout(resolve, seconds * 1000));
    const until = Date.now() + Math.min(started.expires_in || 60, 60) * 1000;
    await Promise.race([approved, wait(3)]);
    for (;;) {
      if (signal.aborted) throw new Error("The phone chose something else.");
      const answer = await this.request("POST", "/auth/device/poll", { body: { device_code: started.device_code } });
      if (answer.status === "approved") {
        await this.accept(answer);
        break;
      }
      if (answer.status !== "pending" || Date.now() > until) throw new Error("The phone didn't approve playing here.");
      await wait(Math.max(1, answer.poll_after || started.interval || 3));
    }
    if (signal.aborted) {
      await this.end();
      throw new Error("The phone chose something else.");
    }
    return this;
  }

  async accept({ tokens, profile_id: profileId, profile_token: profileToken, temporary, session_expires_at: expiresAt }) {
    this.token = tokens?.access_token;
    this.expiresAt = Date.parse(expiresAt) || Date.now() + 60 * 60 * 1000;
    if (!this.token || !tokens.refresh_token || !profileToken || !temporary || profileId !== this.profileId) {
      await this.end();
      throw new Error("The Silo server approved a different profile.");
    }
    const { items } = await this.request("GET", "/profiles", {
      headers: { Authorization: `Bearer ${this.token}`, "X-Profile-Id": profileId, "X-Profile-Token": profileToken },
    });
    const profile = items.find((p) => p.id === profileId) || { id: profileId };
    this.profileName = profile.name || null;
    // Where Silo's web client keeps its sign-in.
    this.storage = {
      access_token: this.token, refresh_token: tokens.refresh_token, profile_id: profileId, profile_token: profileToken,
      current_profile: JSON.stringify(profile),
    };
  }

  get usable() {
    return !this.ended && Date.now() < this.expiresAt - 60_000;
  }

  /** Signs out. When the token has run out by then, the session ends by itself within the day. */
  async end() {
    if (this.ended) return;
    this.ended = true;
    if (this.token) await this.request("POST", "/auth/logout", { headers: { Authorization: `Bearer ${this.token}` } }).catch(() => {});
    await this.session.clearStorageData().catch(() => {});
  }
}

module.exports = { Guest };
