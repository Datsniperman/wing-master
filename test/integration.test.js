'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { FakeWing } = require('./fake-wing');
const { WingController } = require('../src/wing');
const { defaultScope } = require('../src/model');

function settingsFor(port) {
  return {
    host: '127.0.0.1',
    port,
    iemBuses: [5, 6],
    safeChannels: [40],
    dcaCount: 16,
    fadeSec: 0,
    quickFadeSec: 0.1,
    curve: 'linear',
    tickMs: 15,
    allowPostFaderIem: false,
    fade: { sec: 0, per: {} },
  };
}

function newSong(name) {
  return {
    name,
    scope: defaultScope(),
    fade: { sec: 0, per: {} },
    snapshot: null,
  };
}

test('capture and recall protect IEM buses end to end', async (t) => {
  const fake = new FakeWing();
  const port = await fake.listen();
  const settings = settingsFor(port);
  const wing = new WingController();
  t.after(() => {
    wing.disconnect();
    fake.close();
  });

  await wing.connect(settings);
  assert.equal(wing.status.connected, true);

  const song = newSong('A');
  const captured = await wing.capture(settings, song.scope);
  song.snapshot = captured.snapshot;

  assert.ok(song.snapshot.data.ch[1]);
  assert.ok(song.snapshot.data.bus[1]);
  assert.equal(song.snapshot.data.bus[5], undefined, 'protected bus master is not saved');
  assert.equal(song.snapshot.data.bus[6], undefined, 'protected bus master is not saved');
  assert.equal(song.snapshot.data.ch[1].sends[5], undefined, 'protected send is not saved');
  assert.equal(song.snapshot.data.ch[40], undefined, 'safe channel is not saved');

  fake.setPath('/ch/1/fdr', -30);
  fake.setPath('/bus/1/fdr', 5);
  fake.setPath('/ch/1/send/1/lvl', 3);
  fake.setPath('/bus/5/fdr', 2);
  fake.setPath('/ch/1/send/5/lvl', 2);
  fake.setPath('/main/1/fdr', -10);
  fake.writes.length = 0;

  const result = await wing.recallSong(song, settings);
  assert.equal(result.durationMs, 0);
  assert.equal(fake.getPath('/ch/1/fdr'), -6);
  assert.equal(fake.getPath('/bus/1/fdr'), -3);
  assert.equal(fake.getPath('/ch/1/send/1/lvl'), -10);
  assert.equal(fake.getPath('/main/1/fdr'), 0);

  assert.equal(fake.getPath('/bus/5/fdr'), 2, 'IEM bus master must not change');
  assert.equal(fake.getPath('/ch/1/send/5/lvl'), 2, 'IEM send must not change');
  assert.ok(
    !fake.writes.some(
      (write) => write.path.startsWith('/bus/5') || /^\/ch\/\d+\/send\/5\//.test(write.path),
    ),
    'no protected path may be written',
  );
});

test('POST-fader IEM sends block a recall unless allowed', async (t) => {
  const fake = new FakeWing();
  const port = await fake.listen();
  const settings = settingsFor(port);
  const wing = new WingController();
  t.after(() => {
    wing.disconnect();
    fake.close();
  });
  await wing.connect(settings);

  const song = newSong('B');
  song.snapshot = (await wing.capture(settings, song.scope)).snapshot;
  fake.setPath('/ch/1/send/5/mode', 'POST');
  fake.setPath('/ch/1/fdr', -30);

  await assert.rejects(() => wing.prepareRecall(song, settings), /IEM safety check stopped/);

  settings.allowPostFaderIem = true;
  const prepared = await wing.prepareRecall(song, settings);
  assert.ok(prepared.risk.length >= 1);
  assert.ok(prepared.warnings.some((warning) => /POST-fader/.test(warning)));
});

