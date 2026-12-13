'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildShowCheck } = require('../src/check');
const { defaultScope } = require('../src/model');

function readyData() {
  return {
    settings: {
      iemBuses: [5, 6],
      safeChannels: [40],
      tickMs: 66,
    },
    iemAnchor: {
      createdAt: Date.now(),
      buses: { 5: { fdr: -6, mute: 0 }, 6: { fdr: -8, mute: 0 } },
      sends: {},
    },
    songs: [
      {
        name: 'Opener',
        scope: defaultScope(),
        fade: { sec: 3, per: {} },
        snapshot: {
          createdAt: Date.now(),
          data: {
            ch: { 1: { fdr: -6, mute: 0, pan: 0 } },
            bus: { 1: { fdr: -3, mute: 0 } },
          },
        },
      },
    ],
  };
}

function readyStatus() {
  return { connected: true, host: '192.168.1.62', name: 'WING', latencyMs: 12, readOnly: false };
}

function readyScan() {
  return {
    complete: true,
    at: Date.now(),
    buses: [5, 6],
    rows: [{ kind: 'ch', index: 1, bus: 5, on: 1, mode: 'PRE', lvl: -10 }],
  };
}

test('a show with a scan, anchor and captured songs is ready', () => {
  const result = buildShowCheck({
    data: readyData(),
    status: readyStatus(),
    scan: readyScan(),
  });
  assert.equal(result.ok, true);
  assert.equal(result.fails, 0);
  assert.equal(result.score, 100);
  assert.ok(result.checks.some((check) => check.id === 'scan' && check.level === 'ok'));
});

test('a POST-fader IEM send blocks readiness', () => {
  const scan = readyScan();
  scan.rows[0].mode = 'POST';
  const result = buildShowCheck({ data: readyData(), status: readyStatus(), scan });
  assert.equal(result.ok, false);
  const check = result.checks.find((item) => item.id === 'scan');
  assert.equal(check.level, 'fail');
  assert.match(check.title, /not PRE/);
});

test('missing scan, missing IEM buses and uncaptured songs are reported', () => {
  const data = readyData();
  data.settings.iemBuses = [];
  data.songs[0].snapshot = null;
  const result = buildShowCheck({ data, status: { connected: false }, scan: null });
  assert.equal(result.ok, false);
  const ids = result.checks.map((check) => check.id);
  assert.ok(ids.includes('connection'));
  assert.ok(ids.includes('iem'));
  assert.ok(ids.includes('songs'));
  assert.deepEqual(
    result.checks.filter((check) => check.level === 'fail').map((check) => check.id).sort(),
    ['connection', 'iem', 'songs'],
  );
});

test('a song with an empty recall scope is reported', () => {
  const data = readyData();
  for (const kind of Object.keys(data.songs[0].scope)) {
    data.songs[0].scope[kind].recall = false;
  }
  const result = buildShowCheck({ data, status: readyStatus(), scan: readyScan() });
  assert.equal(result.ok, false);
  assert.ok(result.checks.some((check) => check.id === 'scope' && check.level === 'fail'));
});

test('the scan and the anchor must cover every protected bus', () => {
  const scan = readyScan();
  scan.buses = [5];
  const missingScan = buildShowCheck({ data: readyData(), status: readyStatus(), scan });
  assert.equal(missingScan.checks.find((check) => check.id === 'scan').level, 'fail');
  assert.match(missingScan.checks.find((check) => check.id === 'scan').title, /Bus 6/);

  const data = readyData();
  delete data.iemAnchor.buses[6];
  const unguarded = buildShowCheck({ data, status: readyStatus(), scan: readyScan(), guardScenes: false });
  assert.equal(unguarded.checks.find((check) => check.id === 'anchor').level, 'warn');
  const guarded = buildShowCheck({ data, status: readyStatus(), scan: readyScan(), guardScenes: true });
  assert.equal(guarded.checks.find((check) => check.id === 'anchor').level, 'fail');
});

test('the show check reports mapped MIDI buttons and their port', () => {
  const data = readyData();
  data.settings.midiMappings = [
    { id: 'm1', action: 'go', type: 'note', channel: 1, number: 60, device: 'WING MIDI control' },
  ];
  const ownPort = buildShowCheck({
    data,
    status: readyStatus(),
    scan: readyScan(),
    midi: { enabled: true, inputs: ['WING MIDI control'] },
  });
  assert.equal(ownPort.checks.find((check) => check.id === 'midi').level, 'ok');

  const otherPort = buildShowCheck({
    data,
    status: readyStatus(),
    scan: readyScan(),
    midi: { enabled: true, inputs: ['Stage keyboard'] },
  });
  assert.equal(otherPort.checks.find((check) => check.id === 'midi').level, 'warn');
  assert.match(otherPort.checks.find((check) => check.id === 'midi').title, /WING MIDI control/);

  const off = buildShowCheck({ data, status: readyStatus(), scan: readyScan(), midi: { enabled: false } });
  assert.equal(off.checks.find((check) => check.id === 'midi').level, 'warn');
  assert.equal(off.checks.find((check) => check.id === 'midi').action, 'midi');
});

test('DCA recall is called out as an IEM risk', () => {
  const data = readyData();
  data.songs[0].scope.dca.recall = true;
  const result = buildShowCheck({ data, status: readyStatus(), scan: readyScan() });
  const check = result.checks.find((item) => item.id === 'dca');
  assert.equal(check.level, 'warn');
  assert.match(check.detail, /DCA/);
});

test('a slow link adds a warning but does not fail the show', () => {
  const status = readyStatus();
  status.latencyMs = 240;
  const result = buildShowCheck({ data: readyData(), status, scan: readyScan() });
  assert.equal(result.ok, true);
  assert.equal(result.warns, 1);
  assert.ok(result.score < 100);
});
