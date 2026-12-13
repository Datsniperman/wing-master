'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Store } = require('../src/store');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'wing-master-store-'));
}

function snap(fdr) {
  return { createdAt: Date.now() + fdr, data: { ch: { 1: { fdr } } } };
}

test('the IEM anchor keeps all saved bus values, including pan', () => {
  const file = path.join(os.tmpdir(), `wing-master-store-${process.pid}-${Date.now()}.json`);
  try {
    const store = new Store(file);
    store.data.iemAnchor = {
      createdAt: Date.now(),
      model: 'ngc-full',
      buses: { 5: { fdr: 0, mute: 0, pan: -30 } },
      sends: {},
    };
    store.save();

    const loaded = new Store(file);
    loaded.load();
    assert.deepEqual(loaded.data.iemAnchor.buses[5], { fdr: 0, mute: 0, pan: -30 });
  } finally {
    fs.rmSync(file, { force: true });
  }
});

test('captures keep a five-deep scene history that can be rolled back', () => {
  const dir = tempDir();
  try {
    const store = new Store(path.join(dir, 'data.json'));
    const song = store.addSong('History');
    for (let i = 1; i <= 7; i += 1) {
      store.updateSong(song.id, { snapshot: snap(i) });
    }
    const latest = store.song(song.id);
    assert.equal(latest.history.length, 5);
    assert.equal(latest.snapshot.data.ch[1].fdr, 7);
    assert.equal(latest.history[0].data.ch[1].fdr, 6);

    const target = latest.history[3];
    const restored = store.restoreSnapshot(song.id, target.createdAt);
    assert.equal(restored.snapshot.data.ch[1].fdr, target.data.ch[1].fdr);
    assert.equal(restored.history.length, 5);
    assert.ok(restored.history.some((item) => item.data.ch[1].fdr === 7));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a duplicated song gets its own id and keeps the scene', () => {
  const dir = tempDir();
  try {
    const store = new Store(path.join(dir, 'data.json'));
    const song = store.addSong('Opener');
    store.updateSong(song.id, { snapshot: snap(1) });
    store.updateSong(song.id, { snapshot: snap(2) });
    const copy = store.duplicateSong(song.id);

    assert.notEqual(copy.id, song.id);
    assert.equal(copy.name, 'Opener copy');
    assert.equal(copy.snapshot.data.ch[1].fdr, 2);
    assert.equal(copy.history.length, 1);
    assert.equal(store.data.songs.length, 2);
    assert.equal(store.data.songs[1].id, copy.id);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('MIDI button mappings are cleaned and saved', () => {
  const dir = tempDir();
  try {
    const file = path.join(dir, 'data.json');
    const store = new Store(file);
    store.setSettings({
      midiEnabled: true,
      midiMappings: [
        { action: 'go', type: 'note', channel: 1, number: 60 },
        { action: 'not-an-action', type: 'note', channel: 1, number: 61 },
        { action: 'go', type: 'note', channel: 1, number: 60 },
      ],
    });
    const loaded = new Store(file);
    loaded.load();
    assert.equal(loaded.data.settings.midiEnabled, true);
    assert.equal(loaded.data.settings.midiMappings.length, 1);
    assert.equal(loaded.data.settings.midiMappings[0].action, 'go');
    assert.ok(loaded.data.settings.midiMappings[0].id);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a save writes a .bak copy and one daily backup', () => {
  const dir = tempDir();
  try {
    const file = path.join(dir, 'data.json');
    const store = new Store(file);
    store.addSong('One');
    store.addSong('Two');
    store.addSong('Three');

    assert.equal(fs.existsSync(file + '.bak'), true);
    const previous = JSON.parse(fs.readFileSync(file + '.bak', 'utf8'));
    assert.equal(previous.songs.length, 2, 'the .bak file holds the previous save');
    const backups = fs.readdirSync(path.join(dir, 'backups'));
    assert.equal(backups.length, 1);
    assert.match(backups[0], /^wing-master-\d{4}-\d{2}-\d{2}\.json$/);
    const daily = JSON.parse(fs.readFileSync(path.join(dir, 'backups', backups[0]), 'utf8'));
    assert.equal(daily.songs.length, 1, 'the daily backup holds the first save of the day');
    const latest = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(latest.songs.length, 3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
