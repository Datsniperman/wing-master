'use strict';

const {
  KINDS,
  COUNTS,
  isProtectedBus,
  isSafeChannel,
  stripId,
  basePath,
} = require('./model');

/**
 * Turn a stored snapshot into recall targets.
 *
 * Safety rules are enforced here, before anything can be written:
 *  - A protected bus master is never a target.
 *  - A send to a protected bus is never a target.
 *  - A safe input channel is never a target.
 *  - Only scopes with recall=true and their enabled parts are targeted.
 */
function enumerateTargets(options) {
  const {
    snapshot,
    scope,
    iemBuses = [],
    safeChannels = [],
    counts = COUNTS,
    fade = { sec: 0, per: {} },
  } = options;

  const targets = [];
  const skipped = { iemBuses: 0, iemSends: 0, safeChannels: 0, outOfScope: 0 };

  if (!snapshot || typeof snapshot !== 'object') {
    return { targets, skipped };
  }

  for (const kind of KINDS) {
    if (!scope[kind] || !scope[kind].recall) continue;
    const data = (snapshot.data && snapshot.data[kind]) || snapshot[kind];
    if (!data || typeof data !== 'object') continue;
    const max = kind === 'dca' ? counts.dca || COUNTS.dca : counts[kind] || COUNTS[kind];

    for (let index = 1; index <= max; index += 1) {
      const saved = data[index] || data[String(index)];
      if (!saved || typeof saved !== 'object') continue;

      if (isSafeChannel(kind, index, safeChannels)) {
        skipped.safeChannels += 1;
        continue;
      }
      if (kind === 'bus' && isProtectedBus(index, iemBuses)) {
        skipped.iemBuses += 1;
        continue;
      }

      const target = {
        id: stripId(kind, index),
        kind,
        index,
        base: basePath(kind, index),
        durationMs: Math.max(0, Number(fade.per?.[kind] ?? fade.sec ?? 0) * 1000),
        fader: null,
        mute: null,
        pan: null,
        sends: [],
      };

      if (scope[kind].fader && Number.isFinite(Number(saved.fdr))) {
        target.fader = Number(saved.fdr);
      }
      if (scope[kind].mute && saved.mute !== undefined && saved.mute !== null) {
        target.mute = Number(saved.mute) ? 1 : 0;
      }
      if (scope[kind].pan && Number.isFinite(Number(saved.pan))) {
        target.pan = Number(saved.pan);
      }

      if ((kind === 'ch' || kind === 'aux') && scope[kind].sends && saved.sends) {
        for (const [busText, send] of Object.entries(saved.sends)) {
          const bus = Number(busText);
          if (!Number.isInteger(bus) || bus < 1 || bus > 16) continue;
          if (isProtectedBus(bus, iemBuses)) {
            skipped.iemSends += 1;
            continue;
          }
          if (!send || typeof send !== 'object') continue;
          const entry = { bus, lvl: null, on: null };
          if (Number.isFinite(Number(send.lvl))) entry.lvl = Number(send.lvl);
          if (send.on !== undefined && send.on !== null) entry.on = Number(send.on) ? 1 : 0;
          if (entry.lvl !== null || entry.on !== null) target.sends.push(entry);
        }
      }

      if (
        target.fader === null &&
        target.mute === null &&
        target.pan === null &&
        target.sends.length === 0
      ) {
        skipped.outOfScope += 1;
        continue;
      }
      targets.push(target);
    }
  }
  return { targets, skipped };
}

function nearlyEqual(a, b) {
  return Math.abs(Number(a) - Number(b)) < 0.005;
}

/**
 * Combine targets with the console's current values. Produces a fade plan for
 * the runner. Values whose current state is unknown are applied instantly, so
 * a fade never starts from a guessed position.
 */
