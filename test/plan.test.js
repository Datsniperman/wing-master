'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { defaultScope } = require('../src/model');
const { enumerateTargets, previewRecall, materializePlan, invertPlan } = require('../src/plan');

function baseSnapshot() {
  return {
    data: {
      ch: {
        1: {
          fdr: -6,
          mute: 0,
          pan: 0,
          sends: {
            1: { lvl: -10, on: 1, mode: 'PRE' },
            5: { lvl: -8, on: 1, mode: 'PRE' },
          },
        },
        2: { fdr: -12, mute: 0, pan: 0 },
        40: { fdr: -20, mute: 0, pan: 0 },
      },
      bus: {
        1: { fdr: -3, mute: 0 },
        5: { fdr: -1, mute: 0 },
      },
      main: { 1: { fdr: 0, mute: 0 } },
      dca: { 1: { fdr: -6, mute: 0 } },
    },
  };
}

test('protected IEM buses and safe channels never become targets', () => {
  const scope = defaultScope();
  scope.dca.save = true;
  scope.dca.recall = true;
  const result = enumerateTargets({
    snapshot: baseSnapshot(),
    scope,
    iemBuses: [5],
    safeChannels: [40],
  });
  const ids = result.targets.map((target) => target.id);
  assert.ok(!ids.includes('bus:5'));
  assert.ok(!ids.includes('ch:40'));
  assert.ok(ids.includes('bus:1'));
  assert.ok(ids.includes('main:1'));
  assert.ok(ids.includes('dca:1'));
  const channel1 = result.targets.find((target) => target.id === 'ch:1');
  assert.ok(!channel1.sends.some((send) => send.bus === 5));
  assert.equal(result.skipped.iemBuses, 1);
  assert.equal(result.skipped.iemSends, 1);
  assert.equal(result.skipped.safeChannels, 1);
});

test('materializePlan uses current values and skips equal values', () => {
  const scope = defaultScope();
  const { targets } = enumerateTargets({
    snapshot: baseSnapshot(),
    scope,
    iemBuses: [5],
    safeChannels: [40],
  });
  const current = {
    'ch:1': { fdr: -20, mute: 0, pan: 0, sends: { 1: { lvl: -10, on: 1, mode: 'PRE' } } },
    'ch:2': { fdr: -12, mute: 0, pan: 0 },
    'bus:1': { fdr: 2, mute: 0 },
    'main:1': { fdr: 0, mute: 0 },
  };
  const { plan } = materializePlan({ targets, current, durationMs: 3000, curve: 'smooth' });
  const ch1 = plan.strips.find((strip) => strip.id === 'ch:1');
  assert.equal(ch1.fader.from, -20);
  assert.equal(ch1.fader.to, -6);
  assert.equal(ch1.sends.length, 1);
  assert.equal(ch1.sends[0].bus, 1);
  const bus1 = plan.strips.find((strip) => strip.id === 'bus:1');
  assert.equal(bus1.fader.from, 2);
  const main = plan.strips.find((strip) => strip.id === 'main:1');
  assert.equal(main, undefined, 'unchanged strips are not written');
});

test('a mute change keeps the fader in the plan for a click-free dip', () => {
  const snapshot = { data: { ch: { 1: { fdr: -6, mute: 1 } } } };
  const scope = defaultScope();
  const { targets } = enumerateTargets({ snapshot, scope, iemBuses: [], safeChannels: [] });
  const { plan } = materializePlan({
    targets,
    current: { 'ch:1': { fdr: -6, mute: 0 } },
    durationMs: 2000,
  });
  const strip = plan.strips[0];
  assert.ok(strip.mute);
  assert.ok(strip.fader);
  assert.equal(strip.fader.from, -6);
  assert.equal(strip.fader.to, -6);
});

test('a mute-only scope still adds the current fader for the dip', () => {
  const snapshot = { data: { ch: { 1: { fdr: -6, mute: 1 } } } };
  const scope = defaultScope();
  scope.ch.fader = false;
  const { targets } = enumerateTargets({ snapshot, scope, iemBuses: [], safeChannels: [] });
  assert.equal(targets[0].fader, null);
  const { plan } = materializePlan({
    targets,
    current: { 'ch:1': { fdr: -6, mute: 0 } },
    durationMs: 2000,
  });
  const strip = plan.strips[0];
  assert.ok(strip.mute);
  assert.deepEqual(strip.fader, { from: -6, to: -6 });
});

test('previewRecall counts values and IEM exclusions without a console', () => {
  const result = previewRecall({
    snapshot: baseSnapshot(),
    scope: defaultScope(),
    iemBuses: [5],
    safeChannels: [40],
    fade: { sec: 2, per: { bus: 5 } },
  });
  assert.equal(result.strips, 4);
  assert.equal(result.kinds.ch.strips, 2);
  assert.equal(result.kinds.ch.values, 8);
  assert.equal(result.kinds.bus.strips, 1);
  assert.equal(result.skipped.iemBuses, 1);
  assert.equal(result.skipped.iemSends, 1);
  assert.equal(result.skipped.safeChannels, 1);
  assert.equal(result.durationMs, 5000, 'the longest group override wins');
});

test('preview ignores fade overrides for groups that are not recalled', () => {
  const scope = defaultScope();
  scope.bus.recall = false;
  const result = previewRecall({
    snapshot: baseSnapshot(),
    scope,
    iemBuses: [5],
    fade: { sec: 2, per: { bus: 10 } },
  });
  assert.equal(result.durationMs, 2000, 'a disabled group cannot set the fade');
});

test('invertPlan swaps every known value', () => {
  const plan = {
    durationMs: 1000,
    strips: [
      {
        id: 'ch:1',
        base: '/ch/1',
        durationMs: 1000,
        fader: { from: -20, to: -6 },
        mute: { from: 0, to: 1 },
        pan: { from: 0, to: 10 },
        sends: [{ bus: 1, lvl: { from: -10, to: -4 }, on: { from: 1, to: 0 } }],
      },
    ],
  };
  const undo = invertPlan(plan);
  const strip = undo.strips[0];
  assert.deepEqual(strip.fader, { from: -6, to: -20 });
  assert.deepEqual(strip.mute, { from: 1, to: 0 });
  assert.deepEqual(strip.pan, { from: 10, to: 0 });
  assert.deepEqual(strip.sends[0].lvl, { from: -4, to: -10 });
  assert.deepEqual(strip.sends[0].on, { from: 0, to: 1 });
});
