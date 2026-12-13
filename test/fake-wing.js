'use strict';

const dgram = require('node:dgram');
const { encodeOsc, decodeOsc } = require('../src/osc');

function fmtValue(value) {
  if (typeof value === 'number') {
    if (value <= -143.9) return '-oo';
    return String(Math.round(value * 1000) / 1000);
  }
  return String(value);
}

function unquote(text) {
  const value = String(text).trim();
  if (value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).replace(/\\'/g, "'").replace(/\\\\/g, '\\');
  }
  return value;
}

function parseValue(text) {
  const value = unquote(text);
  if (value === '-oo' || value === '-inf') return -144;
  if (/^-?\d+(\.\d+)?$/.test(value)) return Number(value);
  return value;
}

function splitAssignments(payload) {
  const out = [];
  let current = '';
  let quoted = false;
  for (let i = 0; i < payload.length; i += 1) {
    const char = payload[i];
    if (char === "'" && payload[i - 1] !== '\\') quoted = !quoted;
    if (char === ',' && !quoted) {
      out.push(current);
      current = '';
    } else {
      current += char;
    }
  }
  if (current) out.push(current);
  return out;
}

class FakeWing {
  constructor() {
    this.socket = null;
    this.port = 0;
    this.state = new Map();
    this.writes = [];
    this.scenes = [];
    this.activeIdx = 1;
    this.show = 'TEST';
    this.pendingIdx = 1;
    this._init();
  }

  _init() {
    this.state.set('/$syscfg/$cnsmdl', 'ngc-full');
    this.state.set('/$ctl/OSC/ronly', 0);
    this.state.set('/$ctl/lib/$actshow', this.show);
    for (let i = 1; i <= 40; i += 1) {
      this.state.set(`/ch/${i}/name`, `Ch ${i}`);
      this.state.set(`/ch/${i}/fdr`, -6);
      this.state.set(`/ch/${i}/mute`, 0);
      this.state.set(`/ch/${i}/pan`, 0);
      for (let bus = 1; bus <= 16; bus += 1) {
        this.state.set(`/ch/${i}/send/${bus}/lvl`, -10);
        this.state.set(`/ch/${i}/send/${bus}/on`, 1);
        this.state.set(`/ch/${i}/send/${bus}/mode`, 'PRE');
      }
    }
    for (let i = 1; i <= 8; i += 1) {
      this.state.set(`/aux/${i}/name`, `Aux ${i}`);
      this.state.set(`/aux/${i}/fdr`, -6);
      this.state.set(`/aux/${i}/mute`, 0);
      this.state.set(`/aux/${i}/pan`, 0);
      for (let bus = 1; bus <= 16; bus += 1) {
        this.state.set(`/aux/${i}/send/${bus}/lvl`, -10);
        this.state.set(`/aux/${i}/send/${bus}/on`, 1);
        this.state.set(`/aux/${i}/send/${bus}/mode`, 'PRE');
      }
    }
    for (let i = 1; i <= 16; i += 1) {
      this.state.set(`/bus/${i}/name`, `Bus ${i}`);
      this.state.set(`/bus/${i}/fdr`, -3);
      this.state.set(`/bus/${i}/mute`, 0);
      this.state.set(`/bus/${i}/pan`, 0);
    }
    for (let i = 1; i <= 4; i += 1) {
      this.state.set(`/main/${i}/name`, `Main ${i}`);
      this.state.set(`/main/${i}/fdr`, 0);
      this.state.set(`/main/${i}/mute`, 0);
      this.state.set(`/main/${i}/pan`, 0);
    }
    for (let i = 1; i <= 8; i += 1) {
      this.state.set(`/mtx/${i}/name`, `Mtx ${i}`);
      this.state.set(`/mtx/${i}/fdr`, -6);
      this.state.set(`/mtx/${i}/mute`, 0);
      this.state.set(`/mtx/${i}/pan`, 0);
    }
    for (let i = 1; i <= 16; i += 1) {
      this.state.set(`/dca/${i}/name`, `DCA ${i}`);
      this.state.set(`/dca/${i}/fdr`, -6);
      this.state.set(`/dca/${i}/mute`, 0);
    }
  }

  async listen(port = 0) {
    this.socket = dgram.createSocket('udp4');
    await new Promise((resolve, reject) => {
      this.socket.once('error', reject);
      this.socket.bind(port, '127.0.0.1', () => {
        this.socket.removeListener('error', reject);
        resolve();
      });
    });
    this.port = this.socket.address().port;
    this.socket.on('message', (buf, rinfo) => {
      try {
        this._onMessage(buf, rinfo);
      } catch (err) {
        console.error('fake wing error', err);
      }
    });
    return this.port;
  }

  close() {
    if (!this.socket) return;
    try {
      this.socket.close();
    } catch {
      /* ignore */
    }
    this.socket = null;
  }

  setPath(path, value) {
    this.state.set(path, value);
  }

  getPath(path) {
    return this.state.get(path);
  }

  addScene(name, tag, patches) {
    this.scenes.push({ name, tag, patches: patches || {} });
  }

  applyScene(index) {
    const scene = this.scenes[index - 1];
    if (!scene) return;
    for (const [path, value] of Object.entries(scene.patches)) this.state.set(path, value);
    this.activeIdx = index;
  }

