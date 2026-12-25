"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { EventEmitter } = require("node:events");
const { Controllers, Decoder, encode, serverKey, sameServer, sameProfile } = require("../src/remote/protocol");
const { answerTo } = require("../src/remote/mdns");
const { PskTlsSession } = require("../src/remote/tls");

const own = {
  deviceId: "dev", deviceName: "Zephyr", serverUrl: "https://silo.example.com/", serverName: "Home", serverIdentity: "sid",
  userId: "7", profileId: "p1", profileName: "Ann",
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

/** A connected phone, and what Zephyr sent it. */
async function phone(t, host = {}, hello = {}) {
  const done = [];
  const group = new Controllers({
    identity: async () => own,
    launch: async (playback) => void done.push(["launch", playback]),
    control: async (command) => void done.push(["control", command.name]),
    ...host,
  });
  const channel = Object.assign(new EventEmitter(), {
    closed: false,
    end() {
      this.closed = true;
    },
    write: (data) => got.push(...decoder.push(data)),
  });
  const decoder = new Decoder();
  const got = [];
  await group.add(channel);
  t.after(() => group.close());
  const say = async (type, key, payload) => {
    got.length = 0;
    channel.emit("data", encode({ type, v: 2, ...(key && { [key]: payload }) }));
    await settle();
    return got.map((m) => m.type);
  };
  const greeting = got[0];
  await say("hello", "hello", {
    role: "phone", deviceName: "Pixel", deviceId: "ph", serverId: serverKey(own.serverUrl), supportedVersions: [2], features: ["command_receipt_v1"], ...hello,
  });
  const offer = (change) => say("handoff_offer", "handoffOffer", { requestId: "r", serverId: serverKey(own.serverUrl), profileId: "p1", userId: "7", ...change });
  return { group, channel, got, say, offer, done, greeting };
}

test("messages survive being cut anywhere", () => {
  const bytes = Buffer.concat([encode({ type: "ping", v: 2 }), encode({ type: "x", text: "é".repeat(300) })]);
  const decoder = new Decoder();
  const messages = [...bytes].flatMap((byte) => decoder.push(Buffer.from([byte])));
  assert.deepEqual(messages.map((m) => m.type), ["ping", "x"]);
  assert.throws(() => new Decoder().push(Buffer.from([0x7f, 0, 0, 0])));
});

test("a phone is matched to the server and the profile", () => {
  assert.equal(serverKey("https://silo.example.com/"), serverKey("https://silo.example.com"));
  assert.ok(sameServer({ serverId: serverKey("http://192.168.1.2:8090"), serverIdentity: "sid" }, own));
  assert.ok(sameServer({ serverId: serverKey(own.serverUrl) }, own));
  assert.ok(!sameServer({ serverId: serverKey(own.serverUrl), serverIdentity: "other" }, own));
  assert.ok(!sameServer({ serverId: "%%%" }, own));
  assert.ok(sameProfile({ profileId: "p1", userId: "7" }, own));
  assert.ok(!sameProfile({ profileId: "p1", userId: "8" }, own));
  assert.ok(!sameProfile({ profileId: "default" }, { ...own, profileId: "default" }));
});

test("a video starts only after an offer with the same profile", async (t) => {
  const p = await phone(t);
  assert.equal(p.greeting.hello.role, "tv");
  const launch = () => p.say("launch", "launch", { serverId: "x", playback: { contentId: "m1" } });
  await launch();
  assert.equal(p.got.find((m) => m.type === "error").error.code, "handoff_required");
  assert.deepEqual(await p.offer(), ["handoff_ready"]);
  await launch();
  assert.deepEqual(p.done, [["launch", { contentId: "m1" }]]);
});

test("a phone with another profile plays with its own session", async (t) => {
  const guest = { profileId: "p2", usable: true, expiresAt: Date.now() + 1000 };
  const events = [];
  const p = await phone(t, {
    borrow: async (_offer, { challenge, approved }) => {
      challenge({ userCode: "1", matchCode: "a b", expiresAt: "x" });
      await approved;
      return guest;
    },
    release: () => events.push("released"),
    launch: async (_playback, by) => events.push(by),
  });
  assert.deepEqual(await p.offer({ profileId: "p2" }), ["handoff_challenge"]);
  assert.deepEqual(await p.say("handoff_approved", "handoffApproved", { requestId: "r" }), ["handoff_ready"]);
  assert.equal(p.got[0].handoffReady.profileId, "p2");
  await p.say("launch", "launch", { serverId: "x", playback: { contentId: "m1" } });
  assert.deepEqual(events, [guest]);
  assert.deepEqual(await p.offer({ profileId: "p2" }), ["handoff_ready"]); // still has it
  await p.offer();
  assert.deepEqual(events, [guest, "released"]);
});

test("the phone goes on hearing why a video didn't start", async (t) => {
  const p = await phone(t, {
    borrow: async () => {
      throw new Error("No luck.");
    },
    launch: async () => {
      throw new Error("mpv is off.");
    },
  });
  assert.deepEqual(await p.offer({ profileId: "p2" }), ["handoff_cancel", "state"]);
  p.group.update(null);
  assert.equal(p.got.at(-1).state.error, "No luck.");
  await p.offer();
  p.group.update(null);
  assert.equal(p.got.at(-1).state.error, undefined);
  await p.say("launch", "launch", { serverId: "x", playback: { contentId: "m1" } });
  p.group.update(null);
  assert.equal(p.got.at(-1).state.error, "mpv is off.");
});

test("a phone on another server controls nothing", async (t) => {
  const p = await phone(t, {}, { serverId: serverKey("https://elsewhere"), serverIdentity: "other" });
  p.group.update({ contentId: "m1", title: "Movie" });
  assert.deepEqual(await p.say("control", "control", { name: "pause" }), ["error"]);
  assert.deepEqual(p.done, []);
});

test("a repeated command runs once", async (t) => {
  const p = await phone(t);
  const press = (change) => p.say("control", "control", { name: "pause", commandId: "c1", ...change });
  await press();
  assert.equal(p.got[0].commandReceipt.code, "player_not_ready");
  p.group.update({ contentId: "m1", sessionId: "s1", title: "Movie" });
  await press({ commandId: "c2" });
  await press({ commandId: "c2" });
  assert.equal(p.got[0].commandReceipt.accepted, true);
  assert.deepEqual(p.done, [["control", "pause"]]);
  await press({ commandId: "c3", sessionId: "s0" });
  assert.equal(p.got[0].commandReceipt.code, "command_failed");
});

test("a flood of commands is cut off", async (t) => {
  const p = await phone(t);
  p.group.update({ contentId: "m1", title: "Movie" });
  for (let i = 0; i < 60; i++) p.channel.emit("data", encode({ type: "control", v: 2, control: { name: "pause", commandId: `f${i}` } }));
  await settle();
  assert.ok(p.done.length >= 40 && p.done.length < 45);
  assert.equal(p.got.at(-1).commandReceipt.code, "rate_limited");
});

test("a phone that connects again replaces its older connection", async (t) => {
  const p = await phone(t);
  const second = Object.assign(new EventEmitter(), { closed: false, write() {}, end() {} });
  await p.group.add(second);
  second.emit("data", encode({ type: "hello", v: 2, hello: { role: "phone", deviceId: "ph", supportedVersions: [2], serverIdentity: "sid" } }));
  await settle();
  assert.equal(p.channel.closed, true);
  assert.equal(p.group.all.size, 1);
});

test("Zephyr answers questions about its own service only", () => {
  const service = { type: "_silocast._tcp", instance: "Zephyr", host: "zephyr-1", port: 5, txt: { v: "2" } };
  const answer = answerTo([{ name: "_silocast._tcp.local", type: "PTR" }], service, "192.168.1.9");
  assert.equal(answer.answers[0].data, "Zephyr._silocast._tcp.local");
  assert.deepEqual(answer.additionals.map((r) => r.type), ["SRV", "TXT", "A"]);
  assert.equal(answerTo([{ name: "ZEPHYR-1.local", type: "A" }], service, "192.168.1.9").answers[0].data, "192.168.1.9");
  assert.equal(answerTo([{ name: "_airplay._tcp.local", type: "PTR" }], service, "192.168.1.9"), null);
});

// ── TLS ─────────────────────────────────────────────────────────────────────

/** One side of a socket pair in memory. */
class Wire extends EventEmitter {
  writable = true;
  sent = [];
  write(data) {
    this.sent.push(data);
    return true;
  }
  end() {}
  destroy() {}
  destroySoon() {
    this.writable = false;
  }
}
const u16 = (n) => Buffer.from([n >> 8, n & 255]);
const record = (type, body) => Buffer.concat([Buffer.from([type, 3, 3]), u16(body.length), body]);
const message = (type, body) => Buffer.concat([Buffer.from([type, 0]), u16(body.length), body]);
function clientHello({ version = 0x0303, suite = 0x00a8 } = {}) {
  return message(1, Buffer.concat([u16(version), crypto.randomBytes(32), Buffer.from([0]), u16(4), u16(suite), u16(0xff), Buffer.from([1, 0])]));
}
function session(t) {
  const wire = new Wire();
  const tls = new PskTlsSession(wire, { identity: "silo-cast", key: "k" });
  t.after(() => tls.destroy());
  const closed = new Promise((resolve) => tls.on("close", resolve));
  return { wire, tls, closed };
}

test("the secure channel starts, also when the greeting comes in pieces", (t) => {
  const { wire } = session(t);
  for (const byte of record(22, clientHello())) wire.emit("data", Buffer.from([byte]));
  assert.equal(wire.sent.length, 2);
  assert.equal(wire.sent[0][5], 2); // ServerHello
  assert.equal(wire.sent[1][5], 14); // ServerHelloDone
});

test("the secure channel turns down what it can't do", async (t) => {
  for (const [bytes, reason] of [
    [record(22, clientHello({ suite: 0x002f })), /cipher/],
    [record(22, clientHello({ version: 0x0302 })), /1\.2/],
    [Buffer.from("GET / HTTP/1.1\r\n\r\n"), /TLS record/],
    [record(23, Buffer.from("data")), /unexpected/],
    [record(22, message(1, Buffer.alloc(3))), /short/],
  ]) {
    const { wire, tls, closed } = session(t);
    wire.emit("data", bytes);
    assert.match((await closed).message, reason);
    assert.equal(tls.write(Buffer.from("x")), false);
  }
});

test("the secure channel wants the right key", async (t) => {
  const { wire, tls, closed } = session(t);
  let secure = false;
  tls.on("secure", () => (secure = true));
  const identity = Buffer.from("silo-cast");
  wire.emit("data", record(22, clientHello()));
  wire.emit("data", record(22, message(16, Buffer.concat([u16(identity.length), identity]))));
  wire.emit("data", record(20, Buffer.from([1])));
  wire.emit("data", record(22, crypto.randomBytes(40)));
  assert.match((await closed).message, /altered/);
  assert.equal(secure, false);
});
