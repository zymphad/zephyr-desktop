// The encrypted channel between Silo's phone app and Zephyr.
//
// Silo's remote control uses TLS with a fixed key that every Silo app knows, so
// the encryption keeps casual listeners out but proves nothing about the other
// side. Electron's own TLS (BoringSSL) lacks the cipher that the phones offer
// for it, TLS_PSK_WITH_AES_128_GCM_SHA256. This is the server side of TLS 1.2
// (RFC 5246, 4279, 5487) with that one cipher. Don't use it for anything else.
"use strict";

const { EventEmitter } = require("node:events");
const crypto = require("node:crypto");

const VERSION = 0x0303;
const SUITE = 0x00a8; // TLS_PSK_WITH_AES_128_GCM_SHA256
const RENEGOTIATION_SCSV = 0x00ff;
const EXTENSION = { extendedMasterSecret: 23, supportedVersions: 43, renegotiationInfo: 0xff01 };
const RECORD = { changeCipherSpec: 20, alert: 21, handshake: 22, data: 23 };
const HANDSHAKE = { clientHello: 1, serverHello: 2, serverHelloDone: 14, clientKeyExchange: 16, finished: 20 };
const ALERT = { closeNotify: 0, unexpectedMessage: 10, badRecordMac: 20, handshakeFailure: 40, decodeError: 50, decryptError: 51, protocolVersion: 70, internalError: 80 };
const MAX_PLAINTEXT = 16384;
const MAX_RECORD = MAX_PLAINTEXT + 256;
const MAX_HANDSHAKE = 32768;
const HANDSHAKE_TIMEOUT_MS = 10_000;

class TlsError extends Error {
  constructor(message, alert) {
    super(message);
    this.alert = alert;
  }
}

const u16 = (n) => Buffer.from([n >> 8, n & 255]);
const vector16 = (data) => Buffer.concat([u16(data.length), data]);

/** The TLS 1.2 pseudorandom function with SHA-256. */
function prf(secret, label, seed, length) {
  const full = Buffer.concat([Buffer.from(label, "ascii"), seed]);
  const hmac = (data) => crypto.createHmac("sha256", secret).update(data).digest();
  const out = [];
  for (let a = hmac(full), size = 0; size < length; size += 32, a = hmac(a)) out.push(hmac(Buffer.concat([a, full])));
  return Buffer.concat(out).subarray(0, length);
}

/** Reads fields from a message, and refuses to read past its end. */
class Reader {
  constructor(data) {
    this.data = data;
    this.at = 0;
  }
  bytes(length) {
    if (this.at + length > this.data.length) throw new TlsError("message too short", ALERT.decodeError);
    this.at += length;
    return this.data.subarray(this.at - length, this.at);
  }
  number(size) {
    return this.bytes(size).readUIntBE(0, size);
  }
  vector(size) {
    return this.bytes(this.number(size));
  }
  get done() {
    return this.at === this.data.length;
  }
}

function readClientHello(body) {
  const r = new Reader(body);
  const hello = { version: r.number(2), random: r.bytes(32), extensions: new Map(), suites: new Set() };
  r.vector(1); // session id: sessions aren't resumed
  for (const s = new Reader(r.vector(2)); !s.done; ) hello.suites.add(s.number(2));
  r.vector(1); // compression methods
  if (!r.done) for (const e = new Reader(r.vector(2)); !e.done; ) hello.extensions.set(e.number(2), e.vector(2));
  const versions = hello.extensions.get(EXTENSION.supportedVersions);
  if (versions) {
    const v = new Reader(new Reader(versions).vector(1));
    hello.version = 0;
    while (!v.done) if (v.number(2) === VERSION) hello.version = VERSION;
  }
  return hello;
}

