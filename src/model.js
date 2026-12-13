'use strict';

const KINDS = ['ch', 'aux', 'bus', 'main', 'mtx', 'dca'];

const COUNTS = {
  ch: 40,
  aux: 8,
  bus: 16,
  main: 4,
  mtx: 8,
  dca: 16,
};

const KIND_LABELS = {
  ch: 'Inputs',
  aux: 'Aux in',
  bus: 'Buses',
  main: 'Mains',
  mtx: 'Matrices',
  dca: 'DCAs',
};

const KIND_SINGULAR = {
  ch: 'Input',
  aux: 'Aux',
  bus: 'Bus',
  main: 'Main',
  mtx: 'Matrix',
  dca: 'DCA',
};

const DEFAULT_SETTINGS = {
  host: '',
  port: 2223,
  fadeSec: 3,
  quickFadeSec: 1.5,
  curve: 'smooth',
  tickMs: 66,
  iemBuses: [],
  safeChannels: [],
  dcaCount: 16,
  allowPostFaderIem: false,
  midiEnabled: false,
  midiMappings: [],
};

function defaultScope() {
  return {
    ch: { save: true, recall: true, fader: true, mute: true, pan: true, sends: true },
    aux: { save: true, recall: true, fader: true, mute: true, pan: true, sends: true },
    bus: { save: true, recall: true, fader: true, mute: true, pan: true },
    main: { save: true, recall: true, fader: true, mute: true, pan: true },
    mtx: { save: true, recall: true, fader: true, mute: true, pan: true },
    dca: { save: false, recall: false, fader: true, mute: true },
  };
}

function normalizeScope(input) {
  const base = defaultScope();
  if (!input || typeof input !== 'object') return base;
  for (const kind of KINDS) {
    if (!input[kind] || typeof input[kind] !== 'object') continue;
    for (const [key, value] of Object.entries(input[kind])) {
      if (key in base[kind] && typeof value === 'boolean') base[kind][key] = value;
    }
  }
  return base;
}

function defaultFade(input) {
  const fade = { sec: 3, per: {} };
  if (input && typeof input === 'object') {
    if (Number.isFinite(Number(input.sec)) && Number(input.sec) >= 0) fade.sec = Number(input.sec);
    if (input.per && typeof input.per === 'object') {
      for (const kind of KINDS) {
        const value = Number(input.per[kind]);
        if (Number.isFinite(value) && value >= 0) fade.per[kind] = value;
      }
    }
  }
  return fade;
}

function parseDb(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const text = String(value).trim();
  if (!text) return null;
  if (text === '-oo' || text.toLowerCase() === '-inf' || text === '-∞') return -144;
  const n = Number.parseFloat(text);
  return Number.isFinite(n) ? n : null;
}

function clampDb(db) {
  if (!Number.isFinite(db)) return -144;
  return Math.max(-144, Math.min(10, db));
}

function formatDb(db) {
  if (db === null || db === undefined || !Number.isFinite(Number(db))) return '—';
  const value = Number(db);
  if (value <= -143.9) return '-∞';
  return (Math.round(value * 10) / 10).toFixed(1);
}

function parseRanges(text, max) {
  const out = new Set();
  if (!text) return [];
  for (const part of String(text).split(',')) {
    const chunk = part.trim();
    if (!chunk) continue;
    const range = chunk.match(/^(\d+)\s*-\s*(\d+)$/);
    if (range) {
      const a = Number(range[1]);
      const b = Number(range[2]);
      for (let i = Math.min(a, b); i <= Math.max(a, b); i += 1) {
        if (i >= 1 && i <= max) out.add(i);
      }
    } else {
      const n = Number(chunk);
      if (Number.isInteger(n) && n >= 1 && n <= max) out.add(n);
    }
  }
  return [...out].sort((a, b) => a - b);
}

function formatRanges(list) {
  const values = [...new Set((list || []).map(Number).filter((n) => Number.isInteger(n) && n > 0))].sort(
    (a, b) => a - b,
  );
  if (!values.length) return '';
  const parts = [];
  let start = values[0];
  let prev = values[0];
  for (let i = 1; i <= values.length; i += 1) {
    const value = values[i];
    if (value === prev + 1) {
      prev = value;
      continue;
    }
    parts.push(start === prev ? String(start) : `${start}-${prev}`);
    start = value;
    prev = value;
  }
  return parts.join(', ');
}

function isProtectedBus(bus, iemBuses) {
  return (iemBuses || []).map(Number).includes(Number(bus));
}

function isSafeChannel(kind, index, safeChannels) {
  if (kind !== 'ch' && kind !== 'aux') return false;
  return (safeChannels || []).map(Number).includes(Number(index));
}

function stripId(kind, index) {
  return `${kind}:${index}`;
}

function basePath(kind, index) {
  return `/${kind}/${index}`;
}

module.exports = {
  KINDS,
  COUNTS,
  KIND_LABELS,
  KIND_SINGULAR,
  DEFAULT_SETTINGS,
  defaultScope,
  normalizeScope,
  defaultFade,
  parseDb,
  clampDb,
  formatDb,
  parseRanges,
  formatRanges,
  isProtectedBus,
  isSafeChannel,
  stripId,
  basePath,
};
