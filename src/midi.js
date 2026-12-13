/**
 * MIDI button mapping for the WING Custom Control buttons.
 *
 * The WING can assign a CC button to MIDI NOTE (PUSH) or MIDI CC (PUSH).
 * This module parses the raw MIDI message, matches it to a saved action and
 * validates the stored map. It runs in Node (tests, store) and in the
 * renderer (Web MIDI).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.WingMidi = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const ACTIONS = [
    { id: 'go', label: 'GO — next song' },
    { id: 'prev', label: 'PREV — previous song' },
    { id: 'undo', label: 'UNDO — last recall' },
    { id: 'stop', label: 'STOP — stop the fade' },
    { id: 'mains-out', label: 'Fade mains out' },
    { id: 'mains-restore', label: 'Restore mains' },
  ];
  const ACTION_IDS = new Set(ACTIONS.map((action) => action.id));

  function parseMidiMessage(data) {
    if (!data || data.length < 2) return null;
    const status = Number(data[0]);
    const kind = status & 0xf0;
    const channel = (status & 0x0f) + 1;
    if (kind === 0x90 || kind === 0x80) {
      const note = Number(data[1]);
      const velocity = Number(data[2] === undefined ? 0 : data[2]);
      if (!Number.isInteger(note) || note < 0 || note > 127) return null;
      return {
        type: 'note',
        channel,
        number: note,
        value: velocity,
        on: kind === 0x90 && velocity > 0,
      };
    }
    if (kind === 0xb0) {
      const cc = Number(data[1]);
      const value = Number(data[2] === undefined ? 0 : data[2]);
      if (!Number.isInteger(cc) || cc < 0 || cc > 127) return null;
      return { type: 'cc', channel, number: cc, value, on: value > 0 };
    }
    return null;
  }

  /**
   * A saved button fires on the press only. WING CC buttons must be set to
   * PUSH mode: a TOGGLE button sends the release on its second press and
   * would fire only every other time.
   */
  function matchMapping(mappings, message, device) {
    if (!message || !Array.isArray(mappings)) return null;
    if (message.type === 'note' && !message.on) return null;
    if (message.type === 'cc' && message.value <= 0) return null;
    return (
      mappings.find(
        (mapping) =>
          mapping &&
          mapping.type === message.type &&
          Number(mapping.channel) === message.channel &&
          Number(mapping.number) === message.number &&
          (!mapping.device || mapping.device === device),
      ) || null
    );
  }

  function describeMapping(mapping) {
    if (!mapping) return '—';
    const type = mapping.type === 'cc' ? 'CC' : 'Note';
    const port = mapping.device ? ` · ${mapping.device}` : '';
    return `${type} · Ch ${mapping.channel} · ${mapping.number}${port}`;
  }

  function actionLabel(id) {
    const found = ACTIONS.find((action) => action.id === id);
    return found ? found.label : String(id);
  }

  function mappingKey(mapping) {
    if (!mapping) return '';
    return `${mapping.type}:${mapping.channel}:${mapping.number}:${mapping.device || ''}`;
  }

  function newId() {
    try {
      if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
        return globalThis.crypto.randomUUID();
      }
    } catch {
      /* fall back below */
    }
    return `midi-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  }

  function sanitizeMappings(list) {
    if (!Array.isArray(list)) return [];
    const out = [];
    const seen = new Set();
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const action = String(item.action || '');
      if (!ACTION_IDS.has(action)) continue;
      const type = item.type === 'cc' ? 'cc' : item.type === 'note' ? 'note' : '';
      if (!type) continue;
      const channel = Number(item.channel);
      const number = Number(item.number);
      if (!Number.isInteger(channel) || channel < 1 || channel > 16) continue;
      if (!Number.isInteger(number) || number < 0 || number > 127) continue;
      const id = typeof item.id === 'string' && item.id ? item.id.slice(0, 80) : newId();
      const device = typeof item.device === 'string' ? item.device.trim().slice(0, 80) : '';
      const key = `${type}:${channel}:${number}:${device}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ id, action, type, channel, number, device });
      if (out.length >= 32) break;
    }
    return out;
  }

  return {
    ACTIONS,
    ACTION_IDS,
    parseMidiMessage,
    matchMapping,
    describeMapping,
    actionLabel,
    mappingKey,
    sanitizeMappings,
    newId,
  };
});
