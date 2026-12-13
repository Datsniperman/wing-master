'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { encodeOsc, decodeOsc, formatBulkValue } = require('../src/osc');
const { parseStripDump } = require('../src/dump');

test('OSC round trip keeps strings, floats and ints', () => {
  const packet = encodeOsc('/ch/1', [
    { type: 'f', value: -6.5 },
    { type: 'i', value: 1 },
    { type: 's', value: 'Lead Vox' },
  ]);
  const decoded = decodeOsc(packet);
  assert.equal(decoded.address, '/ch/1');
  assert.deepEqual(
    decoded.args.map((arg) => [arg.type, arg.value]),
    [
      ['f', -6.5],
      ['i', 1],
      ['s', 'Lead Vox'],
    ],
  );
});

test('OSC string padding works for 4-byte boundaries', () => {
  for (const text of ['a', 'ab', 'abc', 'abcd', 'abcde']) {
    const packet = encodeOsc('/test', [{ type: 's', value: text }]);
    assert.equal(packet.length % 4, 0);
    assert.equal(decodeOsc(packet).args[0].value, text);
  }
});

test('WING GET reply shape is decoded', () => {
  const packet = encodeOsc('/ch/1/fdr', [
    { type: 's', value: '0.0' },
    { type: 'f', value: 0.671875 },
    { type: 'f', value: 0 },
  ]);
  const decoded = decodeOsc(packet);
  assert.equal(decoded.types, 'sff');
  assert.equal(decoded.args[2].value, 0);
});

test('dump parser reads fader, mute, pan and sends', () => {
  const dump =
    'in.set.trim=0.0,name=Lead Vox,mute=0,fdr=-6.5,pan=-20,send.1.lvl=-10.0,send.1.on=1,send.1.mode=PRE,send.5.lvl=-oo,send.5.on=0,send.5.mode=POST';
  const parsed = parseStripDump(dump);
  assert.equal(parsed.fdr, -6.5);
  assert.equal(parsed.mute, 0);
  assert.equal(parsed.pan, -20);
  assert.equal(parsed.name, 'Lead Vox');
  assert.equal(parsed.sends[1].lvl, -10);
  assert.equal(parsed.sends[1].on, 1);
  assert.equal(parsed.sends[1].mode, 'PRE');
  assert.equal(parsed.sends[5].lvl, -144);
  assert.equal(parsed.sends[5].mode, 'POST');
});

test('bulk string values are quoted and escaped', () => {
  assert.equal(formatBulkValue("Sam's mic", 's'), "'Sam\\'s mic'");
  assert.equal(formatBulkValue(-6.12345, 'f'), '-6.123');
});