function materializePlan(options) {
  const { targets, current = {}, durationMs, curve = 'smooth' } = options;
  const strips = [];
  const warnings = [];
  let instantCount = 0;

  for (const target of targets) {
    const cur = current[target.id] || {};
    const strip = {
      id: target.id,
      kind: target.kind,
      index: target.index,
      base: target.base,
      durationMs: target.durationMs,
      fader: null,
      mute: null,
      pan: null,
      sends: [],
    };
    const instant = [];
    const muteChanged =
      target.mute !== null && cur.mute !== undefined && cur.mute !== null
        ? Number(cur.mute) !== target.mute
        : false;
    const faderKnown = Number.isFinite(Number(cur.fdr));
    const panKnown = Number.isFinite(Number(cur.pan));
    const muteKnown = cur.mute !== undefined && cur.mute !== null;

    if (target.fader !== null) {
      const faderDiffers = faderKnown && !nearlyEqual(cur.fdr, target.fader);
      // Keep the fader in the plan when a mute transition needs a fade dip.
      if (!faderKnown) {
        instant.push({ key: 'fdr', value: target.fader, type: 'f' });
        instantCount += 1;
      } else if (faderDiffers || (muteChanged && target.mute === 1)) {
        strip.fader = { from: Number(cur.fdr), to: target.fader };
      }
    }
    if (target.pan !== null) {
      if (!panKnown) {
        instant.push({ key: 'pan', value: target.pan, type: 'f' });
        instantCount += 1;
      } else if (!nearlyEqual(cur.pan, target.pan)) {
        strip.pan = { from: Number(cur.pan), to: target.pan };
      }
    }
    if (target.mute !== null) {
      if (!muteKnown) {
        instant.push({ key: 'mute', value: target.mute, type: 'i' });
        instantCount += 1;
      } else if (Number(cur.mute) !== target.mute) {
        strip.mute = { from: Number(cur.mute) ? 1 : 0, to: target.mute };
        if (strip.fader === null && faderKnown) {
          // Keep the fader for a click-free dip or fade-in, even when the
          // fader is not in the song scope and does not move.
          strip.fader = {
            from: Number(cur.fdr),
            to: target.fader !== null ? target.fader : Number(cur.fdr),
          };
        }
      }
    }

    for (const sendTarget of target.sends) {
      const curSend = (cur.sends && cur.sends[sendTarget.bus]) || {};
      const send = { bus: sendTarget.bus, lvl: null, on: null };
      const lvlKnown = Number.isFinite(Number(curSend.lvl));
      const onKnown = curSend.on !== undefined && curSend.on !== null;
      const onChanged =
        target.on !== null && onKnown ? Number(curSend.on) !== target.on : false;

      if (sendTarget.lvl !== null) {
        if (!lvlKnown) {
          instant.push({ key: `send.${sendTarget.bus}.lvl`, value: sendTarget.lvl, type: 'f' });
          instantCount += 1;
        } else if (
          !nearlyEqual(curSend.lvl, sendTarget.lvl) ||
          (onChanged && sendTarget.on === 1)
        ) {
          send.lvl = { from: Number(curSend.lvl), to: sendTarget.lvl };
        }
      }
      if (sendTarget.on !== null) {
        if (!onKnown) {
          instant.push({ key: `send.${sendTarget.bus}.on`, value: sendTarget.on, type: 'i' });
          instantCount += 1;
        } else if (onChanged) {
          send.on = { from: Number(curSend.on) ? 1 : 0, to: sendTarget.on };
          if (send.lvl === null && lvlKnown && sendTarget.lvl !== null) {
            send.lvl = { from: Number(curSend.lvl), to: sendTarget.lvl };
          }
        }
      }
      if (send.lvl || send.on) strip.sends.push(send);
    }

    if (!strip.fader && !strip.pan && !strip.mute && !strip.sends.length && !instant.length) {
      continue;
    }
    if (instant.length) strip.instant = instant;
    if (strip.mute && strip.mute.from === null) warnings.push(`${target.id}: mute applied without a fade`);
    strips.push(strip);
  }

  const maxDuration = Math.max(
    0,
    durationMs !== undefined ? Number(durationMs) : 0,
    ...strips.map((s) => Number(s.durationMs) || 0),
  );
  const plan = {
    strips,
    durationMs: maxDuration,
    curve,
    createdAt: Date.now(),
    instantCount,
  };
  plan.stats = summarizePlan(plan);
  return { plan, warnings };
}

