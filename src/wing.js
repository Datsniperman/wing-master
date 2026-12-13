'use strict';

const { EventEmitter } = require('node:events');
const { WingLink, probeConsole } = require('./osc');
const { parseStripDump } = require('./dump');
const {
  KINDS,
  COUNTS,
  stripId,
  basePath,
  isProtectedBus,
  isSafeChannel,
} = require('./model');
const { enumerateTargets, materializePlan, invertPlan, summarizePlan } = require('./plan');
const { FadeRunner } = require('./fade');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
    while (true) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      results[index] = await fn(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

function chunkStrings(values, maxLength) {
  const chunks = [];
  let current = '';
  for (const value of values) {
    if (!value) continue;
    if (current && current.length + 1 + value.length > maxLength) {
      chunks.push(current);
      current = value;
    } else {
      current = current ? `${current},${value}` : value;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

function keyPath(base) {
  return base.replace(/^\//, '').replace(/\//g, '.');
}

function formatBulkString(value, type) {
  if (type === 's') {
    const text = String(value).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
    return `'${text}'`;
  }
  if (type === 'i') return String(Math.round(Number(value)));
  const n = Number(value);
  if (!Number.isFinite(n)) return '0';
  return String(Math.round(n * 1000) / 1000);
}

class WingController extends EventEmitter {
  constructor(options = {}) {
    super();
    this.link = null;
    this.cache = new Map();
    this.inflight = new Map();
    this.heartbeat = null;
    this.heartbeatBusy = false;
    this.heartbeatFailures = 0;
    this.runner = null;
    this.undoStack = [];
    this.undoLimit = 5;
    this.mainRestore = null;
    this.lastSettings = null;
    this.reconnectTimer = null;
    this.reconnectAttempt = 0;
    this.manualDisconnect = true;
    this.reconnectDelays =
      Array.isArray(options.reconnectDelays) && options.reconnectDelays.length
        ? options.reconnectDelays
        : [1500, 3000, 6000, 12000, 20000];
    this.heartbeatMs = Number(options.heartbeatMs) > 0 ? Number(options.heartbeatMs) : 4000;
    this.heartbeatTimeoutMs =
      Number(options.heartbeatTimeoutMs) > 0 ? Number(options.heartbeatTimeoutMs) : 1600;
    this.info = {};
    this.activeScene = '';
    this.lastWriteAt = 0;
    this.readOnly = false;
    this.tickMs = 66;
    this.status = {
      connected: false,
      connecting: false,
      host: '',
      port: 2223,
      model: '',
      firmware: '',
      name: '',
      serial: '',
      latencyMs: null,
      activeScene: '',
      readOnly: false,
      reconnecting: false,
      reconnectAttempt: 0,
      reconnectInMs: null,
      error: null,
    };
  }

  get undoCount() {
    return this.undoStack.length;
  }

  _setStatus(patch) {
    this.status = { ...this.status, ...patch };
    this.emit('status', this.status);
  }

  _log(direction, address, detail) {
    this.emit('traffic', {
      time: Date.now(),
      direction,
      address,
      detail: detail === undefined ? '' : detail,
    });
  }

  async connect(settings, options = {}) {
    if (!options.auto) {
      this.manualDisconnect = false;
      this.reconnectAttempt = 0;
      this._clearReconnect();
    }
    this._teardown();
    const host = String(settings.host || '').trim();
    const port = Number(settings.port) || 2223;
    if (!host) throw new Error('Enter the WING IP address first.');
    this.tickMs = settings.tickMs || 66;
    this.lastSettings = { ...settings, host, port };
    const link = new WingLink({ host, port });
    this._setStatus({
      connected: false,
      connecting: true,
      reconnecting: Boolean(options.auto),
      reconnectInMs: null,
      host,
      port,
      error: null,
      latencyMs: null,
    });
    try {
      await link.connect(host, port);
    } catch (err) {
      this._setStatus({ connecting: false, reconnecting: Boolean(options.auto), error: err.message });
      throw new Error(`Could not open the network connection: ${err.message}`);
    }
    this.link = link;

    let probe = null;
    try {
      probe = await probeConsole(host, { timeoutMs: 900 });
    } catch {
      probe = null;
    }

    let model = '';
    let reachable = false;
    try {
      model = await link.getString('/$syscfg/$cnsmdl', { timeoutMs: 1900 });
      reachable = true;
    } catch {
      /* try one more read */
    }
    if (!reachable) {
      try {
        await link.getString('/$ctl/lib/$active', { timeoutMs: 1300 });
        reachable = true;
      } catch {
        reachable = false;
      }
    }
    if (!reachable) {
      link.close();
      this.link = null;
      const error = `No reply from the WING at ${host}:${port}. Check the IP address, the network cable or WiFi, and the Windows firewall.`;
      this._setStatus({
        connected: false,
        connecting: false,
        reconnecting: Boolean(options.auto),
        error,
      });
      throw new Error(error);
    }

    this.info = {
      host,
      port,
      name: probe?.name || 'WING',
      model: model || probe?.model || 'WING',
      firmware: probe?.firmware || '',
      serial: probe?.serial || '',
    };
    this.activeScene = await this._safeScene();
    let readOnly = false;
    try {
      readOnly = Number(await link.getNumber('/$ctl/OSC/ronly', { timeoutMs: 1200 })) === 1;
    } catch {
      readOnly = false;
    }
    this.readOnly = readOnly;
    this.cache.clear();
    this.heartbeatFailures = 0;
    this.manualDisconnect = false;
    this.reconnectAttempt = 0;
    this._setStatus({
      connected: true,
      connecting: false,
      reconnecting: false,
      reconnectAttempt: 0,
      reconnectInMs: null,
      host,
      port,
      model: this.info.model,
      firmware: this.info.firmware,
      name: this.info.name,
      serial: this.info.serial,
      activeScene: this.activeScene,
      latencyMs: link.stats.lastLatencyMs,
      readOnly,
      error: null,
    });
    this._startHeartbeat();
    return this.status;
  }

  disconnect() {
    this.manualDisconnect = true;
    this.reconnectAttempt = 0;
    this._clearReconnect();
    this._teardown();
    this._setStatus({
      connected: false,
      connecting: false,
      reconnecting: false,
      reconnectAttempt: 0,
      reconnectInMs: null,
      latencyMs: null,
      readOnly: false,
      error: null,
    });
  }

  _teardown() {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
    if (this.runner && this.runner.isRunning) this.runner.cancel();
    if (this.link) this.link.close();
    this.link = null;
    this.cache.clear();
    this.inflight.clear();
    this.readOnly = false;
  }

  _clearReconnect() {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
  }

  /**
   * The show must survive a WiFi drop or a console reboot. After a lost link
   * the app retries by itself, with a growing delay, until it is back or the
   * engineer presses Disconnect.
   */
  _goOffline() {
    if (!this.link) return;
    this._teardown();
    this._setStatus({
      connected: false,
      connecting: false,
      reconnecting: true,
      latencyMs: null,
      error: 'Lost contact with the WING. Reconnecting…',
    });
    this._scheduleReconnect();
  }

  _scheduleReconnect() {
    if (this.manualDisconnect || !this.lastSettings || this.reconnectTimer) return;
    const delay = this.reconnectDelays[Math.min(this.reconnectAttempt, this.reconnectDelays.length - 1)];
    this.reconnectAttempt += 1;
    const seconds = Math.max(1, Math.round(delay / 1000));
    this._setStatus({
      reconnecting: true,
      reconnectAttempt: this.reconnectAttempt,
      reconnectInMs: delay,
      error: `Lost contact with the WING. Retry ${this.reconnectAttempt} in ${seconds} s.`,
    });
    this.reconnectTimer = setTimeout(async () => {
      this.reconnectTimer = null;
      if (this.manualDisconnect || !this.lastSettings) return;
      try {
        await this.connect(this.lastSettings, { auto: true });
      } catch {
        this._scheduleReconnect();
      }
    }, delay);
    if (this.reconnectTimer.unref) this.reconnectTimer.unref();
  }

  stopFade() {
    if (!this.runner || !this.runner.isRunning) return { stopped: false };
    this.runner.cancel();
    return { stopped: true };
  }

  _startHeartbeat() {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = setInterval(() => {
      if (this.heartbeatBusy || !this.link) return;
      this.heartbeatBusy = true;
      const started = Date.now();
      this.link
        .get('/$ctl/lib/$active', { timeoutMs: this.heartbeatTimeoutMs })
        .then((reply) => {
          this.heartbeatFailures = 0;
          const scene = reply.args[0]?.value;
          if (typeof scene === 'string') this.activeScene = scene;
          this._setStatus({
            connected: true,
            latencyMs: Date.now() - started,
            activeScene: this.activeScene,
            error: null,
          });
        })
        .catch(() => {
          this.heartbeatFailures += 1;
          this._setStatus({ latencyMs: null });
          if (this.heartbeatFailures >= 3) {
            this.heartbeatFailures = 0;
            this._goOffline();
          }
        })
        .finally(() => {
          this.heartbeatBusy = false;
        });
    }, this.heartbeatMs);
    if (this.heartbeat.unref) this.heartbeat.unref();
  }

  async _safeScene() {
    if (!this.link) return '';
    try {
      const scene = await this.link.getString('/$ctl/lib/$active', { timeoutMs: 1600 });
      return typeof scene === 'string' ? scene : '';
    } catch {
      return this.activeScene || '';
    }
  }

  _requireLink() {
    if (!this.link) throw new Error('Not connected to the WING.');
    return this.link;
  }

  _requireWritable() {
    const link = this._requireLink();
    if (this.readOnly) {
      throw new Error('OSC Remote Lock is ON in the WING. Turn it off in SETUP → REMOTE, then reconnect.');
    }
    return link;
  }

  async readStrip(kind, index, options = {}) {
    const key = stripId(kind, index);
    const maxAge = Number.isFinite(Number(options.maxAge)) ? Number(options.maxAge) : 0;
    const cached = this.cache.get(key);
    if (cached && maxAge > 0 && Date.now() - cached.t < maxAge) return { ...cached.data };
    const pending = this.inflight.get(key);
    if (pending) return pending;
    const promise = this._readStripOnce(kind, index)
      .then((data) => {
        this.cache.set(key, { data, t: Date.now() });
        return { ...data };
      })
      .finally(() => {
        this.inflight.delete(key);
      });
    this.inflight.set(key, promise);
    return promise;
  }

  async _readStripOnce(kind, index) {
    const base = basePath(kind, index);
    let parsed = null;
    let dumpError = null;
    try {
      const text = await this._requireLink().dump(base);
      parsed = parseStripDump(text);
    } catch (err) {
      dumpError = err;
    }

    if (!parsed || parsed.fdr === undefined || parsed.mute === undefined) {
      const results = await Promise.allSettled([
        this._requireLink().getNumber(`${base}/fdr`),
        this._requireLink().getNumber(`${base}/mute`),
        this._requireLink().getNumber(`${base}/pan`),
      ]);
      const fdr = results[0].status === 'fulfilled' ? results[0].value : null;
      const mute = results[1].status === 'fulfilled' ? results[1].value : null;
      if (fdr === null && mute === null) {
        throw dumpError || new Error(`No reply for ${base}`);
      }
      parsed = parsed || { sends: {} };
      if (parsed.fdr === undefined && fdr !== null) parsed.fdr = fdr;
      if (parsed.mute === undefined && mute !== null) parsed.mute = Number(mute) ? 1 : 0;
      if (parsed.pan === undefined) {
        const pan = results[2].status === 'fulfilled' ? results[2].value : null;
        if (pan !== null) parsed.pan = pan;
      }
    }
    if (!parsed.sends) parsed.sends = {};
    return parsed;
  }

  async readSend(kind, index, bus) {
    const base = `${basePath(kind, index)}/send/${bus}`;
    const results = await Promise.allSettled([
      this._requireLink().getNumber(`${base}/lvl`),
      this._requireLink().getNumber(`${base}/on`),
      this._requireLink().getString(`${base}/mode`),
    ]);
    const out = {};
    if (results[0].status === 'fulfilled' && results[0].value !== null) out.lvl = results[0].value;
    if (results[1].status === 'fulfilled' && results[1].value !== null) out.on = Number(results[1].value) ? 1 : 0;
    if (results[2].status === 'fulfilled' && results[2].value !== null) out.mode = String(results[2].value);
    return out;
  }

  async readSends(kind, index, buses) {
    const out = {};
    await mapLimit(buses, 6, async (bus) => {
      try {
        out[bus] = await this.readSend(kind, index, bus);
      } catch {
        /* leave missing */
      }
    });
    return out;
  }

  async readPage(kind, from, count, settings) {
    const max = this._countFor(kind, settings);
    const start = Math.max(1, Math.min(max, Number(from) || 1));
    const end = Math.min(max, start + Math.max(1, Number(count) || 12) - 1);
    const indexes = [];
    for (let i = start; i <= end; i += 1) indexes.push(i);
    const rows = await mapLimit(indexes, 4, async (index) => {
      try {
        const data = await this.readStrip(kind, index, { maxAge: 1500 });
        let name = data.name || '';
        if (!name && (kind === 'ch' || kind === 'aux')) {
          try {
            name = (await this._requireLink().getString(`${basePath(kind, index)}/$name`)) || '';
          } catch {
            name = '';
          }
        }
        return {
          index,
          name: name || `${kind.toUpperCase()} ${index}`,
          fdr: Number.isFinite(Number(data.fdr)) ? Number(data.fdr) : null,
          mute: data.mute === undefined ? null : data.mute,
          pan: Number.isFinite(Number(data.pan)) ? Number(data.pan) : null,
        };
      } catch (err) {
        return { index, name: `${kind.toUpperCase()} ${index}`, fdr: null, mute: null, pan: null, error: err.message };
      }
    });
    return { kind, from: start, to: end, rows };
  }

  _countFor(kind, settings) {
    if (kind === 'dca') return Number(settings?.dcaCount) === 8 ? 8 : COUNTS.dca;
    return COUNTS[kind] || 0;
  }

  async writeBatch(batch, options = {}) {
    const link = this._requireWritable();
    const keys = [];
    for (const { base, assignments } of batch) {
      const prefix = keyPath(base);
      for (const item of assignments) {
        if (!item || !item.key) continue;
        keys.push(`${prefix}.${item.key}=${formatBulkString(item.value, item.type)}`);
      }
      const [cacheKind, cacheIndex] = base.replace(/^\//, '').split('/');
      this.cache.delete(stripId(cacheKind, Number(cacheIndex)));
    }
    if (!keys.length) return;
    this.lastWriteAt = Date.now();
    const chunks = chunkStrings(keys, 3000);
    for (const chunk of chunks) {
      if (options.ack) {
        await this._ackPayload(chunk);
      } else {
        await link.send('/', [{ type: 's', value: chunk }]);
      }
    }
  }

  async _ackPayload(payload) {
    const link = this._requireWritable();
    return new Promise((resolve, reject) => {
      const previous = link.ackChain;
      const task = previous
        .catch(() => {})
        .then(async () => {
          const waiter = new Promise((res, rej) => {
            const timer = setTimeout(() => {
              if (link.ackWaiter && link.ackWaiter.reject === rej) link.ackWaiter = null;
              rej(new Error('No acknowledgement from WING. Check OSC Remote Lock and the network.'));
            }, 2600);
            link.ackWaiter = { resolve: res, reject: rej, timer };
          });
          await link.send('/', [{ type: 's', value: payload }]);
          return waiter;
        });
      link.ackChain = task.catch(() => {});
      task.then(resolve, reject);
    });
  }

  async setStripValue(kind, index, key, value, type = 'f', options = {}) {
    const link = this._requireWritable();
    await link.bulk(basePath(kind, index), [{ key, value, type }], { ack: Boolean(options.ack) });
    this.cache.delete(stripId(kind, index));
  }

  _captureTargets(settings, scope) {
    const counts = { ...COUNTS, dca: this._countFor('dca', settings) };
    const list = [];
    for (const kind of KINDS) {
      if (!scope[kind] || !scope[kind].save) continue;
      for (let i = 1; i <= counts[kind]; i += 1) {
        if (isSafeChannel(kind, i, settings.safeChannels)) continue;
        if (kind === 'bus' && isProtectedBus(i, settings.iemBuses)) continue;
        list.push({ kind, index: i });
      }
    }
    return list;
  }

  async capture(settings, scope, callbacks = {}) {
    const link = this._requireLink();
    if (!scope) throw new Error('Song scope is missing.');
    const targets = this._captureTargets(settings, scope);
    if (!targets.length) throw new Error('Nothing is selected for capture. Enable at least one scope.');
    const data = {};
    const errors = [];
    let completed = 0;
    let values = 0;
    let usedFallback = 0;
    const protectedBuses = (settings.iemBuses || []).map(Number);

    await mapLimit(targets, 5, async (target) => {
      const { kind, index } = target;
      try {
        const parsed = await this.readStrip(kind, index, { maxAge: 0 });
        const entry = {};
        if (scope[kind].fader && Number.isFinite(Number(parsed.fdr))) entry.fdr = Number(parsed.fdr);
        if (scope[kind].mute && parsed.mute !== undefined) entry.mute = Number(parsed.mute) ? 1 : 0;
        if (scope[kind].pan && Number.isFinite(Number(parsed.pan))) entry.pan = Number(parsed.pan);

        if ((kind === 'ch' || kind === 'aux') && scope[kind].sends) {
          const buses = [];
          for (let bus = 1; bus <= COUNTS.bus; bus += 1) {
            if (!protectedBuses.includes(bus)) buses.push(bus);
          }
          let sends = parsed.sends || {};
          if (!Object.keys(sends).length) {
            sends = await this.readSends(kind, index, buses);
            usedFallback += 1;
          }
          const clean = {};
          for (const bus of buses) {
            const send = sends[bus];
            if (!send) continue;
            const out = {};
            if (Number.isFinite(Number(send.lvl))) out.lvl = Number(send.lvl);
            if (send.on !== undefined && send.on !== null) out.on = Number(send.on) ? 1 : 0;
            if (send.mode) out.mode = String(send.mode);
            if (Object.keys(out).length) clean[bus] = out;
          }
          if (Object.keys(clean).length) entry.sends = clean;
        }

        if (
          entry.fdr === undefined &&
          entry.mute === undefined &&
          entry.pan === undefined &&
          !entry.sends
        ) {
          return;
        }
        if (!data[kind]) data[kind] = {};
        data[kind][index] = entry;
        values += 1;
      } catch (err) {
        errors.push(`${kind.toUpperCase()} ${index}: ${err.message}`);
      } finally {
        completed += 1;
        if (callbacks.onProgress) {
          callbacks.onProgress({
            phase: 'capture',
            done: completed,
            total: targets.length,
            progress: targets.length ? completed / targets.length : 1,
            label: `Reading ${kind.toUpperCase()} ${index}`,
          });
        }
      }
    });

    if (errors.length) {
      const first = errors.slice(0, 4).join('; ');
      throw new Error(
        `Capture stopped. ${errors.length} strip(s) did not reply: ${first}. Check the WiFi link and try again.`,
      );
    }
    if (!Object.keys(data).length) throw new Error('No values were captured.');

    const snapshot = {
      createdAt: Date.now(),
      model: this.info.model || '',
      scene: this.activeScene || '',
      data,
    };
    this._log('info', 'capture', `${values} strips captured${usedFallback ? `, ${usedFallback} used send fallback` : ''}`);
    return {
      snapshot,
      stats: { strips: values, targets: targets.length, usedSendFallback: usedFallback },
    };
  }

  async _readCurrentForTargets(targets, callbacks) {
    const current = {};
    const missing = [];
    let done = 0;
    await mapLimit(targets, 5, async (target) => {
      try {
        // Recall must see the real current value. A stale cache would skip a
        // fader that the engineer moved since the last song.
        const data = await this.readStrip(target.kind, target.index, { maxAge: 0 });
        current[target.id] = data;
      } catch (err) {
        missing.push(`${target.kind.toUpperCase()} ${target.index}`);
      } finally {
        done += 1;
        if (callbacks.onProgress) {
          callbacks.onProgress({
            phase: 'read',
            done,
            total: targets.length,
            progress: targets.length ? done / targets.length : 1,
            label: `Reading current ${target.kind.toUpperCase()} ${target.index}`,
          });
        }
      }
    });
    return { current, missing };
  }

  async _iemRisk(plan, current, settings) {
    const buses = (settings.iemBuses || []).map(Number);
    if (!buses.length) return [];
    const rows = [];
    for (const strip of plan.strips) {
      if (strip.kind !== 'ch' && strip.kind !== 'aux') continue;
      const movesFader = strip.fader
        ? Math.abs(Number(strip.fader.from) - Number(strip.fader.to)) > 0.005
        : false;
      const movesMute = strip.mute ? Number(strip.mute.from) !== Number(strip.mute.to) : false;
      if (!movesFader && !movesMute) continue;
      const cur = current[strip.id];
      if (!cur) continue;
      for (const bus of buses) {
        let send = cur.sends ? cur.sends[bus] : null;
        if (!send) {
          try {
            send = await this.readSend(strip.kind, strip.index, bus);
            if (cur.sends) cur.sends[bus] = send;
          } catch {
            send = null;
          }
        }
        if (!send || Number(send.on) !== 1) continue;
        const mode = String(send.mode || '').toUpperCase();
        if (mode !== 'PRE') {
          rows.push({
            kind: strip.kind,
            index: strip.index,
            bus,
            mode: mode || 'UNKNOWN',
            name: cur.name || '',
          });
        }
      }
    }
    return rows;
  }

  async prepareRecall(song, settings, callbacks = {}) {
    this._requireLink();
    if (!song.snapshot) throw new Error('This song has no saved scene yet. Capture it first.');
    const counts = { ...COUNTS, dca: this._countFor('dca', settings) };
    const { targets, skipped } = enumerateTargets({
      snapshot: song.snapshot,
      scope: song.scope,
      iemBuses: settings.iemBuses,
      safeChannels: settings.safeChannels,
      counts,
      fade: song.fade,
    });
    if (!targets.length) throw new Error('Nothing is selected for recall in this song.');
    if (callbacks.onProgress) {
      callbacks.onProgress({ phase: 'prepare', done: 0, total: targets.length, progress: 0, label: 'Reading console' });
    }
    const { current, missing } = await this._readCurrentForTargets(targets, callbacks);
    const materialized = materializePlan({
      targets,
      current,
      durationMs: Number(song.fade.sec) * 1000,
      curve: settings.curve || 'smooth',
    });
    const plan = materialized.plan;
    if (!plan.strips.length) throw new Error('The console already matches this song.');

    const risk = await this._iemRisk(plan, current, settings);
    const warnings = [...materialized.warnings];
    if (missing.length) {
      warnings.push(
        `${missing.length} strip(s) had no current values and will be set instantly: ${missing.slice(0, 4).join(', ')}.`,
      );
    }
    if (risk.length) {
      const examples = risk
        .slice(0, 4)
        .map((r) => `${r.kind === 'aux' ? 'Aux' : 'Input'} ${r.index} to Bus ${r.bus} is ${r.mode}`)
        .join('; ');
      if (!settings.allowPostFaderIem) {
        const error = new Error(
          `IEM safety check stopped the recall. ${examples}. A channel fader or mute change will move that IEM mix. Set those sends to PRE, or enable "Allow POST-fader IEM sends" in Settings.`,
        );
        error.code = 'IEM_RISK';
        error.risk = risk;
        throw error;
      }
      warnings.push(`POST-fader IEM sends can still follow channel faders: ${examples}.`);
    }
    if (skipped.iemSends || skipped.iemBuses) {
      warnings.push(
        `IEM protection skipped ${skipped.iemBuses} bus master(s) and ${skipped.iemSends} send(s).`,
      );
    }
    return { plan, current, warnings, risk, skipped, stats: summarizePlan(plan) };
  }

  _ensureRunner(settings) {
    if (!this.runner) {
      this.runner = new FadeRunner({
        tickMs: this.tickMs || settings.tickMs || 66,
        write: (batch) => this.writeBatch(batch, { ack: false }),
        writeFinal: (batch) => this.writeBatch(batch, { ack: true }),
      });
    } else {
      this.runner.tickMs = Math.max(20, Number(settings.tickMs) || 66);
    }
    return this.runner;
  }

  async recallSong(song, settings, callbacks = {}) {
    this._requireWritable();
    if (this.runner && this.runner.isRunning) throw new Error('A fade is already running. Wait for it to finish.');
    const prepared = await this.prepareRecall(song, settings, callbacks);
    const runner = this._ensureRunner(settings);
    this._pushUndo(prepared.plan);
    if (callbacks.onProgress) {
      callbacks.onProgress({
        phase: 'fade',
        progress: 0,
        elapsedMs: 0,
        remainingMs: prepared.plan.durationMs,
        label: `Recalling ${song.name}`,
      });
    }
    await runner.run(prepared.plan, {
      onProgress: (p) => {
        if (callbacks.onProgress) callbacks.onProgress({ phase: 'fade', ...p, label: `Recalling ${song.name}` });
      },
    });
    this.cache.clear();
    return {
      stats: prepared.stats,
      warnings: prepared.warnings,
      risk: prepared.risk,
      durationMs: prepared.plan.durationMs,
      undo: this.undoCount > 0,
      undoCount: this.undoCount,
    };
  }

  /**
   * Stacked undo must start from where the console is now, not from where it
   * was when the older recall finished. Otherwise a second undo would jump.
   */
  async _refreshFromConsole(plan) {
    const current = {};
    await mapLimit(plan.strips, 5, async (strip) => {
      try {
        const cur = await this.readStrip(strip.kind, strip.index, { maxAge: 0 });
        current[strip.id] = cur;
        if (strip.fader && Number.isFinite(Number(cur.fdr))) strip.fader.from = Number(cur.fdr);
        if (strip.pan && Number.isFinite(Number(cur.pan))) strip.pan.from = Number(cur.pan);
        if (strip.mute && cur.mute !== undefined && cur.mute !== null) {
          strip.mute.from = Number(cur.mute) ? 1 : 0;
        }
        for (const send of strip.sends) {
          const now = cur.sends ? cur.sends[send.bus] : null;
          if (!now) continue;
          if (send.lvl && Number.isFinite(Number(now.lvl))) send.lvl.from = Number(now.lvl);
          if (send.on && now.on !== undefined && now.on !== null) {
            send.on.from = Number(now.on) ? 1 : 0;
          }
        }
      } catch {
        /* keep the stored start value for this strip */
      }
    });
    return current;
  }

  /**
   * IEM settings can change after a recall. Never let an old undo plan write
   * to a bus or strip that is protected now.
   */
  _filterUndoPlan(plan, settings) {
    const buses = (settings.iemBuses || []).map(Number);
    const safeChannels = settings.safeChannels || [];
    const strips = [];
    let filtered = 0;
    for (const strip of plan.strips) {
      if (isSafeChannel(strip.kind, strip.index, safeChannels)) {
        filtered += 1;
        continue;
      }
      if (strip.kind === 'bus' && isProtectedBus(strip.index, buses)) {
        filtered += 1;
        continue;
      }
      const sends = [];
      for (const send of strip.sends) {
        if (buses.includes(Number(send.bus))) {
          filtered += 1;
          continue;
        }
        sends.push(send);
      }
      const copy = { ...strip, sends };
      if (copy.fader || copy.pan || copy.mute || copy.sends.length) strips.push(copy);
    }
    return { plan: { ...plan, strips }, filtered };
  }

  _pushUndo(plan) {
    const inverted = invertPlan(plan);
    if (!inverted || !inverted.strips.length) return;
    this.undoStack.unshift(inverted);
    if (this.undoStack.length > this.undoLimit) this.undoStack.length = this.undoLimit;
  }

  async undo(settings, callbacks = {}) {
    this._requireWritable();
    const stored = this.undoStack[0];
    if (!stored) throw new Error('Nothing to undo.');
    if (this.runner && this.runner.isRunning) throw new Error('A fade is already running.');
    const { plan, filtered } = this._filterUndoPlan(stored, settings);
    if (!plan.strips.length) {
      throw new Error('Nothing can be undone with the current IEM protection. Check the protected buses.');
    }
    const current = await this._refreshFromConsole(plan);
    const risk = await this._iemRisk(plan, current, settings);
    if (risk.length && !settings.allowPostFaderIem) {
      const examples = risk
        .slice(0, 4)
        .map((row) => `${row.kind === 'aux' ? 'Aux' : 'Input'} ${row.index} to Bus ${row.bus} is ${row.mode}`)
        .join('; ');
      const error = new Error(
        `IEM safety check stopped the undo. ${examples}. A channel fader or mute change will move that IEM mix. Set those sends to PRE, or enable "Allow POST-fader IEM sends" in Settings.`,
      );
      error.code = 'IEM_RISK';
      error.risk = risk;
      throw error;
    }
    const runner = this._ensureRunner(settings);
    await runner.run(plan, {
      onProgress: (p) => {
        if (callbacks.onProgress) callbacks.onProgress({ phase: 'fade', ...p, label: 'Undo recall' });
      },
    });
    this.undoStack.shift();
    this.cache.clear();
    return {
      stats: summarizePlan(plan),
      durationMs: plan.durationMs,
      undoCount: this.undoCount,
      filtered,
      risk,
    };
  }

  async fadeStrip(kind, index, settings, mode) {
    this._requireWritable();
    if (this.runner && this.runner.isRunning) throw new Error('A fade is already running.');
    const cur = await this.readStrip(kind, index, { maxAge: 0 });
    const fader = Number.isFinite(Number(cur.fdr)) ? Number(cur.fdr) : null;
    const muted = Number(cur.mute) === 1;
    const durationMs = Math.max(0, Number(settings.quickFadeSec ?? 1.5) * 1000);
    if (fader === null) {
      await this.setStripValue(kind, index, 'mute', muted ? 0 : 1, 'i', { ack: true });
      return { instant: true };
    }
    let strip;
    if (mode === 'unmute' || muted) {
      strip = {
        id: stripId(kind, index),
        base: basePath(kind, index),
        durationMs,
        fader: { from: fader, to: fader },
        mute: { from: 1, to: 0 },
      };
    } else {
      strip = {
        id: stripId(kind, index),
        base: basePath(kind, index),
        durationMs,
        fader: { from: fader, to: -144 },
        mute: { from: 0, to: 1 },
      };
    }
    const plan = { strips: [strip], durationMs, curve: settings.curve || 'smooth', createdAt: Date.now() };
    plan.stats = summarizePlan(plan);
    const runner = this._ensureRunner(settings);
    await runner.run(plan);
    this.cache.delete(stripId(kind, index));
    return { instant: false, durationMs };
  }

  async fadeMainOut(settings) {
    this._requireWritable();
    if (this.runner && this.runner.isRunning) throw new Error('A fade is already running.');
    const strips = [];
    const levels = {};
    for (let i = 1; i <= COUNTS.main; i += 1) {
      const cur = await this.readStrip('main', i, { maxAge: 0 });
      if (!Number.isFinite(Number(cur.fdr))) continue;
      levels[i] = Number(cur.fdr);
      strips.push({
        id: stripId('main', i),
        base: basePath('main', i),
        durationMs: Math.max(0, Number(settings.quickFadeSec ?? 1.5) * 1000),
        fader: { from: Number(cur.fdr), to: -144 },
      });
    }
    if (!strips.length) throw new Error('Could not read the main outputs.');
    this.mainRestore = { levels, at: Date.now() };
    const durationMs = Math.max(...strips.map((s) => s.durationMs));
    const plan = { strips, durationMs, curve: settings.curve || 'smooth', createdAt: Date.now() };
    plan.stats = summarizePlan(plan);
    await this._ensureRunner(settings).run(plan);
    this.cache.clear();
    return { durationMs };
  }

  async restoreMain(settings) {
    this._requireWritable();
    if (!this.mainRestore) throw new Error('No saved main levels. Use Fade out first.');
    if (this.runner && this.runner.isRunning) throw new Error('A fade is already running.');
    const strips = [];
    for (const [index, level] of Object.entries(this.mainRestore.levels)) {
      const cur = await this.readStrip('main', Number(index), { maxAge: 0 });
      const from = Number.isFinite(Number(cur.fdr)) ? Number(cur.fdr) : -144;
      strips.push({
        id: stripId('main', index),
        base: basePath('main', index),
        durationMs: Math.max(0, Number(settings.quickFadeSec ?? 1.5) * 1000),
        fader: { from, to: Number(level) },
      });
    }
    const durationMs = Math.max(...strips.map((s) => s.durationMs));
    const plan = { strips, durationMs, curve: settings.curve || 'smooth', createdAt: Date.now() };
    plan.stats = summarizePlan(plan);
    await this._ensureRunner(settings).run(plan);
    this.mainRestore = null;
    this.cache.clear();
    return { durationMs };
  }

  async scanIemSends(settings, callbacks = {}) {
    this._requireLink();
    const buses = (settings.iemBuses || []).map(Number);
    if (!buses.length) return { rows: [], buses };
    const strips = [];
    for (const kind of ['ch', 'aux']) {
      for (let i = 1; i <= COUNTS[kind]; i += 1) strips.push({ kind, index: i });
    }
    const rows = [];
    const errors = [];
    let done = 0;
    await mapLimit(strips, 4, async (strip) => {
      try {
        const cur = await this.readStrip(strip.kind, strip.index, { maxAge: 0 });
        let sends = cur.sends || {};
        if (!Object.keys(sends).length) {
          sends = await this.readSends(strip.kind, strip.index, buses);
        }
        for (const bus of buses) {
          const send = sends[bus];
          if (!send) continue;
          rows.push({
            kind: strip.kind,
            index: strip.index,
            bus,
            lvl: send.lvl ?? null,
            on: send.on ?? null,
            mode: send.mode || 'UNKNOWN',
            name: cur.name || '',
          });
        }
      } catch (err) {
        errors.push({ kind: strip.kind, index: strip.index, error: err.message });
      } finally {
        done += 1;
        if (callbacks.onProgress) {
          callbacks.onProgress({
            phase: 'scan',
            done,
            total: strips.length,
            progress: strips.length ? done / strips.length : 1,
            label: 'Scanning IEM sends',
          });
        }
      }
    });
    rows.sort((a, b) => (a.kind === b.kind ? a.index - b.index : a.kind === 'ch' ? -1 : 1));
    return { rows, buses, errors, complete: errors.length === 0 };
  }

  async setSendsPre(targets) {
    const link = this._requireWritable();
    let changed = 0;
    for (const row of targets || []) {
      if (!row || !row.kind || !row.index || !row.bus) continue;
      await link.bulk(basePath(row.kind, row.index), [
        { key: `send.${row.bus}.mode`, value: 'PRE', type: 's' },
      ], { ack: true });
      this.cache.delete(stripId(row.kind, row.index));
      changed += 1;
    }
    return { changed };
  }

  async captureAnchor(settings, callbacks = {}) {
    this._requireLink();
    const buses = (settings.iemBuses || []).map(Number);
    if (!buses.length) throw new Error('Set at least one IEM bus in Settings first.');
    const anchor = { createdAt: Date.now(), model: this.info.model || '', buses: {}, sends: {} };
    const failures = [];
    let total = buses.length + COUNTS.ch + COUNTS.aux;
    let done = 0;
    for (const bus of buses) {
      const cur = await this.readStrip('bus', bus, { maxAge: 0 });
      const fdr = cur.fdr === null || cur.fdr === undefined ? NaN : Number(cur.fdr);
      const mute = cur.mute === null || cur.mute === undefined ? NaN : Number(cur.mute);
      if (!Number.isFinite(fdr) || !Number.isFinite(mute)) {
        throw new Error(`Could not read the fader and mute for IEM bus ${bus}. Check the console and capture the anchor again.`);
      }
      anchor.buses[bus] = { fdr, mute: mute ? 1 : 0 };
      if (cur.pan !== null && cur.pan !== undefined && Number.isFinite(Number(cur.pan))) {
        anchor.buses[bus].pan = Number(cur.pan);
      }
      done += 1;
      callbacks.onProgress?.({ phase: 'anchor', done, total, progress: done / total, label: `Bus ${bus}` });
    }
    for (const kind of ['ch', 'aux']) {
      for (let i = 1; i <= COUNTS[kind]; i += 1) {
        if (isSafeChannel(kind, i, settings.safeChannels)) {
          done += 1;
          callbacks.onProgress?.({ phase: 'anchor', done, total, progress: done / total, label: `${kind.toUpperCase()} ${i} (safe)` });
          continue;
        }
        try {
          const cur = await this.readStrip(kind, i, { maxAge: 0 });
          let sends = cur.sends || {};
          if (!Object.keys(sends).length) sends = await this.readSends(kind, i, buses);
          const group = {};
          for (const bus of buses) {
            if (!sends[bus]) continue;
            const send = {};
            if (Number.isFinite(Number(sends[bus].lvl))) send.lvl = Number(sends[bus].lvl);
            if (sends[bus].on !== undefined) send.on = Number(sends[bus].on) ? 1 : 0;
            if (sends[bus].mode) send.mode = String(sends[bus].mode);
            if (Object.keys(send).length) group[bus] = send;
          }
          if (Object.keys(group).length) anchor.sends[stripId(kind, i)] = group;
        } catch {
          failures.push(`${kind.toUpperCase()} ${i}`);
        }
        done += 1;
        callbacks.onProgress?.({ phase: 'anchor', done, total, progress: done / total, label: `${kind.toUpperCase()} ${i}` });
      }
    }
    if (failures.length) {
      throw new Error(
        `IEM anchor not saved: could not read ${failures.length} strip${failures.length === 1 ? '' : 's'} (${failures.slice(0, 6).join(', ')}${failures.length > 6 ? '…' : ''}). Check the network and try again.`,
      );
    }
    return anchor;
  }

  async restoreAnchor(anchor, settings) {
    this._requireWritable();
    if (!anchor) throw new Error('No IEM anchor saved.');
    const batch = [];
    const busExpected = [];
    const buses = (settings.iemBuses || []).map(Number);
    const safeChannels = settings.safeChannels || [];
    for (const [busText, value] of Object.entries(anchor.buses || {})) {
      const bus = Number(busText);
      if (!buses.includes(bus)) continue;
      const assignments = [];
      if (Number.isFinite(Number(value.fdr))) assignments.push({ key: 'fdr', value: Number(value.fdr), type: 'f' });
      if (value.mute !== undefined) assignments.push({ key: 'mute', value: Number(value.mute) ? 1 : 0, type: 'i' });
      if (Number.isFinite(Number(value.pan))) assignments.push({ key: 'pan', value: Number(value.pan), type: 'f' });
      if (assignments.length) {
        batch.push({ base: basePath('bus', bus), assignments });
        busExpected.push({
          bus,
          fdr: Number.isFinite(Number(value.fdr)) ? Number(value.fdr) : null,
          mute: value.mute !== undefined ? (Number(value.mute) ? 1 : 0) : null,
          pan: Number.isFinite(Number(value.pan)) ? Number(value.pan) : null,
        });
      }
    }
    for (const [id, group] of Object.entries(anchor.sends || {})) {
      const [kind, indexText] = id.split(':');
      const index = Number(indexText);
      if (!kind || !index) continue;
      if (isSafeChannel(kind, index, safeChannels)) continue;
      const assignments = [];
      for (const [busText, send] of Object.entries(group)) {
        const bus = Number(busText);
        if (!buses.includes(bus)) continue;
        if (Number.isFinite(Number(send.lvl))) assignments.push({ key: `send.${bus}.lvl`, value: Number(send.lvl), type: 'f' });
        if (send.on !== undefined) assignments.push({ key: `send.${bus}.on`, value: Number(send.on) ? 1 : 0, type: 'i' });
        if (send.mode) assignments.push({ key: `send.${bus}.mode`, value: String(send.mode), type: 's' });
      }
      if (assignments.length) batch.push({ base: basePath(kind, index), assignments });
    }
    if (!batch.length) throw new Error('The IEM anchor has no values to restore.');
    let values = 0;
    for (const item of batch) values += item.assignments.length;
    await this.writeBatch(batch, { ack: true });
    this.cache.clear();

    const matches = (cur, item) => {
      if (item.fdr !== null) {
        if (cur.fdr === null || cur.fdr === undefined) return false;
        if (Math.abs(Number(cur.fdr) - item.fdr) > 0.01) return false;
      }
      if (item.mute !== null) {
        if (cur.mute === null || cur.mute === undefined) return false;
        if ((Number(cur.mute) ? 1 : 0) !== item.mute) return false;
      }
      if (item.pan !== null) {
        if (cur.pan === null || cur.pan === undefined) return false;
        if (Math.abs(Number(cur.pan) - item.pan) > 0.01) return false;
      }
      return true;
    };
    await sleep(120);
    let retryBuses = [];
    for (const expected of busExpected) {
      const cur = await this.readStrip('bus', expected.bus, { maxAge: 0 });
      if (!matches(cur, expected)) retryBuses.push(expected.bus);
    }
    if (retryBuses.length) {
      const retry = batch.filter((item) => {
        const match = item.base.match(/^\/bus\/(\d+)$/);
        return match && retryBuses.includes(Number(match[1]));
      });
      await this.writeBatch(retry, { ack: true });
      this.cache.clear();
      await sleep(120);
      const failed = [];
      for (const bus of retryBuses) {
        const expected = busExpected.find((item) => item.bus === bus);
        const cur = await this.readStrip('bus', bus, { maxAge: 0 });
        if (!matches(cur, expected)) failed.push(bus);
      }
      if (failed.length) {
        throw new Error(`IEM anchor restore did not stick on bus ${failed.join(', ')}. Check the console now.`);
      }
    }
    this.cache.clear();
    return { values, buses: busExpected.length };
  }

  async getScenes() {
    const link = this._requireLink();
    let reply = null;
    try {
      reply = await link.describe('/$ctl/lib/$scenes', { withValues: false });
    } catch {
      reply = null;
    }
    const scenes = parseSceneReply(reply);
    const [active, actidx, show, activeid] = await Promise.allSettled([
      link.getString('/$ctl/lib/$active'),
      link.getNumber('/$ctl/lib/$actidx'),
      link.getString('/$ctl/lib/$actshow'),
      link.getNumber('/$ctl/lib/$activeid'),
    ]);
    return {
      scenes,
      active: active.status === 'fulfilled' ? active.value : this.activeScene,
      actidx: actidx.status === 'fulfilled' ? actidx.value : null,
      show: show.status === 'fulfilled' ? show.value : '',
      activeid: activeid.status === 'fulfilled' ? activeid.value : null,
    };
  }

  async recallScene(options = {}) {
    const link = this._requireWritable();
    const guard = Boolean(options.guard && options.anchor);
    if (options.guard && !options.anchor) throw new Error('Capture the IEM anchor before using guarded scene recall.');
    const assignments = [];
    let action = options.action;
    if (options.index !== undefined && options.index !== null && options.index !== '') {
      assignments.push({ key: '$actionidx', value: Number(options.index), type: 'i' });
      action = 'GO';
    } else if (options.tag !== undefined && options.tag !== null && options.tag !== '') {
      assignments.push({ key: '$actionidx', value: Number(options.tag), type: 'i' });
      action = 'GOTAG';
    }
    if (!action) throw new Error('Choose a scene or a scene action.');
    if (['NEXT', 'PREV', 'GONEXT', 'GOPREV'].includes(String(action))) {
      // The WING expects index 0 for relative navigation.
      assignments.push({ key: '$actionidx', value: 0, type: 'i' });
    }
    assignments.push({ key: '$action', value: String(action), type: 's' });
    await link.bulk('/$ctl/lib', assignments, { ack: true });
    this._log('info', 'scene', `Scene action ${action}`);
    await sleep(220);
    let restored = null;
    if (guard) {
      restored = await this.restoreAnchor(options.anchor, options.settings || {});
    }
    this.activeScene = await this._safeScene();
    this._setStatus({ activeScene: this.activeScene });
    return { action, restored };
  }

  async raw(address, options = {}) {
    const link = this._requireLink();
    const mode = options.mode || 'get';
    if (mode === 'dump') {
      const text = await link.dump(address);
      this._log('recv', address, text.slice(0, 600));
      return { text };
    }
    if (mode === 'set') {
      this._requireWritable();
      const type = options.type || 'f';
      let value = options.value;
      if (type === 'f' || type === 'i') value = Number(value);
      await link.send(address, [{ type, value }]);
      this._log('send', address, String(value));
      return { ok: true };
    }
    const reply = await link.get(address);
    const detail = reply.args.map((a) => (Buffer.isBuffer(a.value) ? `<blob ${a.value.length}>` : String(a.value))).join(' ');
    this._log('recv', address, detail);
    return {
      types: reply.types,
      args: reply.args.map((a) => ({
        type: a.type,
        value: Buffer.isBuffer(a.value) ? `<blob ${a.value.length}>` : a.value,
      })),
    };
  }

  getState() {
    return {
      status: this.status,
      info: this.info,
      undo: this.undoCount > 0,
      undoCount: this.undoCount,
      anchor: null,
    };
  }
}

function parseSceneReply(reply) {
  if (!reply || !reply.args) return [];
  const strings = reply.args.map((a) => a.value).filter((v) => typeof v === 'string');
  if (!strings.length) return [];
  if (strings.length > 1) return strings.map((s) => s.trim()).filter(Boolean);
  const text = strings[0];
  if (!text) return [];
  try {
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed)) return parsed.map(String).filter(Boolean);
    if (parsed && Array.isArray(parsed.scenes)) return parsed.scenes.map(String).filter(Boolean);
  } catch {
    /* not JSON */
  }
  if (text.includes('\n')) return text.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  return [text];
}

module.exports = { WingController, mapLimit, chunkStrings, parseSceneReply };
