'use strict';

/**
 * Smooth, sample-based scene fader.
 *
 * WING has no native OSC scene crossfade. This engine writes interpolated
 * fader/pan/send values at a fixed tick rate, then lands exact final values.
 * Mute and send-on changes are turned into gain dips so they do not click.
 */
class FadeRunner {
  constructor(options = {}) {
    this.tickMs = Math.max(20, Number(options.tickMs) || 66);
    this.now = options.now || (() => Date.now());
    this.write = options.write || (async () => {});
    this.writeFinal = options.writeFinal || this.write;
    this.onTick = options.onTick || (() => {});
    this.timer = null;
    this.running = false;
    this.currentPlan = null;
  }

  get isRunning() {
    return this.running;
  }

  async run(plan, callbacks = {}) {
    if (this.running) throw new Error('A fade is already running');
    if (!plan || !plan.strips || !plan.strips.length) {
      if (callbacks.onDone) callbacks.onDone({ skipped: true });
      return;
    }
    this.running = true;
    this.currentPlan = plan;
    this._cancelled = false;

    try {
      if (!plan.durationMs || plan.durationMs <= 0) {
        await this.writeFinal(collectAll(plan));
        this.running = false;
        if (callbacks.onProgress) callbacks.onProgress({ progress: 1, elapsedMs: 0, remainingMs: 0 });
        if (callbacks.onDone) callbacks.onDone({ durationMs: 0 });
        return;
      }

      const startAt = this.now();
      const animations = [];
      const starts = [];
      const ends = [];
      const lastValues = new Map();

      for (const strip of plan.strips) {
        const duration = Math.max(0, Number(strip.durationMs) || 0);
        let fader = strip.fader ? { ...strip.fader } : null;
        let pan = strip.pan ? { ...strip.pan } : null;
        let mute = strip.mute ? { ...strip.mute } : null;

        if (fader && duration > 0) {
          animations.push({
            base: strip.base,
            key: 'fdr',
            type: 'f',
            from: Number(fader.from),
            to: Number(fader.to),
            duration,
            last: null,
          });
        }
        if (pan && duration > 0) {
          animations.push({
            base: strip.base,
            key: 'pan',
            type: 'f',
            from: Number(pan.from),
            to: Number(pan.to),
            duration,
            last: null,
          });
        }

        if (mute && mute.from !== null && mute.to !== mute.from && fader && duration > 0) {
          if (mute.to === 1) {
            // Dip the fader, then mute and put the fader back for the next unmute.
            const restore = Number(fader.to);
            const anim = animations.find((a) => a.base === strip.base && a.key === 'fdr');
            if (anim) anim.to = -144;
            ends.push({ base: strip.base, key: 'mute', type: 'i', value: 1 });
            if (restore > -143.9) {
              ends.push({ base: strip.base, key: 'fdr', type: 'f', value: restore });
            }
            mute = null;
            fader = null;
          } else {
            starts.push({ base: strip.base, key: 'mute', type: 'i', value: 0 });
            starts.push({ base: strip.base, key: 'fdr', type: 'f', value: -144 });
            const anim = animations.find((a) => a.base === strip.base && a.key === 'fdr');
            if (anim) {
              anim.from = -144;
              anim.to = Number(strip.fader.to);
            }
            mute = null;
            fader = null;
          }
        }
        if (mute) {
          if (mute.to === 1) ends.push({ base: strip.base, key: 'mute', type: 'i', value: 1 });
          else starts.push({ base: strip.base, key: 'mute', type: 'i', value: 0 });
        }

        for (const send of strip.sends) {
          let lvl = send.lvl ? { ...send.lvl } : null;
          let on = send.on ? { ...send.on } : null;
          const keyLvl = `send.${send.bus}.lvl`;
          const keyOn = `send.${send.bus}.on`;
          if (lvl && duration > 0) {
            animations.push({
              base: strip.base,
              key: keyLvl,
              type: 'f',
              from: Number(lvl.from),
              to: Number(lvl.to),
              duration,
              last: null,
            });
          }
          if (on && on.from !== null && on.to !== on.from && lvl && duration > 0) {
            if (on.to === 1) {
              starts.push({ base: strip.base, key: keyOn, type: 'i', value: 1 });
              starts.push({ base: strip.base, key: keyLvl, type: 'f', value: -144 });
              const anim = animations.find((a) => a.base === strip.base && a.key === keyLvl);
              if (anim) {
                anim.from = -144;
                anim.to = Number(send.lvl.to);
              }
            } else {
              const restore = Number(lvl.to);
              const anim = animations.find((a) => a.base === strip.base && a.key === keyLvl);
              if (anim) anim.to = -144;
              ends.push({ base: strip.base, key: keyOn, type: 'i', value: 0 });
              if (restore > -143.9) {
                ends.push({ base: strip.base, key: keyLvl, type: 'f', value: restore });
              }
            }
            on = null;
            lvl = null;
          }
          if (on) {
            if (on.to === 1) starts.push({ base: strip.base, key: keyOn, type: 'i', value: 1 });
            else ends.push({ base: strip.base, key: keyOn, type: 'i', value: 0 });
          }
        }
      }

      // Apply instant/unknown values and any start actions in one acknowledged write.
      const startBatch = groupAssignments([
        ...(plan.strips.flatMap((s) => (s.instant || []).map((a) => ({ base: s.base, ...a }))) || []),
        ...starts,
      ]);
      const finished = this._completion(callbacks);
      finished.catch(() => {});
      if (startBatch.length) await this.writeFinal(startBatch);
      if (this._cancelled) throw new Error('Fade cancelled');

      const maxDuration = Math.max(plan.durationMs, ...animations.map((a) => a.duration), 0);
      const tick = () => {
        if (this._cancelled) return;
        const elapsed = this.now() - startAt;
        const changed = [];
        for (const anim of animations) {
          const raw = anim.duration <= 0 ? 1 : Math.min(1, elapsed / anim.duration);
          const eased = applyCurve(raw, plan.curve);
          const value = anim.from + (anim.to - anim.from) * eased;
          if (anim.last === null || Math.abs(value - anim.last) >= 0.005 || raw >= 1) {
            anim.last = value;
            changed.push({
              base: anim.base,
              key: anim.key,
              type: anim.type,
              value: raw >= 1 ? anim.to : value,
            });
          }
        }
        if (changed.length) {
          this.write(groupAssignments(changed)).catch(() => {});
        }
        const progress = maxDuration <= 0 ? 1 : Math.min(1, elapsed / maxDuration);
        if (callbacks.onProgress) {
          callbacks.onProgress({
            progress,
            elapsedMs: Math.round(elapsed),
            remainingMs: Math.max(0, Math.round(maxDuration - elapsed)),
          });
        }
        this.onTick({ progress, elapsedMs: elapsed });
        if (elapsed >= maxDuration) {
          clearInterval(this.timer);
          this.timer = null;
          this._finish(plan, ends, callbacks).catch((err) => {
            this.running = false;
            if (callbacks.onError) callbacks.onError(err);
            if (this._reject) this._reject(err);
            this._resolve = null;
            this._reject = null;
          });
        }
      };

      this._tick = tick;
      tick();
      if (!this.timer && this.running) {
        this.timer = setInterval(tick, this.tickMs);
      }
      return await finished;
    } catch (err) {
      this.running = false;
      this._resolve = null;
      this._reject = null;
      this._callbacks = null;
      throw err;
    }
  }