/** AES-128-GCM for one direction. */
class RecordCipher {
  constructor(key, salt) {
    this.key = key;
    this.salt = salt;
    this.sequence = 0n;
  }
  header(type, length) {
    const aad = Buffer.alloc(13);
    aad.writeBigUInt64BE(this.sequence++, 0);
    aad[8] = type;
    aad.writeUInt16BE(VERSION, 9);
    aad.writeUInt16BE(length, 11);
    return aad;
  }
  seal(type, data) {
    const aad = this.header(type, data.length);
    const nonce = aad.subarray(0, 8); // the record number: never used twice
    const cipher = crypto.createCipheriv("aes-128-gcm", this.key, Buffer.concat([this.salt, nonce]));
    cipher.setAAD(aad);
    return Buffer.concat([nonce, cipher.update(data), cipher.final(), cipher.getAuthTag()]);
  }
  open(type, data) {
    if (data.length < 24) throw new TlsError("record too short", ALERT.badRecordMac);
    const aad = this.header(type, data.length - 24);
    const decipher = crypto.createDecipheriv("aes-128-gcm", this.key, Buffer.concat([this.salt, data.subarray(0, 8)]), { authTagLength: 16 });
    decipher.setAAD(aad);
    decipher.setAuthTag(data.subarray(-16));
    try {
      return Buffer.concat([decipher.update(data.subarray(8, -16)), decipher.final()]);
    } catch {
      throw new TlsError("record was altered", ALERT.badRecordMac);
    }
  }
}

/** Events: "secure", "data" (Buffer) and "close" (Error or undefined), once. */
class PskTlsSession extends EventEmitter {
  constructor(socket, { identity, key }) {
    super();
    this.socket = socket;
    this.identity = Buffer.from(identity);
    this.psk = Buffer.from(key);
    this.step = "clientHello";
    this.received = Buffer.alloc(0);
    this.messages = Buffer.alloc(0);
    this.transcript = [];
    this.reading = null;
    this.writing = null;
    this.closed = false;
    this.timer = setTimeout(() => this.fail(new TlsError("handshake timed out", ALERT.handshakeFailure)), HANDSHAKE_TIMEOUT_MS);
    socket.on("data", (data) => this.receive(data));
    socket.on("error", (err) => this.finish(err));
    socket.on("close", () => this.finish());
  }

  write(data) {
    if (this.closed || this.step !== "open") return false;
    let drained = true;
    for (let at = 0; at < data.length; at += MAX_PLAINTEXT) {
      drained = this.record(RECORD.data, data.subarray(at, at + MAX_PLAINTEXT));
    }
    return drained;
  }

  /** Sends what is written so far, says goodbye and hangs up. */
  end() {
    if (this.closed) return;
    this.alert(1, ALERT.closeNotify);
    this.socket.end();
    this.finish();
    setTimeout(() => this.socket.destroy(), 1000).unref();
  }

  destroy() {
    this.finish();
    this.socket.destroy();
  }

  // ── Records ───────────────────────────────────────────────────────────────

  record(type, data) {
    const body = this.writing ? this.writing.seal(type, data) : data;
    return this.socket.write(Buffer.concat([Buffer.from([type]), u16(VERSION), vector16(body)]));
  }

  alert(level, code) {
    if (this.socket.writable) this.record(RECORD.alert, Buffer.from([level, code]));
  }

  receive(data) {
    if (this.closed) return;
    this.received = this.received.length ? Buffer.concat([this.received, data]) : data;
    try {
      while (!this.closed && this.received.length >= 5) {
        const type = this.received[0];
        const length = this.received.readUInt16BE(3);
        if (this.received[1] !== 3 || length > MAX_RECORD) throw new TlsError("not a TLS record", ALERT.decodeError);
        if (this.received.length < 5 + length) return;
        const body = this.received.subarray(5, 5 + length);
        this.received = this.received.subarray(5 + length);
        this.onRecord(type, this.reading ? this.reading.open(type, body) : body);
      }
    } catch (err) {
      this.fail(err);
    }
  }

  onRecord(type, body) {
    if (type === RECORD.alert) {
      if (body.length < 2) throw new TlsError("bad alert", ALERT.decodeError);
      if (body[1] === ALERT.closeNotify) return this.end();
      if (body[0] === 2) throw new TlsError(`the other side reported TLS alert ${body[1]}`);
    } else if (type === RECORD.changeCipherSpec && this.step === "changeCipherSpec") {
      this.reading = this.nextReading;
      this.step = "finished";
    } else if (type === RECORD.handshake && ["clientHello", "clientKeyExchange", "finished"].includes(this.step)) {
      this.messages = Buffer.concat([this.messages, body]);
      this.readHandshake();
    } else if (type === RECORD.data && this.step === "open") {
      if (body.length) this.emit("data", body);
    } else {
      throw new TlsError(`unexpected record ${type}`, ALERT.unexpectedMessage);
    }
  }

  // ── Handshake ─────────────────────────────────────────────────────────────