test('mute recall dips the fader and leaves it restored', async (t) => {
  const fake = new FakeWing();
  const port = await fake.listen();
  const settings = settingsFor(port);
  settings.tickMs = 20;
  const wing = new WingController();
  t.after(() => {
    wing.disconnect();
    fake.close();
  });
  await wing.connect(settings);

  const song = newSong('C');
  song.fade = { sec: 0.15, per: {} };
  song.snapshot = (await wing.capture(settings, song.scope)).snapshot;
  song.snapshot.data.ch[2].mute = 1;
  fake.setPath('/ch/2/fdr', -6);
  fake.setPath('/ch/2/mute', 0);
  fake.writes.length = 0;

  const result = await wing.recallSong(song, settings);
  assert.ok(result.durationMs >= 100);
  assert.equal(fake.getPath('/ch/2/mute'), 1);
  assert.equal(fake.getPath('/ch/2/fdr'), -6);
  assert.ok(
    fake.writes.some((write) => write.path === '/ch/2/fdr' && write.value === -144),
    'the fader should reach silence during the mute fade',
  );
});

test('OSC read-only lock blocks every write', async (t) => {
  const fake = new FakeWing();
  const port = await fake.listen();
  fake.setPath('/$ctl/OSC/ronly', 1);
  const settings = settingsFor(port);
  const wing = new WingController();
  t.after(() => {
    wing.disconnect();
    fake.close();
  });

  await wing.connect(settings);
  assert.equal(wing.status.readOnly, true);
  fake.writes.length = 0;

  await assert.rejects(() => wing.setStripValue('ch', 1, 'fdr', 0), /Remote Lock/);
  await assert.rejects(() => wing.recallScene({ index: 1 }), /Remote Lock/);
  assert.equal(fake.getPath('/ch/1/fdr'), -6);
  assert.equal(fake.writes.length, 0);
});

test('an incomplete IEM scan is reported as incomplete', async (t) => {
  const fake = new FakeWing();
  const port = await fake.listen();
  const settings = settingsFor(port);
  const wing = new WingController();
  t.after(() => {
    wing.disconnect();
    fake.close();
  });
  await wing.connect(settings);

  const original = wing.readStrip.bind(wing);
  wing.readStrip = async (kind, index, options) => {
    if (kind === 'ch' && index === 1) throw new Error('simulated read failure');
    return original(kind, index, options);
  };
  const scan = await wing.scanIemSends(settings);
  assert.equal(scan.complete, false);
  assert.equal(scan.errors.length, 1);
  assert.equal(scan.errors[0].index, 1);
});

test('two recalls can be undone step by step from the live values', async (t) => {
  const fake = new FakeWing();
  const port = await fake.listen();
  const settings = settingsFor(port);
  const wing = new WingController();
  t.after(() => {
    wing.disconnect();
    fake.close();
  });
  await wing.connect(settings);

  const song = newSong('Undo');
  song.snapshot = (await wing.capture(settings, song.scope)).snapshot;
  fake.setPath('/ch/1/fdr', -10);
  const first = await wing.recallSong(song, settings);
  assert.equal(first.undoCount, 1);

  fake.setPath('/ch/1/fdr', -20);
  const second = await wing.recallSong(song, settings);
  assert.equal(second.undoCount, 2);
  assert.equal(fake.getPath('/ch/1/fdr'), -6);

  await wing.undo(settings);
  assert.equal(fake.getPath('/ch/1/fdr'), -20, 'the first undo returns to the value before recall 2');
  assert.equal(wing.undoCount, 1);

  await wing.undo(settings);
  assert.equal(fake.getPath('/ch/1/fdr'), -10, 'the second undo returns to the value before recall 1');
  assert.equal(wing.undoCount, 0);
});

function waitFor(predicate, timeoutMs = 6000, stepMs = 25) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      if (predicate()) {
        clearInterval(timer);
        resolve();
      } else if (Date.now() - started > timeoutMs) {
        clearInterval(timer);
        reject(new Error('Timed out waiting for the condition'));
      }
    }, stepMs);
  });
}

async function listenAgain(fake, port, timeoutMs = 1500) {
  const started = Date.now();
  while (true) {
    try {
      await fake.listen(port);
      return;
    } catch (err) {
      if (Date.now() - started > timeoutMs) throw err;
      await new Promise((resolve) => setTimeout(resolve, 60));
    }
  }
}

