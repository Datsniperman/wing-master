'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  parseMidiMessage,
  matchMapping,
  describeMapping,
  sanitizeMappings,
} = require('../src/midi');

const noteOn = [0x90, 60, 127];
const noteOff = [0x80, 60, 0];
const ccPress = [0xb0, 20, 127];
const ccRelease = [0xb0, 20, 0];

test('MIDI note and CC messages are parsed with channel and value', () => {
  assert.deepEqual(parseMidiMessage(noteOn), {
    type: 'note',
    channel: 1,
    number: 60,
    value: 127,
    on: true,
  });
  assert.equal(parseMidiMessage(noteOff).on, false);
  assert.deepEqual(parseMidiMessage([0x93, 61, 100]), {
    type: 'note',
    channel: 4,
    number: 61,
    value: 100,
    on: true,
  });
  assert.deepEqual(parseMidiMessage(ccPress), {
    type: 'cc',
    channel: 1,
    number: 20,
    value: 127,
    on: true,
  });
  assert.equal(parseMidiMessage([0xf8]), null);
  assert.equal(parseMidiMessage(null), null);
});

test('a mapping fires on the button press, not the release', () => {
  const mappings = [{ id: '1', action: 'go', type: 'note', channel: 1, number: 60 }];
  assert.equal(matchMapping(mappings, parseMidiMessage(noteOn)).action, 'go');
  assert.equal(matchMapping(mappings, parseMidiMessage(noteOff)), null);
  assert.equal(matchMapping(mappings, parseMidiMessage([0x91, 60, 127])), null);
  assert.equal(matchMapping(mappings, parseMidiMessage([0x90, 61, 127])), null);
});

test('a learned mapping only fires from its own MIDI port', () => {
  const mappings = [
    { id: '1', action: 'go', type: 'note', channel: 1, number: 60, device: 'WING MIDI control' },
  ];
  assert.equal(matchMapping(mappings, parseMidiMessage(noteOn), 'WING MIDI control').action, 'go');
  assert.equal(matchMapping(mappings, parseMidiMessage(noteOn), 'Stage keyboard'), null);
  const anyPort = [{ id: '2', action: 'prev', type: 'note', channel: 1, number: 61 }];
  assert.equal(matchMapping(anyPort, parseMidiMessage([0x90, 61, 127]), 'Stage keyboard').action, 'prev');
});

test('a CC mapping fires on press and ignores release', () => {
  const mappings = [{ id: '1', action: 'undo', type: 'cc', channel: 1, number: 20 }];
  assert.equal(matchMapping(mappings, parseMidiMessage(ccPress)).action, 'undo');
  assert.equal(matchMapping(mappings, parseMidiMessage(ccRelease)), null);
});

test('the same note can be mapped on two different MIDI ports', () => {
  const clean = sanitizeMappings([
    { action: 'go', type: 'note', channel: 1, number: 60, device: 'WING MIDI control' },
    { action: 'prev', type: 'note', channel: 1, number: 60, device: 'Footswitch' },
    { action: 'undo', type: 'note', channel: 1, number: 60, device: 'WING MIDI control' },
  ]);
  assert.equal(clean.length, 2);
  assert.deepEqual(
    clean.map((mapping) => mapping.device),
    ['WING MIDI control', 'Footswitch'],
  );
});

test('mapping validation drops bad actions, ranges and duplicate buttons', () => {
  const clean = sanitizeMappings([
    { action: 'go', type: 'note', channel: 1, number: 60 },
    { action: 'go', type: 'note', channel: 1, number: 60, id: 'duplicate' },
    { action: 'not-an-action', type: 'note', channel: 2, number: 61 },
    { action: 'prev', type: 'cc', channel: 17, number: 20 },
    { action: 'undo', type: 'cc', channel: 16, number: 128 },
    { action: 'stop', type: 'note', channel: 16, number: 127, id: 'keep' },
  ]);
  assert.equal(clean.length, 2);
  assert.equal(clean[0].action, 'go');
  assert.equal(clean[1].id, 'keep');
  assert.equal(describeMapping(clean[0]), 'Note · Ch 1 · 60');
  const withPort = sanitizeMappings([
    { action: 'go', type: 'note', channel: 1, number: 60, device: '  WING MIDI control  ' },
  ]);
  assert.equal(withPort[0].device, 'WING MIDI control');
  assert.equal(describeMapping(withPort[0]), 'Note · Ch 1 · 60 · WING MIDI control');
});
