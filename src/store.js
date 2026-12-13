'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { sanitizeMappings } = require('./midi');
const {
  KINDS,
  COUNTS,
  DEFAULT_SETTINGS,
  defaultScope,
  normalizeScope,
  defaultFade,
} = require('./model');

const DATA_VERSION = 1;
const MAX_HISTORY = 5;
const MAX_BACKUPS = 8;

function newId() {
  return crypto.randomUUID();
}

function defaultData() {
  return {
    version: DATA_VERSION,
    settings: { ...DEFAULT_SETTINGS },
    songs: [],
    activeSongId: null,
    iemAnchor: null,
    macros: [],
    updatedAt: null,
  };
}

function sanitizeSettings(input) {
  const out = { ...DEFAULT_SETTINGS };
  if (!input || typeof input !== 'object') return out;
  if (typeof input.host === 'string') out.host = input.host.trim().slice(0, 64);
  const port = Number(input.port);
  if (Number.isInteger(port) && port > 0 && port < 65536) out.port = port;
  const fade = Number(input.fadeSec);
  if (Number.isFinite(fade) && fade >= 0 && fade <= 60) out.fadeSec = fade;
  const quick = Number(input.quickFadeSec);
  if (Number.isFinite(quick) && quick >= 0 && quick <= 30) out.quickFadeSec = quick;
  if (input.curve === 'linear' || input.curve === 'smooth') out.curve = input.curve;
  const tick = Number(input.tickMs);
  if (Number.isFinite(tick) && tick >= 20 && tick <= 200) out.tickMs = tick;
  if (Array.isArray(input.iemBuses)) {
    out.iemBuses = input.iemBuses
      .map(Number)
      .filter((n) => Number.isInteger(n) && n >= 1 && n <= COUNTS.bus)
      .sort((a, b) => a - b);
  }
  if (Array.isArray(input.safeChannels)) {
    out.safeChannels = input.safeChannels
      .map(Number)
      .filter((n) => Number.isInteger(n) && n >= 1 && n <= COUNTS.ch)
      .sort((a, b) => a - b);
  }
  if (Number(input.dcaCount) === 8 || Number(input.dcaCount) === 16) {
    out.dcaCount = Number(input.dcaCount);
  }
  out.allowPostFaderIem = Boolean(input.allowPostFaderIem);
  out.midiEnabled = Boolean(input.midiEnabled);
  out.midiMappings = sanitizeMappings(input.midiMappings);
  out.quickFadeSec = out.quickFadeSec ?? 1.5;
  return out;
}

function sanitizeSend(send) {
  if (!send || typeof send !== 'object') return null;
  const out = {};
  if (Number.isFinite(Number(send.lvl))) out.lvl = Number(send.lvl);
  if (send.on !== undefined && send.on !== null) out.on = Number(send.on) ? 1 : 0;
  if (typeof send.mode === 'string') out.mode = send.mode.slice(0, 8);
  return out.lvl !== undefined || out.on !== undefined || out.mode ? out : null;
}

function sanitizeSnapshot(input) {
  if (!input || typeof input !== 'object') return null;
  const data = {};
  for (const kind of KINDS) {
    const max = kind === 'dca' ? COUNTS.dca : COUNTS[kind];
    const group = input.data && input.data[kind];
    if (!group || typeof group !== 'object') continue;
    const clean = {};
    for (let i = 1; i <= max; i += 1) {
      const strip = group[i] || group[String(i)];
      if (!strip || typeof strip !== 'object') continue;
      const out = {};
      if (Number.isFinite(Number(strip.fdr))) out.fdr = Number(strip.fdr);
      if (strip.mute !== undefined && strip.mute !== null) out.mute = Number(strip.mute) ? 1 : 0;
      if (Number.isFinite(Number(strip.pan))) out.pan = Number(strip.pan);
      if (strip.sends && typeof strip.sends === 'object') {
        const sends = {};
        for (const [busText, send] of Object.entries(strip.sends)) {
          const bus = Number(busText);
          if (!Number.isInteger(bus) || bus < 1 || bus > COUNTS.bus) continue;
          const cleanSend = sanitizeSend(send);
          if (cleanSend) sends[bus] = cleanSend;
        }
        if (Object.keys(sends).length) out.sends = sends;
      }
      if (Object.keys(out).length) clean[i] = out;
    }
    if (Object.keys(clean).length) data[kind] = clean;
  }
  if (!Object.keys(data).length) return null;
  return {
    createdAt: Number(input.createdAt) || Date.now(),
    model: typeof input.model === 'string' ? input.model : '',
    scene: typeof input.scene === 'string' ? input.scene : '',
    data,
  };
}

