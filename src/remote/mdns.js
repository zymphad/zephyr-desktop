// Announces Zephyr on the home network (mDNS / DNS-SD), the way Silo's TV apps
// do, so that the phone finds it.
"use strict";

const net = require("node:net");
const os = require("node:os");
const multicastDns = require("multicast-dns");

const PORT = 5353;
const TTL = 120;
const SERVICES = "_services._dns-sd._udp.local";

/** The IPv4 addresses that other devices can reach this computer at. */
function addresses() {
  return Object.values(os.networkInterfaces()).flat().filter((a) => a.family === "IPv4" && !a.internal).map((a) => a.address);
}

function onNetworkOf(address, other) {
  const own = Object.values(os.networkInterfaces()).flat().find((a) => a.address === address);
  if (!own?.cidr) return false;
  const network = new net.BlockList();
  network.addSubnet(address, Number(own.cidr.split("/")[1]));
  return network.check(other);
}

const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

/** The records that describe the service at one address. */
function recordsFor({ type, instance, host, port, txt }, address, ttl = TTL) {
  const service = `${type}.local`;
  const name = `${instance}.${service}`;
  const target = `${host}.local`;
  return {
    pointer: { name: service, type: "PTR", ttl, data: name },
    location: { name, type: "SRV", ttl, flush: true, data: { port, target, priority: 0, weight: 0 } },
    text: { name, type: "TXT", ttl, flush: true, data: Object.entries(txt).map(([key, value]) => `${key}=${value}`) },
    address: { name: target, type: "A", ttl, flush: true, data: address },
  };
}

/** What to say to a query, or null when it isn't about the service. */
function answerTo(questions, service, address) {
  const { pointer, location, text, address: host } = recordsFor(service, address);
  const answers = new Set();
  for (const { name, type } of questions) {
    const wants = (record) => same(name, record.name) && (type === record.type || type === "ANY");
    if (same(name, SERVICES) && (type === "PTR" || type === "ANY")) {
      answers.add({ name: SERVICES, type: "PTR", ttl: TTL, data: pointer.name });
    }
    for (const record of [pointer, location, text, host]) if (wants(record)) answers.add(record);
  }
  if (!answers.size) return null;
  const additionals = answers.has(pointer) || answers.has(location) ? [location, text, host].filter((r) => !answers.has(r)) : [];
  return { answers: [...answers], additionals };
}

class Advertiser {
  constructor() {
    this.sockets = new Map(); // one per address, so that each network hears the address that works there
    this.service = null;
    this.timer = null;
  }

  /** Announces `service`, or its new description. */
  announce(service) {
    this.service = service;
    this.refresh();
    for (const [address, socket] of this.sockets) this.tell(socket, address);
    this.timer ??= setInterval(() => this.refresh(), 10_000); // networks come and go
  }

  stop() {
    clearInterval(this.timer);
    this.timer = null;
    for (const address of [...this.sockets.keys()]) this.close(address, true);
    this.service = null;
  }

  refresh() {
    const now = new Set(addresses());
    for (const address of [...this.sockets.keys()]) if (!now.has(address)) this.close(address);
    for (const address of now) if (!this.sockets.has(address)) this.open(address);
  }

  open(address) {
    // Bound to every address: on Linux a socket bound to one hears no multicast.
    const socket = multicastDns({ interface: address, bind: "0.0.0.0", reuseAddr: true });
    this.sockets.set(address, socket);
    const failed = (err) => {
      console.warn(`[zephyr] couldn't announce the remote control on ${address}:`, err.message);
      this.close(address);
    };
    socket.on("error", failed);
    socket.on("warning", () => {}); // malformed packets of other devices
    socket.on("query", (query, from) => {
      if (!this.service) return;
      const answer = answerTo(query.questions, this.service, address);
      if (!answer) return;
      if (from.port === PORT) return socket.respond(answer);
      // A simple resolver, which only hears replies sent to itself. Linux gives
      // each socket the queries of every network; this one answers for its own.
      if (!onNetworkOf(address, from.address)) return;
      const plain = (records) => records.map((r) => ({ ...r, flush: false, ttl: Math.min(r.ttl, 10) }));
      socket.respond({ id: query.id, questions: query.questions, answers: plain(answer.answers), additionals: plain(answer.additionals) }, from);
    });
    socket.on("ready", () => {
      this.tell(socket, address);
      setTimeout(() => this.sockets.get(address) === socket && this.tell(socket, address), 1000);
    });
  }

  tell(socket, address) {
    if (this.service) socket.respond({ answers: Object.values(recordsFor(this.service, address)) });
  }

  close(address, goodbye = false) {
    const socket = this.sockets.get(address);
    if (!socket) return;
    this.sockets.delete(address);
    const destroy = () => socket.destroy();
    if (goodbye && this.service) socket.respond({ answers: [recordsFor(this.service, address, 0).pointer] }, destroy);
    else destroy();
  }
}

module.exports = { Advertiser, answerTo };