test('an undo never writes to a bus protected after the recall', async (t) => {
  const fake = new FakeWing();
  const port = await fake.listen();
  const settings = settingsFor(port);
  const wing = new WingController();
  t.after(() => {
    wing.disconnect();
    fake.close();
  });
  await wing.connect(settings);

  const song = newSong('Protected later');
  song.snapshot = (await wing.capture(settings, song.scope)).snapshot;
  fake.setPath('/ch/1/fdr', -20);
  await wing.recallSong(song, settings);
  fake.writes.length = 0;

  const later = { ...settings, iemBuses: [1, 5, 6] };
  const result = await wing.undo(later);
  assert.ok(result.filtered > 0, 'values on the newly protected bus are skipped');
  assert.ok(
    !fake.writes.some(
      (write) => write.path === '/bus/1/fdr' || /^\/ch\/\d+\/send\/1\//.test(write.path),
    ),
    'no write may touch the newly protected bus',
  );
});

test('undo runs the POST-fader IEM check before it writes', async (t) => {
  const fake = new FakeWing();
  const port = await fake.listen();
  const settings = settingsFor(port);
  const wing = new WingController();
  t.after(() => {
    wing.disconnect();
    fake.close();
  });
  await wing.connect(settings);

  const song = newSong('Undo risk');
  song.snapshot = (await wing.capture(settings, song.scope)).snapshot;
  fake.setPath('/ch/1/fdr', -30);
  await wing.recallSong(song, settings);
  fake.setPath('/ch/1/send/5/mode', 'POST');

  await assert.rejects(() => wing.undo(settings), /IEM safety check stopped the undo/);
  assert.equal(wing.undoCount, 1, 'a blocked undo stays available');
  assert.equal(fake.getPath('/ch/1/fdr'), -6, 'the console is unchanged after the block');

  const allowed = await wing.undo({ ...settings, allowPostFaderIem: true });
  assert.ok(allowed.risk.length >= 1);
  assert.equal(fake.getPath('/ch/1/fdr'), -30);
});

test('the app reconnects by itself after the console drops', async (t) => {
  const fake = new FakeWing();
  const port = await fake.listen();
  const settings = settingsFor(port);
  const wing = new WingController({
    heartbeatMs: 40,
    heartbeatTimeoutMs: 60,
    reconnectDelays: [80, 120, 200],
  });
  t.after(() => {
    wing.disconnect();
    fake.close();
  });
  await wing.connect(settings);
  assert.equal(wing.status.connected, true);

  fake.close();
  await waitFor(() => wing.status.reconnecting === true, 3000);
  assert.equal(wing.status.connected, false);

  const revived = new FakeWing();
  t.after(() => revived.close());
  await listenAgain(revived, port);
  await waitFor(() => wing.status.connected === true, 5000);
  assert.equal(wing.status.reconnecting, false);
  assert.ok(wing.status.reconnectAttempt === 0);
});

test('IEM anchor restores buses and sends after a console scene', async (t) => {
  const fake = new FakeWing();
  const port = await fake.listen();
  const settings = settingsFor(port);
  const wing = new WingController();
  t.after(() => {
    wing.disconnect();
    fake.close();
  });
  await wing.connect(settings);

  fake.setPath('/bus/5/fdr', 0);
  fake.setPath('/ch/1/send/5/lvl', -9);
  fake.setPath('/ch/1/send/5/on', 1);
  fake.setPath('/ch/40/send/5/lvl', -7);
  const anchor = await wing.captureAnchor(settings);
  assert.equal(anchor.buses[5].fdr, 0, '0 dB must not become -inf');
  assert.equal(anchor.sends['ch:1'][5].lvl, -9);
  assert.equal(anchor.sends['ch:40'], undefined, 'safe channel send must not be anchored');

  fake.addScene('One', 1, {});
  fake.addScene('Two', 2, {
    '/bus/5/fdr': 5,
    '/bus/5/mute': 1,
    '/ch/1/send/5/lvl': 3,
    '/ch/1/fdr': -30,
  });
  fake.activeIdx = 1;

  const scenes = await wing.getScenes();
  assert.ok(scenes.scenes.includes('One'));
  assert.ok(scenes.scenes.includes('Two'));

  await wing.recallScene({ index: 2, guard: true, anchor, settings });
  assert.equal(fake.getPath('/ch/1/fdr'), -30, 'the WING scene still changes FOH');
  assert.equal(fake.getPath('/bus/5/fdr'), 0, 'the anchor restores the IEM bus');
  assert.equal(fake.getPath('/bus/5/mute'), 0);
  assert.equal(fake.getPath('/ch/1/send/5/lvl'), -9);
});
