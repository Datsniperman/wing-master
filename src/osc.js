'use strict';

/**
 * Minimal OSC 1.0 implementation for the Behringer WING.
 * The WING uses plain OSC messages over UDP, no bundles, on port 2223.
 */

const dgram = require('node:dgram');
const os = require('node:os');

function pad4(n) {
  return (n + 3) & ~3;
}

function padBuffer(buf) {
  const len = pad4(buf.length);
  if (len === buf.length) return buf;
  const out = Buffer.alloc(len);
  buf.copy(out);
  return out;
}

function encodeString(str) {
  const raw = Buffer.from(String(str) + '\0', 'utf8');
  return padBuffer(raw);
}

function normalizeArg(arg) {
  if (typeof arg === 'number') return { type: 'f', value: arg };
  if (typeof arg === 'string') return { type: 's', value: arg };
  if (arg && typeof arg === 'object' && typeof arg.type === 'string') {
    return { type: arg.type, value: arg.value };
  }
  throw new TypeError('Bad OSC argument: ' + JSON.stringify(arg));
}

function encodeOsc(address, args = []) {
  if (!address.startsWith('/')) throw new Error('OSC address must start with /');
  const parts = [encodeString(address)];
  let tags = ',';
  const payload = [];
  for (const raw of args) {
    const arg = normalizeArg(raw);
    switch (arg.type) {
      case 'i': {
        tags += 'i';
        const b = Buffer.alloc(4);
        b.writeInt32BE(Number(arg.value) | 0, 0);
        payload.push(b);
        break;
      }
      case 'f': {
        tags += 'f';
        const b = Buffer.alloc(4);
        b.writeFloatBE(Number(arg.value), 0);
        payload.push(b);
        break;
      }
      case 'd': {
        tags += 'd';
        const b = Buffer.alloc(8);
        b.writeDoubleBE(Number(arg.value), 0);
        payload.push(b);
        break;
      }
      case 's': {
        tags += 's';
        payload.push(encodeString(arg.value));
        break;
      }
      case 'b': {
        tags += 'b';
        const data = Buffer.isBuffer(arg.value) ? arg.value : Buffer.from(arg.value);
        const len = Buffer.alloc(4);
        len.writeInt32BE(data.length, 0);
        payload.push(len, padBuffer(data));
        break;
      }
      case 'T':
        tags += 'T';
        break;
      case 'F':
        tags += 'F';
        break;
      case 'N':
        tags += 'N';
        break;
      default:
        throw new Error('Unsupported OSC type: ' + arg.type);
    }
  }
  parts.push(encodeString(tags), ...payload);
  return Buffer.concat(parts);
}

function decodeOsc(buffer) {
  let offset = 0;
  if (!Buffer.isBuffer(buffer)) buffer = Buffer.from(buffer);

  function readString() {
    const end = buffer.indexOf(0, offset);
    if (end < 0) throw new Error('Malformed OSC string');
    const str = buffer.toString('utf8', offset, end);
    offset = pad4(end + 1);
    if (offset > buffer.length) throw new Error('Malformed OSC padding');
    return str;
  }

  const address = readString();
  if (address === '#bundle') throw new Error('OSC bundles are not used by the WING');
  const tagString = readString();
  const types = tagString.startsWith(',') ? tagString.slice(1) : tagString;
  const args = [];

  for (const type of types) {
    switch (type) {
      case 'i':
        args.push({ type, value: buffer.readInt32BE(offset) });
        offset += 4;
        break;
      case 'f':
        args.push({ type, value: buffer.readFloatBE(offset) });
        offset += 4;
        break;
      case 'd':
        args.push({ type, value: buffer.readDoubleBE(offset) });
        offset += 8;
        break;
      case 's':
        args.push({ type, value: readString() });
        break;
      case 'b': {
        const len = buffer.readInt32BE(offset);
        offset += 4;
        args.push({ type, value: buffer.subarray(offset, offset + len) });
        offset = pad4(offset + len);
        break;
      }
      case 'T':
        args.push({ type, value: true });
        break;
      case 'F':
        args.push({ type, value: false });
        break;
      case 'N':
        args.push({ type, value: null });
        break;
      default:
        throw new Error('Unsupported OSC type tag: ' + type);
    }
    if (offset > buffer.length) throw new Error('Truncated OSC message');
  }
  return { address, types, args };
}

class UdpTransport {
  constructor() {
    this.socket = null;
  }

  open(onMessage) {
    return new Promise((resolve, reject) => {
      const socket = dgram.createSocket('udp4');
      this.socket = socket;
      socket.once('error', reject);
      socket.on('message', (msg) => {
        try {
          onMessage(msg);
        } catch (err) {
          // A malformed packet must not kill the socket.
          if (this.onDecodeError) this.onDecodeError(err);
        }
      });
      socket.bind(0, '0.0.0.0', () => {
        socket.removeListener('error', reject);
        socket.on('error', (err) => {
          if (this.onError) this.onError(err);
        });
        resolve(socket.address());
      });
    });
  }

