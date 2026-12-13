'use strict';

const { parseDb } = require('./model');

/**
 * Parse a WING node dump. Example:
 *   fdr=-6.0,mute=0,pan=0,name=Vox,send.1.lvl=-oo,send.1.on=0,send.1.mode=PRE
 *
 * The dump is a flat, comma-separated list. Channel names can contain commas
 * and quotes, so we only match the exact top-level keys we need.
 */
function parseStripDump(text) {
  if (typeof text !== 'string' || !text) return { sends: {} };
  const out = { sends: {} };

  const fdr = matchKey(text, 'fdr');
  if (fdr !== null) out.fdr = parseDb(fdr);
  const mute = matchKey(text, 'mute');
  if (mute !== null) out.mute = Number.parseInt(mute, 10) ? 1 : 0;
  const pan = matchKey(text, 'pan');
  if (pan !== null) out.pan = Number.parseFloat(pan);
  const name = matchKey(text, 'name');
  if (name !== null) out.name = name.trim();

  const sendRe = /(?:^|,)send\.(\d+)\.(lvl|on|mode)=([^,]+)/g;
  let m;
  while ((m = sendRe.exec(text)) !== null) {
    const bus = Number(m[1]);
    if (!Number.isInteger(bus) || bus < 1 || bus > 16) continue;
    const key = m[2];
    const value = m[3].trim();
    if (!out.sends[bus]) out.sends[bus] = {};
    if (key === 'lvl') out.sends[bus].lvl = parseDb(value);
    else if (key === 'on') out.sends[bus].on = Number.parseInt(value, 10) ? 1 : 0;
    else if (key === 'mode') out.sends[bus].mode = value;
  }
  return out;
}

function matchKey(text, key) {
  const re = new RegExp(`(?:^|,)\\.*${key}=([^,]*)`);
  const m = text.match(re);
  return m ? m[1].trim() : null;
}

function dumpHasAnySend(text) {
  return /(?:^|,)send\.\d+\./.test(String(text || ''));
}

module.exports = { parseStripDump, dumpHasAnySend };