function sanitizeSong(input, index = 0) {
  const song = input && typeof input === 'object' ? input : {};
  return {
    id: typeof song.id === 'string' && song.id ? song.id : newId(),
    name: typeof song.name === 'string' && song.name.trim() ? song.name.trim().slice(0, 100) : `Song ${index + 1}`,
    artist: typeof song.artist === 'string' ? song.artist.slice(0, 100) : '',
    notes: typeof song.notes === 'string' ? song.notes.slice(0, 2000) : '',
    key: typeof song.key === 'string' ? song.key.slice(0, 16) : '',
    bpm: Number.isFinite(Number(song.bpm)) ? Math.round(Number(song.bpm)) : null,
    scope: normalizeScope(song.scope),
    fade: defaultFade(song.fade),
    snapshot: sanitizeSnapshot(song.snapshot),
    history: Array.isArray(song.history)
      ? song.history.map((item) => sanitizeSnapshot(item)).filter(Boolean).slice(0, MAX_HISTORY)
      : [],
    createdAt: Number(song.createdAt) || Date.now(),
    updatedAt: Number(song.updatedAt) || Date.now(),
  };
}

function sanitizeMacro(input) {
  if (!input || typeof input !== 'object') return null;
  const label = String(input.label || '').trim().slice(0, 40);
  const address = String(input.address || '').trim().slice(0, 200);
  if (!label || !address.startsWith('/')) return null;
  const type = ['f', 'i', 's'].includes(input.type) ? input.type : 'f';
  let value = input.value;
  if (type === 'f' || type === 'i') value = Number(value);
  else value = String(value ?? '');
  if (type !== 's' && !Number.isFinite(value)) value = 0;
  return { id: typeof input.id === 'string' ? input.id : newId(), label, address, type, value };
}

function normalizeData(raw) {
  const out = defaultData();
  if (!raw || typeof raw !== 'object') return out;
  out.settings = sanitizeSettings(raw.settings);
  out.songs = Array.isArray(raw.songs) ? raw.songs.map(sanitizeSong) : [];
  const ids = new Set(out.songs.map((s) => s.id));
  out.activeSongId = ids.has(raw.activeSongId) ? raw.activeSongId : null;
  out.iemAnchor = sanitizeAnchor(raw.iemAnchor);
  out.macros = Array.isArray(raw.macros) ? raw.macros.map(sanitizeMacro).filter(Boolean) : [];
  out.updatedAt = Number(raw.updatedAt) || null;
  return out;
}

function sanitizeAnchor(input) {
  if (!input || typeof input !== 'object') return null;
  const buses = {};
  if (input.buses && typeof input.buses === 'object') {
    for (const [key, value] of Object.entries(input.buses)) {
      const bus = Number(key);
      if (!Number.isInteger(bus) || bus < 1 || bus > COUNTS.bus) continue;
      if (!value || typeof value !== 'object') continue;
      const out = {};
      if (Number.isFinite(Number(value.fdr))) out.fdr = Number(value.fdr);
      if (value.mute !== undefined && value.mute !== null) out.mute = Number(value.mute) ? 1 : 0;
      if (Number.isFinite(Number(value.pan))) out.pan = Number(value.pan);
      if (Object.keys(out).length) buses[bus] = out;
    }
  }
  const sends = {};
  if (input.sends && typeof input.sends === 'object') {
    for (const [stripKey, group] of Object.entries(input.sends)) {
      if (!group || typeof group !== 'object') continue;
      const clean = {};
      for (const [busText, send] of Object.entries(group)) {
        const bus = Number(busText);
        if (!Number.isInteger(bus) || bus < 1 || bus > COUNTS.bus) continue;
        const cleanSend = sanitizeSend(send);
        if (cleanSend) clean[bus] = cleanSend;
      }
      if (Object.keys(clean).length) sends[stripKey] = clean;
    }
  }
  if (!Object.keys(buses).length && !Object.keys(sends).length) return null;
  return {
    createdAt: Number(input.createdAt) || Date.now(),
    model: typeof input.model === 'string' ? input.model : '',
    buses,
    sends,
  };
}

class Store {
  constructor(file) {
    this.file = file;
    this.data = defaultData();
  }

  load() {
    try {
      const raw = fs.readFileSync(this.file, 'utf8');
      this.data = normalizeData(JSON.parse(raw));
    } catch (err) {
      if (err.code !== 'ENOENT') {
        try {
          fs.copyFileSync(this.file, this.file + '.corrupt');
        } catch {
          /* ignore */
        }
      }
      this.data = defaultData();
    }
    return this.data;
  }