  send(buffer, host, port) {
    if (!this.socket) return Promise.reject(new Error('Socket is not open'));
    return new Promise((resolve, reject) => {
      this.socket.send(buffer, 0, buffer.length, port, host, (err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }

  close() {
    if (!this.socket) return;
    try {
      this.socket.close();
    } catch {
      /* already closed */
    }
    this.socket = null;
  }
}

function parseDiscoveryReply(text, fromIp) {
  // WING,<ip>,<name>,<model>,<serial>,<firmware>
  const parts = String(text).split(',');
  if (parts[0] !== 'WING') return null;
  return {
    ip: parts[1] || fromIp,
    name: parts[2] || 'WING',
    model: parts[3] || '',
    serial: parts[4] || '',
    firmware: parts.slice(5).join(',') || '',
  };
}

async function probeConsole(host, options = {}) {
  const timeoutMs = options.timeoutMs || 800;
  const socket = dgram.createSocket('udp4');
  try {
    await new Promise((resolve, reject) => {
      socket.once('error', reject);
      socket.bind(0, '0.0.0.0', () => {
        socket.removeListener('error', reject);
        resolve();
      });
    });
    socket.setBroadcast(true);
    return await new Promise((resolve) => {
      let done = false;
      const finish = (value) => {
        if (done) return;
        done = true;
        resolve(value);
      };
      socket.on('message', (msg, rinfo) => finish(parseDiscoveryReply(msg.toString('utf8'), rinfo.address)));
      const packet = Buffer.from('WING?', 'ascii');
      socket.send(packet, 0, packet.length, 2222, host, (err) => {
        if (err) finish(null);
      });
      setTimeout(() => finish(null), timeoutMs);
    });
  } finally {
    try {
      socket.close();
    } catch {
      /* ignore */
    }
  }
}

async function discoverConsoles(options = {}) {
  const timeoutMs = options.timeoutMs || 2500;
  const socket = dgram.createSocket('udp4');
  const found = new Map();
  try {
    await new Promise((resolve, reject) => {
      socket.once('error', reject);
      socket.bind(0, '0.0.0.0', () => {
        socket.removeListener('error', reject);
        resolve();
      });
    });
    socket.setBroadcast(true);
    socket.on('message', (msg, rinfo) => {
      const info = parseDiscoveryReply(msg.toString('utf8'), rinfo.address);
      if (info) found.set(info.ip, info);
    });
    const targets = new Set(['255.255.255.255']);
    for (const list of Object.values(os.networkInterfaces())) {
      for (const net of list || []) {
        if (net.family === 'IPv4' && !net.internal && net.netmask) {
          const ip = net.address.split('.').map(Number);
          const mask = net.netmask.split('.').map(Number);
          const bcast = ip.map((v, i) => (v & mask[i]) | (~mask[i] & 255)).join('.');
          targets.add(bcast);
        }
      }
    }
    const packet = Buffer.from('WING?', 'ascii');
    for (const ip of targets) {
      try {
        socket.send(packet, 0, packet.length, 2222, ip);
      } catch {
        /* broadcast may fail on some adapters */
      }
    }
    await new Promise((resolve) => setTimeout(resolve, timeoutMs));
    return [...found.values()];
  } finally {
    try {
      socket.close();
    } catch {
      /* ignore */
    }
  }
}

const ACK_ADDRESSES = new Set(['/*', '*']);

class WingLink {
  constructor(options = {}) {
    this.host = options.host;
    this.port = options.port || 2223;
    this.timeoutMs = options.timeoutMs || 1600;
    this.transport = new UdpTransport();
    this.pending = new Map();
    this.requestChains = new Map();
    this.ackWaiter = null;
    this.ackChain = Promise.resolve();
    this.stats = { sent: 0, received: 0, lastReplyAt: 0, lastLatencyMs: null };
    this.closed = false;
  }

  async connect(host, port) {
    if (host) this.host = host;
    if (port) this.port = port;
    if (!this.host) throw new Error('No console IP address');
    await this.transport.open((msg) => this._onMessage(msg));
    this.closed = false;
    return { host: this.host, port: this.port };
  }

  _onMessage(msg) {
    let decoded;
    try {
      decoded = decodeOsc(msg);
    } catch {
      return;
    }
    this.stats.received += 1;
    this.stats.lastReplyAt = Date.now();
    const address = decoded.address;
    if (ACK_ADDRESSES.has(address)) {
      const waiter = this.ackWaiter;
      this.ackWaiter = null;
      if (waiter) {
        clearTimeout(waiter.timer);
        const text = decoded.args[0]?.value;
        if (typeof text === 'string' && !/^OK/i.test(text)) waiter.reject(new Error(String(text)));
        else waiter.resolve(decoded.args);
      }
      return;
    }
    const waiter = this.pending.get(address);
    if (waiter) {
      this.pending.delete(address);
      clearTimeout(waiter.timer);
      waiter.resolve(decoded);
    }
    if (this.onMessage) this.onMessage(decoded);
  }

  send(address, args = []) {
    if (this.closed || !this.transport.socket) return Promise.reject(new Error('Not connected'));
    this.stats.sent += 1;
    return this.transport.send(encodeOsc(address, args), this.host, this.port);
  }

  _requestOnce(address, args, timeoutMs) {
    return new Promise((resolve, reject) => {
      if (this.closed) return reject(new Error('Not connected'));
      const timer = setTimeout(() => {
        this.pending.delete(address);
        reject(new Error('No reply from WING for ' + address));
      }, timeoutMs);
      this.pending.set(address, { resolve, reject, timer });
      const started = Date.now();
      this.send(address, args)
        .then(() => {
          this.stats.lastLatencyMs = Date.now() - started;
        })
        .catch((err) => {
          clearTimeout(timer);
          this.pending.delete(address);
          reject(err);
        });
    });
  }

  request(address, args = [], options = {}) {
    const key = address;
    const previous = this.requestChains.get(key) || Promise.resolve();
    const task = previous.catch(() => {}).then(() => this._requestOnce(address, args, options.timeoutMs || this.timeoutMs));
    this.requestChains.set(key, task.catch(() => {}));
    return task;
  }

  async get(address, options = {}) {
    return this.request(address, [], options);
  }

  async getNumber(address, options = {}) {
    const reply = await this.get(address, options);
    const last = reply.args[reply.args.length - 1];
    if (!last) return null;
    if (typeof last.value === 'number' && last.type !== 'i') return last.value;
    if (last.type === 'i') return last.value;
    const text = String(last.value);
    if (text === '-oo') return -144;
    const n = Number.parseFloat(text);
    return Number.isFinite(n) ? n : null;
  }

  async getString(address, options = {}) {
    const reply = await this.get(address, options);
    return reply.args.length ? reply.args[0].value : null;
  }

  async dump(base, options = {}) {
    const reply = await this.request(base, [{ type: 's', value: '*' }], {
      timeoutMs: options.timeoutMs || 2600,
    });
    const text = reply.args.find((a) => typeof a.value === 'string');
    if (!text) throw new Error('Empty dump for ' + base);
    return text.value;
  }

  async describe(base, options = {}) {
    return this.request(base, [{ type: 's', value: options.withValues ? '#' : '?' }], {
      timeoutMs: options.timeoutMs || 2600,
    });
  }

  set(address, arg) {
    return this.send(address, [arg]);
  }

  bulk(base, assignments, options = {}) {
    const payload = assignments
      .map((a) => `${a.key}=${formatBulkValue(a.value, a.type)}`)
      .join(',');
    if (!payload) return Promise.resolve();
    if (!options.ack) {
      return this.send(base, [{ type: 's', value: payload }]);
    }
    const run = async () => {
      const waiter = new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          if (this.ackWaiter && this.ackWaiter.reject === reject) this.ackWaiter = null;
          reject(new Error('No acknowledgement from WING'));
        }, options.timeoutMs || 2600);
        this.ackWaiter = { resolve, reject, timer };
      });
      try {
        await this.send(base, [{ type: 's', value: payload }]);
        return await waiter;
      } catch (err) {
        if (this.ackWaiter && this.ackWaiter.timer) clearTimeout(this.ackWaiter.timer);
        this.ackWaiter = null;
        throw err;
      }
    };
    const task = this.ackChain.then(run, run);
    this.ackChain = task.catch(() => {});
    return task;
  }

  close() {
    this.closed = true;
    for (const waiter of this.pending.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error('Connection closed'));
    }
    this.pending.clear();
    if (this.ackWaiter) {
      clearTimeout(this.ackWaiter.timer);
      this.ackWaiter.reject(new Error('Connection closed'));
      this.ackWaiter = null;
    }
    this.transport.close();
  }
}

function formatNumber(value, type) {
  if (type === 'i') return String(Math.round(Number(value)));
  if (!Number.isFinite(Number(value))) return '0';
  const rounded = Math.round(Number(value) * 1000) / 1000;
  return String(rounded);
}

function formatBulkValue(value, type) {
  if (type === 's') {
    const text = String(value).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
    return `'${text}'`;
  }
  return formatNumber(value, type);
}

module.exports = {
  encodeOsc,
  decodeOsc,
  discoverConsoles,
  probeConsole,
  parseDiscoveryReply,
  WingLink,
  formatBulkValue,
};