  _completion(callbacks) {
    return new Promise((resolve, reject) => {
      this._resolve = resolve;
      this._reject = reject;
      this._callbacks = callbacks || {};
    });
  }

  async _finish(plan, ends, callbacks) {
    const finalAssignments = [];
    for (const strip of plan.strips) {
      if (strip.instant) {
        // Instant values were applied at the start. Include them again so the
        // final state is exact even if a packet was lost.
        for (const item of strip.instant) finalAssignments.push({ base: strip.base, ...item });
      }
      if (strip.fader) finalAssignments.push({ base: strip.base, key: 'fdr', type: 'f', value: strip.fader.to });
      if (strip.pan) finalAssignments.push({ base: strip.base, key: 'pan', type: 'f', value: strip.pan.to });
      if (strip.mute) finalAssignments.push({ base: strip.base, key: 'mute', type: 'i', value: strip.mute.to });
      for (const send of strip.sends) {
        if (send.lvl) finalAssignments.push({ base: strip.base, key: `send.${send.bus}.lvl`, type: 'f', value: send.lvl.to });
        if (send.on) finalAssignments.push({ base: strip.base, key: `send.${send.bus}.on`, type: 'i', value: send.on.to });
      }
    }
    for (const item of ends) finalAssignments.push(item);
    await this.writeFinal(groupAssignments(finalAssignments));
    this.running = false;
    if (callbacks.onProgress) callbacks.onProgress({ progress: 1, elapsedMs: plan.durationMs, remainingMs: 0 });
    if (callbacks.onDone) callbacks.onDone({ durationMs: plan.durationMs });
    if (this._resolve) this._resolve({ durationMs: plan.durationMs });
    this._resolve = null;
    this._reject = null;
    this._callbacks = null;
  }

  cancel() {
    this._cancelled = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.running = false;
    if (this._reject) this._reject(new Error('Fade cancelled'));
    this._resolve = null;
    this._reject = null;
  }
}

function applyCurve(t, curve) {
  const p = Math.max(0, Math.min(1, t));
  if (curve === 'linear') return p;
  if (curve === 'smooth') return p * p * (3 - 2 * p);
  return p;
}

function groupAssignments(list) {
  const map = new Map();
  for (const item of list) {
    if (!item || !item.key) continue;
    if (!map.has(item.base)) map.set(item.base, []);
    map.get(item.base).push({ key: item.key, value: item.value, type: item.type });
  }
  return [...map.entries()].map(([base, assignments]) => ({ base, assignments }));
}

function collectAll(plan) {
  const batch = [];
  for (const strip of plan.strips) {
    const assignments = [];
    for (const item of strip.instant || []) assignments.push({ ...item });
    if (strip.fader) assignments.push({ key: 'fdr', value: strip.fader.to, type: 'f' });
    if (strip.pan) assignments.push({ key: 'pan', value: strip.pan.to, type: 'f' });
    if (strip.mute) assignments.push({ key: 'mute', value: strip.mute.to, type: 'i' });
    for (const send of strip.sends) {
      if (send.lvl) assignments.push({ key: `send.${send.bus}.lvl`, value: send.lvl.to, type: 'f' });
      if (send.on) assignments.push({ key: `send.${send.bus}.on`, value: send.on.to, type: 'i' });
    }
    if (assignments.length) batch.push({ base: strip.base, assignments });
  }
  return batch;
}

module.exports = {
  FadeRunner,
  groupAssignments,
  collectAll,
  applyCurve,
};