  readHandshake() {
    while (!this.closed && this.messages.length >= 4) {
      const length = this.messages.readUIntBE(1, 3);
      if (length > MAX_HANDSHAKE) throw new TlsError("handshake message too long", ALERT.decodeError);
      if (this.messages.length < 4 + length) return;
      const message = this.messages.subarray(0, 4 + length);
      this.messages = this.messages.subarray(4 + length);
      if (HANDSHAKE[this.step] !== message[0]) throw new TlsError(`unexpected handshake message ${message[0]}`, ALERT.unexpectedMessage);
      this[this.step](message.subarray(4), message);
    }
  }

  send(type, body) {
    const message = Buffer.concat([Buffer.from([type, 0]), vector16(body)]);
    this.transcript.push(message);
    this.record(RECORD.handshake, message);
  }

  hash() {
    return crypto.createHash("sha256").update(Buffer.concat(this.transcript)).digest();
  }

  clientHello(body, message) {
    const hello = readClientHello(body);
    if (hello.version < VERSION) throw new TlsError("TLS 1.2 isn't offered", ALERT.protocolVersion);
    if (!hello.suites.has(SUITE)) throw new TlsError("no cipher in common", ALERT.handshakeFailure);
    this.transcript.push(message);
    this.clientRandom = Buffer.from(hello.random);
    this.serverRandom = crypto.randomBytes(32);
    this.extendedSecret = hello.extensions.has(EXTENSION.extendedMasterSecret);
    const extensions = [];
    if (this.extendedSecret) extensions.push(u16(EXTENSION.extendedMasterSecret), u16(0));
    if (hello.suites.has(RENEGOTIATION_SCSV) || hello.extensions.has(EXTENSION.renegotiationInfo)) {
      extensions.push(u16(EXTENSION.renegotiationInfo), vector16(Buffer.from([0])));
    }
    this.send(HANDSHAKE.serverHello, Buffer.concat([
      u16(VERSION), this.serverRandom, Buffer.from([0]), u16(SUITE), Buffer.from([0]),
      ...(extensions.length ? [vector16(Buffer.concat(extensions))] : []),
    ]));
    this.send(HANDSHAKE.serverHelloDone, Buffer.alloc(0));
    this.step = "clientKeyExchange";
  }

  clientKeyExchange(body, message) {
    if (!new Reader(body).vector(2).equals(this.identity)) throw new TlsError("unknown key", ALERT.decryptError);
    this.transcript.push(message);
    const premaster = Buffer.concat([vector16(Buffer.alloc(this.psk.length)), vector16(this.psk)]);
    this.master = this.extendedSecret
      ? prf(premaster, "extended master secret", this.hash(), 48)
      : prf(premaster, "master secret", Buffer.concat([this.clientRandom, this.serverRandom]), 48);
    const keys = new Reader(prf(this.master, "key expansion", Buffer.concat([this.serverRandom, this.clientRandom]), 40));
    const [clientKey, serverKey, clientSalt, serverSalt] = [16, 16, 4, 4].map((n) => keys.bytes(n));
    this.nextReading = new RecordCipher(clientKey, clientSalt);
    this.nextWriting = new RecordCipher(serverKey, serverSalt);
    this.step = "changeCipherSpec";
  }

  finished(body, message) {
    const expected = prf(this.master, "client finished", this.hash(), 12);
    if (body.length !== 12 || !crypto.timingSafeEqual(body, expected)) throw new TlsError("handshake was altered", ALERT.decryptError);
    this.transcript.push(message);
    const answer = prf(this.master, "server finished", this.hash(), 12);
    this.record(RECORD.changeCipherSpec, Buffer.from([1]));
    this.writing = this.nextWriting;
    this.send(HANDSHAKE.finished, answer);
    this.transcript = [];
    this.master = null;
    clearTimeout(this.timer);
    this.step = "open";
    this.emit("secure");
  }

  // ── Ending ────────────────────────────────────────────────────────────────

  fail(err) {
    if (this.closed) return;
    // Without an alert it was the other side that gave up.
    if (err.alert !== undefined || !(err instanceof TlsError)) this.alert(2, err.alert ?? ALERT.internalError);
    this.finish(err);
    this.socket.destroySoon();
  }

  finish(err) {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.timer);
    this.emit("close", err);
  }
}

module.exports = { PskTlsSession };
