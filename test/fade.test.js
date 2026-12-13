'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { FadeRunner } = require('../src/fade');

function flatten(batch) {
  const out = [];
  for (const node of batch) {
    for (const assignment of node.assignments) out.push({ base: node.base, ...assignment });
  }
  return out;
}

test('fade moves a fader and lands on the exact target', async () => {
  const writes = [];
  const finals = [];
  const runner = new FadeRunner({
    tickMs: 15,
    write: async (batch) => writes.push(...flatten(batch)),
    writeFinal: async (batch) => finals.push(...flatten(batch)),
  });
  const plan = {
    durationMs: 120,
    curve: 'linear',
    strips: [
      {
        id: 'ch:1',
        base: '/ch/1',
        durationMs: 120,
        fader: { from: -20, to: 0 },
        mute: null,
        pan: null,
        sends: [],
      },
    ],
  };
  await runner.run(plan);
  assert.equal(runner.isRunning, false);
  assert.ok(writes.some((item) => item.key === 'fdr' && item.value < 0 && item.value > -20));
  const finalFader = finals.find((item) => item.key === 'fdr');
  assert.equal(finalFader.value, 0);
});

test('mute-out dips the fader, mutes, and restores the fader', async () => {
  const finals = [];
  const writes = [];
  const runner = new FadeRunner({
    tickMs: 15,
    write: async (batch) => writes.push(...flatten(batch)),
    writeFinal: async (batch) => finals.push(...flatten(batch)),
  });
  const plan = {
    durationMs: 100,
    curve: 'linear',
    strips: [
      {
        id: 'ch:2',
        base: '/ch/2',
        durationMs: 100,
        fader: { from: -6, to: -6 },
        mute: { from: 0, to: 1 },
        pan: null,
        sends: [],
      },
    ],
  };
  await runner.run(plan);
  assert.ok(writes.some((item) => item.key === 'fdr' && item.value === -144));
  assert.ok(finals.some((item) => item.key === 'mute' && item.value === 1));
  assert.ok(finals.some((item) => item.key === 'fdr' && item.value === -6));
});

test('unmute starts at silence and fades up', async () => {
  const finals = [];
  const writes = [];
  const runner = new FadeRunner({
    tickMs: 15,
    write: async (batch) => writes.push(...flatten(batch)),
    writeFinal: async (batch) => finals.push(...flatten(batch)),
  });
  const plan = {
    durationMs: 100,
    curve: 'linear',
    strips: [
      {
        id: 'ch:3',
        base: '/ch/3',
        durationMs: 100,
        fader: { from: -6, to: -6 },
        mute: { from: 1, to: 0 },
        pan: null,
        sends: [],
      },
    ],
  };
  await runner.run(plan);
  assert.ok(finals.some((item) => item.key === 'mute' && item.value === 0));
  assert.ok(writes.some((item) => item.key === 'fdr' && item.value > -144));
});

test('cancel rejects the run and stops the timer', async () => {
  const runner = new FadeRunner({
    tickMs: 15,
    write: async () => {},
    writeFinal: async () => {},
  });
  const run = runner.run({
    durationMs: 500,
    curve: 'linear',
    strips: [
      {
        id: 'ch:4',
        base: '/ch/4',
        durationMs: 500,
        fader: { from: -20, to: 0 },
        sends: [],
      },
    ],
  });
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(runner.isRunning, true);
  runner.cancel();
  await assert.rejects(run, /Fade cancelled/);
  assert.equal(runner.isRunning, false);
});

test('instant plan writes final values and clears running state', async () => {
  const finals = [];
  const runner = new FadeRunner({
    writeFinal: async (batch) => finals.push(...flatten(batch)),
    write: async () => {},
  });
  await runner.run({
    durationMs: 0,
    strips: [{ id: 'ch:1', base: '/ch/1', durationMs: 0, fader: { from: -10, to: -3 }, sends: [] }],
  });
  assert.equal(runner.isRunning, false);
  assert.equal(finals.find((item) => item.key === 'fdr').value, -3);
});