  save() {
    this.data.updatedAt = Date.now();
    const dir = path.dirname(this.file);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2));
    try {
      if (fs.existsSync(this.file)) fs.copyFileSync(this.file, this.file + '.bak');
    } catch {
      /* a failed backup must not stop the save */
    }
    fs.renameSync(tmp, this.file);
    this._dailyBackup();
  }

  /**
   * Keep one copy per day next to the data file. A bad import or a bad capture
   * can then be recovered without an external drive.
   */
  _dailyBackup() {
    try {
      const dir = path.join(path.dirname(this.file), 'backups');
      fs.mkdirSync(dir, { recursive: true });
      const stamp = new Date().toISOString().slice(0, 10);
      const dest = path.join(dir, `wing-master-${stamp}.json`);
      if (!fs.existsSync(dest)) fs.copyFileSync(this.file, dest);
      const files = fs
        .readdirSync(dir)
        .filter((name) => /^wing-master-\d{4}-\d{2}-\d{2}\.json$/.test(name))
        .sort();
      for (const name of files.slice(0, Math.max(0, files.length - MAX_BACKUPS))) {
        fs.rmSync(path.join(dir, name), { force: true });
      }
    } catch {
      /* backups are best effort */
    }
  }

  song(id) {
    return this.data.songs.find((s) => s.id === id) || null;
  }

  addSong(name) {
    const song = sanitizeSong(
      {
        name: name || `Song ${this.data.songs.length + 1}`,
        scope: { ...defaultScope() },
      },
      this.data.songs.length,
    );
    this.data.songs.push(song);
    this.save();
    return song;
  }

  updateSong(id, patch) {
    const index = this.data.songs.findIndex((s) => s.id === id);
    if (index < 0) throw new Error('Song not found');
    const current = this.data.songs[index];
    const merged = { ...current, ...patch, id };
    if (patch.snapshot !== undefined && current.snapshot) {
      // Keep the scene that is about to be replaced, so a bad capture can be
      // rolled back during the show.
      merged.history = [current.snapshot, ...(current.history || [])].slice(0, MAX_HISTORY);
    } else if (patch.history === undefined) {
      merged.history = current.history;
    }
    this.data.songs[index] = sanitizeSong(merged, index);
    this.data.songs[index].updatedAt = Date.now();
    this.save();
    return this.data.songs[index];
  }

  restoreSnapshot(id, createdAt) {
    const index = this.data.songs.findIndex((s) => s.id === id);
    if (index < 0) throw new Error('Song not found');
    const song = this.data.songs[index];
    const at = Number(createdAt);
    const history = Array.isArray(song.history) ? song.history.slice() : [];
    const pos = history.findIndex((item) => Number(item.createdAt) === at);
    if (pos < 0) throw new Error('That saved scene is not in the history for this song.');
    const snapshot = history[pos];
    if (song.snapshot) history[pos] = song.snapshot;
    else history.splice(pos, 1);
    const merged = sanitizeSong(
      { ...song, snapshot, history: history.slice(0, MAX_HISTORY), updatedAt: Date.now() },
      index,
    );
    this.data.songs[index] = merged;
    this.save();
    return merged;
  }

  duplicateSong(id) {
    const index = this.data.songs.findIndex((s) => s.id === id);
    if (index < 0) throw new Error('Song not found');
    const source = this.data.songs[index];
    const copy = sanitizeSong(
      {
        ...source,
        id: '',
        name: `${source.name} copy`.slice(0, 100),
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      index + 1,
    );
    this.data.songs.splice(index + 1, 0, copy);
    this.save();
    return copy;
  }

  deleteSong(id) {
    this.data.songs = this.data.songs.filter((s) => s.id !== id);
    if (this.data.activeSongId === id) this.data.activeSongId = null;
    this.save();
  }

  reorder(ids) {
    const map = new Map(this.data.songs.map((s) => [s.id, s]));
    const order = ids.map((id) => map.get(id)).filter(Boolean);
    for (const song of this.data.songs) if (!ids.includes(song.id)) order.push(song);
    this.data.songs = order;
    this.save();
  }

  setActive(id) {
    this.data.activeSongId = this.data.songs.some((s) => s.id === id) ? id : null;
    this.save();
  }

  setSettings(patch) {
    this.data.settings = sanitizeSettings({ ...this.data.settings, ...patch });
    this.save();
    return this.data.settings;
  }

  setAnchor(anchor) {
    this.data.iemAnchor = sanitizeAnchor(anchor);
    this.save();
    return this.data.iemAnchor;
  }

  setMacros(macros) {
    this.data.macros = (macros || []).map(sanitizeMacro).filter(Boolean);
    this.save();
    return this.data.macros;
  }

  exportJson() {
    return JSON.stringify({ ...this.data, exportedAt: new Date().toISOString(), app: 'Wing Master' }, null, 2);
  }

  importJson(text) {
    const raw = JSON.parse(text);
    if (!raw || !Array.isArray(raw.songs)) throw new Error('Not a Wing Master setlist file');
    this.data = normalizeData(raw);
    this.save();
    return this.data;
  }
}

module.exports = {
  Store,
  MAX_HISTORY,
  defaultData,
  normalizeData,
  sanitizeSong,
  sanitizeSettings,
  sanitizeSnapshot,
  sanitizeAnchor,
  newId,
};