function valuesInStrip(strip) {
  let n = 0;
  if (strip.fader) n += 1;
  if (strip.mute) n += 1;
  if (strip.pan) n += 1;
  for (const send of strip.sends) {
    if (send.lvl) n += 1;
    if (send.on) n += 1;
  }
  if (strip.instant) n += strip.instant.length;
  return n;
}

function summarizePlan(plan) {
  const strips = plan?.strips || [];
  let values = 0;
  let moving = 0;
  for (const strip of strips) {
    values += valuesInStrip(strip);
    if (strip.fader || strip.pan || strip.mute || strip.sends.length) moving += 1;
  }
  return { strips: strips.length, values, moving, durationMs: plan?.durationMs || 0 };
}

function countTargetValues(target) {
  let count = 0;
  if (target.fader !== null) count += 1;
  if (target.mute !== null) count += 1;
  if (target.pan !== null) count += 1;
  for (const send of target.sends) {
    if (send.lvl !== null) count += 1;
    if (send.on !== null) count += 1;
  }
  return count;
}

/**
 * Describe what a song recall will write, without touching the console.
 * The UI uses this so the engineer can see the scope and the IEM exclusions
 * before a show.
 */
function previewRecall(options = {}) {
  const { targets, skipped } = enumerateTargets({
    snapshot: options.snapshot,
    scope: options.scope,
    iemBuses: options.iemBuses || [],
    safeChannels: options.safeChannels || [],
    counts: options.counts || COUNTS,
    fade: options.fade || { sec: 0, per: {} },
  });
  const kinds = {};
  let values = 0;
  for (const target of targets) {
    const count = countTargetValues(target);
    values += count;
    if (!kinds[target.kind]) kinds[target.kind] = { strips: 0, values: 0 };
    kinds[target.kind].strips += 1;
    kinds[target.kind].values += count;
  }
  const fade = options.fade || { sec: 0, per: {} };
  // Only a group that is actually in this recall can set the fade length.
  const activeKinds = new Set(targets.map((target) => target.kind));
  const durations = KINDS.filter((kind) => activeKinds.has(kind))
    .map((kind) => Number(fade.per?.[kind] ?? fade.sec ?? 0))
    .filter((value) => Number.isFinite(value) && value >= 0);
  const durationSec = durations.length ? Math.max(...durations) : 0;
  return {
    strips: targets.length,
    values,
    kinds,
    skipped,
    durationMs: Math.round(durationSec * 1000),
  };
}

/**
 * Build an undo plan by swapping every known from/to pair. Instant writes
 * (unknown start) cannot be undone and are dropped.
 */
function invertPlan(plan) {
  const strips = [];
  for (const strip of plan.strips) {
    const inverted = {
      id: strip.id,
      kind: strip.kind,
      index: strip.index,
      base: strip.base,
      durationMs: strip.durationMs,
      fader: strip.fader ? { from: strip.fader.to, to: strip.fader.from } : null,
      pan: strip.pan ? { from: strip.pan.to, to: strip.pan.from } : null,
      mute: strip.mute ? { from: strip.mute.to, to: strip.mute.from } : null,
      sends: strip.sends.map((send) => ({
        bus: send.bus,
        lvl: send.lvl ? { from: send.lvl.to, to: send.lvl.from } : null,
        on: send.on ? { from: send.on.to, to: send.on.from } : null,
      })),
    };
    if (inverted.fader || inverted.pan || inverted.mute || inverted.sends.length) strips.push(inverted);
  }
  if (!strips.length) return null;
  const out = {
    strips,
    durationMs: plan.durationMs,
    curve: plan.curve,
    createdAt: Date.now(),
  };
  out.stats = summarizePlan(out);
  return out;
}

module.exports = {
  enumerateTargets,
  previewRecall,
  materializePlan,
  summarizePlan,
  invertPlan,
};