  _onMessage(buffer, rinfo) {
    const msg = decodeOsc(buffer);
    const { address, args } = msg;

    if (address === '/') {
      if (args.length === 1 && args[0].type === 's') {
        this._applyBulk('/', args[0].value);
        this._ack(rinfo);
      }
      return;
    }

    if (address === '/$ctl/lib/$scenes' && args.length === 1 && args[0].type === 's' && args[0].value === '?') {
      const names = this.scenes.length ? this.scenes.map((scene) => scene.name) : ['Scene 1'];
      this._reply(address, names.map((name) => ({ type: 's', value: name })), rinfo);
      return;
    }

    if (address === '/$ctl/lib' && args.length === 1 && args[0].type === 's') {
      this._applyBulk(address, args[0].value);
      this._ack(rinfo);
      return;
    }

    if (
      /^\/(ch|aux|bus|main|mtx|dca)\/\d+$/.test(address) &&
      args.length === 1 &&
      args[0].type === 's' &&
      args[0].value !== '*' &&
      args[0].value !== '?'
    ) {
      this._applyBulk(address, args[0].value);
      this._ack(rinfo);
      return;
    }

    if (args.length === 1 && args[0].type === 's' && args[0].value === '*') {
      this._reply(address, [{ type: 's', value: this._dump(address) }], rinfo);
      return;
    }

    if (args.length === 1 && args[0].type === 's' && args[0].value === '?') {
      this._reply(address, [{ type: 's', value: '?' }], rinfo);
      return;
    }

    if (args.length === 0) {
      this._replyValue(address, rinfo);
      return;
    }

    if (args.length >= 1) {
      this._setPath(address, args[0].value, true);
    }
  }

  _applyBulk(base, payload) {
    let action = null;
    let index = null;
    for (const part of splitAssignments(payload)) {
      const eq = part.indexOf('=');
      if (eq < 0) continue;
      const key = part.slice(0, eq).trim().replace(/^\.+/, '');
      const value = parseValue(part.slice(eq + 1));
      if (base === '/$ctl/lib' && key === '$actionidx') {
        index = Number(value);
        this.pendingIdx = index;
        continue;
      }
      if (base === '/$ctl/lib' && key === '$action') {
        action = String(value);
        continue;
      }
      const path = base === '/' ? `/${key.replace(/\./g, '/')}` : `${base}/${key.replace(/\./g, '/')}`;
      this._setPath(path, value, true);
    }
    if (action) {
      this._doAction(action, index === null ? this.pendingIdx : index);
    }
  }

  _doAction(action, index) {
    if (action === 'GO') {
      this.applyScene(Number(index));
    } else if (action === 'GOTAG') {
      const found = this.scenes.findIndex((scene) => Number(scene.tag) === Number(index));
      if (found >= 0) this.applyScene(found + 1);
    } else if (action === 'NEXT' || action === 'GONEXT') {
      this.applyScene(Math.min(this.scenes.length, this.activeIdx + 1));
    } else if (action === 'PREV' || action === 'GOPREV') {
      this.applyScene(Math.max(1, this.activeIdx - 1));
    }
  }

  _setPath(path, value, record) {
    this.state.set(path, value);
    if (record) this.writes.push({ path, value });
  }

  _dump(base) {
    const prefix = base.endsWith('/') ? base : `${base}/`;
    const parts = [];
    for (const [path, value] of this.state.entries()) {
      if (!path.startsWith(prefix)) continue;
      const rel = path.slice(prefix.length).replace(/\//g, '.');
      parts.push(`${rel}=${fmtValue(value)}`);
    }
    return parts.join(',');
  }

  _replyValue(address, rinfo) {
    if (address === '/$ctl/lib/$active') {
      const scene = this.scenes[this.activeIdx - 1];
      this._reply(address, [{ type: 's', value: scene ? scene.name : 'Scene 1' }], rinfo);
      return;
    }
    if (address === '/$ctl/lib/$actidx' || address === '/$ctl/lib/$activeid') {
      const scene = this.scenes[this.activeIdx - 1];
      const value = address.endsWith('$activeid') ? (scene?.tag ?? 0) : this.activeIdx;
      this._reply(
        address,
        [
          { type: 's', value: String(value) },
          { type: 'f', value: 0.5 },
          { type: 'i', value: value },
        ],
        rinfo,
      );
      return;
    }
    if (address === '/$ctl/lib/$actshow') {
      this._reply(address, [{ type: 's', value: this.show }], rinfo);
      return;
    }
    const value = this.state.get(address);
    if (value === undefined) {
      this._reply(address, [{ type: 's', value: '' }], rinfo);
      return;
    }
    if (typeof value === 'string') {
      this._reply(address, [{ type: 's', value }], rinfo);
      return;
    }
    const isInt = /(mute|on|solo|led|clink|srcauto|altsrc|ronly)$/.test(address);
    if (isInt) {
      this._reply(
        address,
        [
          { type: 's', value: String(value) },
          { type: 'f', value: 0.5 },
          { type: 'i', value: Number(value) | 0 },
        ],
        rinfo,
      );
      return;
    }
    const ascii = Number(value) <= -143.9 ? '-oo' : String(Math.round(Number(value) * 1000) / 1000);
    this._reply(
      address,
      [
        { type: 's', value: ascii },
        { type: 'f', value: 0.5 },
        { type: 'f', value: Number(value) },
      ],
      rinfo,
    );
  }

  _reply(address, args, rinfo) {
    if (!this.socket) return;
    const packet = encodeOsc(address, args);
    this.socket.send(packet, 0, packet.length, rinfo.port, rinfo.address);
  }

  _ack(rinfo) {
    this._reply('/*', [{ type: 's', value: 'OK' }], rinfo);
  }
}

module.exports = { FakeWing, fmtValue, parseValue };
