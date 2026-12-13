'use strict';

const { app, BrowserWindow, ipcMain, dialog, nativeTheme, shell, session } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { Store, normalizeData, sanitizeSong, defaultData } = require('./src/store');
const { WingController } = require('./src/wing');
const { discoverConsoles } = require('./src/osc');
const { defaultScope } = require('./src/model');
const { previewRecall } = require('./src/plan');
const { buildShowCheck } = require('./src/check');

const isSmoke = process.argv.includes('--smoke');
const isDemo = isSmoke || process.argv.includes('--demo');

if (isSmoke) {
  app.setPath('userData', path.join(os.tmpdir(), `wing-master-smoke-${process.pid}`));
}

let win = null;
let store = null;
let controller = null;
let fakeWing = null;
const dataFile =
  process.env.WINGMASTER_DATA || path.join(app.getPath('userData'), 'wing-master-data.json');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function broadcast(channel, payload) {
  if (!win || win.isDestroyed()) return;
  try {
    win.webContents.send(channel, payload);
  } catch {
    /* window may be closing */
  }
}

function publicState() {
  return {
    data: store.data,
    status: controller.status,
    info: controller.info,
    undo: controller.undoCount > 0,
    undoCount: controller.undoCount,
    dataPath: dataFile,
    version: app.getVersion(),
    smoke: isSmoke,
  };
}

function broadcastStore() {
  broadcast('store:changed', { data: store.data, activeSongId: store.data.activeSongId });
}

function demoStore() {
  const now = Date.now();
  const iemBuses = [5, 6];
  const mk = (name, artist, key, bpm, fadeSec, snapshot, notes) =>
    sanitizeSong({
      name,
      artist,
      key,
      bpm,
      notes,
      scope: defaultScope(),
      fade: { sec: fadeSec, per: { bus: Math.max(2, fadeSec - 1) } },
      snapshot,
    });
  const snap = (seed) => ({
    createdAt: now - 3600000,
    model: 'ngc-full',
    scene: 'I:DEMO/scene_1.snap',
    data: {
      ch: {
        1: { fdr: -4 - seed, mute: 0, pan: 0, sends: { 1: { lvl: -6, on: 1, mode: 'PRE' }, 2: { lvl: -12, on: 1, mode: 'PRE' } } },
        2: { fdr: -7, mute: 0, pan: 0, sends: { 1: { lvl: -9, on: 1, mode: 'PRE' } } },
        3: { fdr: -10 + seed, mute: 0, pan: 0 },
        4: { fdr: -12, mute: 1, pan: 0 },
      },
      bus: { 1: { fdr: -2, mute: 0 }, 2: { fdr: -4, mute: 0 } },
      main: { 1: { fdr: 0, mute: 0 } },
    },
  });
  const songs = [
    mk('Opener', 'The Band', 'E', 128, 4, snap(0), 'House lights down. Start on the click.'),
    mk('Song 2', 'The Band', 'A', 96, 2.5, snap(2), 'Big ending, hold the last chord.'),
    mk('Ballad', 'The Band', 'D', 74, 6, null, 'Acoustic start. Watch the IEM levels.'),
  ];
  const data = defaultData();
  data.songs = songs;
  data.activeSongId = songs[0].id;
  data.settings = {
    ...data.settings,
    iemBuses,
    safeChannels: [40],
    host: '192.168.1.62',
    fadeSec: 3,
    quickFadeSec: 1.5,
    allowPostFaderIem: false,
    midiEnabled: false,
    midiMappings: [
      { id: 'demo-midi-go', action: 'go', type: 'note', channel: 1, number: 60 },
      { id: 'demo-midi-prev', action: 'prev', type: 'note', channel: 1, number: 61 },
      { id: 'demo-midi-undo', action: 'undo', type: 'note', channel: 1, number: 62 },
    ],
  };
  data.iemAnchor = {
    createdAt: now - 7200000,
    model: 'ngc-full',
    buses: { 5: { fdr: -6, mute: 0, pan: 0 }, 6: { fdr: -8, mute: 0, pan: 0 } },
    sends: { 'ch:1': { 5: { lvl: -10, on: 1, mode: 'PRE' }, 6: { lvl: -14, on: 1, mode: 'PRE' } } },
  };
  data.macros = [
    { id: 'demo-macro-1', label: 'Mute FX 1', address: '/fx/1/mute', type: 'i', value: 1 },
  ];
  return normalizeData(data);
}

function createWindow() {
  nativeTheme.themeSource = 'dark';
  win = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 1120,
    minHeight: 720,
    backgroundColor: '#0a0c0f',
    show: !isSmoke,
    title: 'WING Master',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      // The window can be hidden during a smoke run or covered by another app.
      // Keep it painting so screenshots and live status stay current.
      backgroundThrottling: false,
    },
  });
  win.loadFile(path.join(__dirname, 'ui', 'index.html'));

  win.webContents.on('console-message', (_event, level, message) => {
    const text = typeof level === 'object' && level ? level.message : message;
    const severity = typeof level === 'object' && level ? level.level : level;
    if (severity === 'error' || severity === 3) console.error('[renderer]', text);
    else if (isSmoke) console.log('[renderer]', text);
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

  if (isSmoke) runSmoke();
}

async function runSmoke() {
  const timeout = setTimeout(() => {
    console.error('SMOKE_TIMEOUT');
    app.exit(1);
  }, 50000);
  win.webContents.once('did-finish-load', async () => {
    const shots = [];
    const shot = async (name) => {
      // A hidden window can return the frame before the view switch. Force a
      // paint and drop the first frame, then capture the fresh one.
      win.webContents.invalidate();
      await sleep(120);
      await win.webContents.capturePage();
      await sleep(120);
      const image = await win.webContents.capturePage();
      const file = path.join(os.tmpdir(), `wing-master-${name}.png`);
      fs.writeFileSync(file, image.toPNG());
      shots.push(file);
    };
    const view = async (name, waitMs) => {
      await win.webContents.executeJavaScript(
        `document.querySelector('[data-view="${name}"]')?.click(); true`,
      );
      await sleep(waitMs);
      const active = await win.webContents.executeJavaScript(
        `document.querySelector('.view.active')?.id || ''`,
      );
      if (active !== `view-${name}`) {
        // One retry covers a render that lands just after the first click.
        await win.webContents.executeJavaScript(
          `document.querySelector('[data-view="${name}"]')?.click(); true`,
        );
        await sleep(300);
      }
      const shown = await win.webContents.executeJavaScript(
        `document.querySelector('.view.active')?.id || ''`,
      );
      if (shown !== `view-${name}`) throw new Error(`View ${name} did not open (showing ${shown || 'nothing'})`);
      await shot(name);
    };
    try {
      // Wait for the demo console to finish connecting so the shots show the
      // real, ready state rather than a spinner.
      for (let i = 0; i < 60; i += 1) {
        const ready = await win.webContents.executeJavaScript(
          `Boolean(document.querySelector('#btn-go') && !document.querySelector('#btn-go').disabled)`,
        );
        if (ready) break;
        await sleep(250);
      }
      await sleep(400);
      // Exercise the new full-check flow before the setlist shot, so the
      // screenshot shows a scanned IEM result.
      await win.webContents.executeJavaScript(
        `document.querySelector('[data-action="run-check"]')?.click(); true`,
      );
      let checked = false;
      for (let i = 0; i < 80; i += 1) {
        const text = await win.webContents.executeJavaScript(
          `document.querySelector('#showcheck-card')?.innerText || ''`,
        );
        if (text.includes('All active IEM sends are PRE')) {
          checked = true;
          break;
        }
        await sleep(250);
      }
      if (!checked) throw new Error('Show check did not finish the IEM scan');
      // Let the scan progress bar and the result toasts clear before the shot.
      await sleep(8000);
      const midiProbe = await win.webContents.executeJavaScript(`(async () => {
        if (!navigator.requestMIDIAccess) return { ok: false, error: 'no Web MIDI' };
        try {
          const access = await navigator.requestMIDIAccess({ sysex: false });
          return { ok: true, inputs: [...access.inputs.values()].map((input) => input.name) };
        } catch (err) {
          return { ok: false, error: String((err && err.message) || err) };
        }
      })()`);
      console.log('SMOKE_MIDI', JSON.stringify(midiProbe));
      const midiModule = await win.webContents.executeJavaScript(
        `Boolean(window.WingMidi && typeof window.WingMidi.parseMidiMessage === 'function')`,
      );
      if (!midiModule) throw new Error('The MIDI module did not load in the renderer');
      await shot('setlist');
      await view('song', 900);
      await view('mixer', 1200);
      await view('wing', 1400);
      await view('tools', 700);
      // Check the first-run card with a temporary empty setlist.
      await win.webContents.executeJavaScript(`(() => {
        window.__wmSongs = S.data.songs;
        S.data.songs = [];
        showView('setlist');
        renderSetlist();
        document.querySelector('#setlist-body')?.scrollIntoView({ block: 'center' });
        return true;
      })()`);
      await sleep(350);
      await shot('empty');
      await win.webContents.executeJavaScript(`(() => {
        S.data.songs = window.__wmSongs;
        delete window.__wmSongs;
        showView('setlist');
        renderSetlist();
        document.querySelector('#main').scrollTop = 0;
        return true;
      })()`);
      // Show the keyboard help in its own temporary screenshot.
      await win.webContents.executeJavaScript('openKeys(); true');
      await sleep(350);
      await shot('keys');
      await win.webContents.executeJavaScript('closeKeys(); true');
      // Exercise the setlist find bar and the first-run card markup.
      const uiProbe = await win.webContents.executeJavaScript(`(async () => {
        const keysClosed = Boolean(document.querySelector('#keys-overlay')?.hidden);
        const picker = document.querySelector('#midi-action');
        picker.value = 'stop';
        picker.dispatchEvent(new Event('change', { bubbles: true }));
        renderTools();
        const midiActionKept = document.querySelector('#midi-action')?.value === 'stop';
        S.midi.pendingAction = 'go';
        showView('setlist');
        const search = document.querySelector('#setlist-search');
        search.focus();
        search.value = 'op';
        search.dispatchEvent(new Event('input', { bubbles: true }));
        search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        const escCleared =
          S.setlistQuery === '' &&
          document.activeElement !== search &&
          (document.querySelector('#setlist-count')?.textContent || '').includes('3 songs');
        S.setlistQuery = '__no_such_song__';
        applySetlistFilter();
        const rows = [...document.querySelectorAll('#setlist-body tr[data-search]')];
        const hiddenAll = rows.length > 0 && rows.every((row) => row.hidden);
        const noMatch = !document.querySelector('#setlist-no-match')?.hidden;
        S.setlistQuery = '';
        applySetlistFilter();
        const shownAll = rows.every((row) => !row.hidden);
        const backup = S.data.songs;
        S.data.songs = [];
        const emptyHtml = setlistTable();
        S.data.songs = backup;
        const emptyOk = emptyHtml.includes('START HERE') && emptyHtml.includes('Capture from WING');
        return { keysClosed, midiActionKept, escCleared, hiddenAll, noMatch, shownAll, emptyOk };
      })()`);
      console.log('SMOKE_UI', JSON.stringify(uiProbe));
      if (
        !uiProbe.keysClosed ||
        !uiProbe.midiActionKept ||
        !uiProbe.escCleared ||
        !uiProbe.hiddenAll ||
        !uiProbe.noMatch ||
        !uiProbe.shownAll ||
        !uiProbe.emptyOk
      ) {
        throw new Error('Setlist search, shortcut panel or MIDI picker did not behave as expected');
      }
      // Simulate the demo GO mapping after the screenshots. This tests the
      // full button path without a physical MIDI device.
      const midiAction = await win.webContents.executeJavaScript(`(async () => {
        const before = document.querySelector('#now-song')?.textContent || '';
        if (typeof onMidiMessage !== 'function') throw new Error('MIDI handler is not available');
        onMidiMessage({ data: [0x90, 60, 127] });
        await new Promise((resolve) => setTimeout(resolve, 3500));
        return { before, after: document.querySelector('#now-song')?.textContent || '' };
      })()`);
      console.log('SMOKE_MIDI_ACTION', JSON.stringify(midiAction));
      if (midiAction.before === midiAction.after) {
        throw new Error('A MIDI GO mapping did not recall the next song');
      }
      // Learn PREV on a fake WING port, fire it from that port, then prove a
      // message from another port does nothing.
      const midiPort = await win.webContents.executeJavaScript(`(async () => {
        if (typeof S !== 'object') throw new Error('UI state is not reachable');
        S.midi.learning = 'prev';
        onMidiMessage({ data: [0x90, 64, 127], target: { name: 'WING MIDI control' } });
        await new Promise((resolve) => setTimeout(resolve, 700));
        const learned = (S.data.settings.midiMappings || []).find(
          (item) => item.number === 64 && item.action === 'prev' && item.device === 'WING MIDI control',
        );
        if (!learned) return { error: 'not learned' };
        onMidiMessage({ data: [0x90, 64, 127], target: { name: 'WING MIDI control' } });
        await new Promise((resolve) => setTimeout(resolve, 4600));
        const afterOwnPort = document.querySelector('#now-song')?.textContent || '';
        onMidiMessage({ data: [0x90, 64, 127], target: { name: 'Stage keyboard' } });
        await new Promise((resolve) => setTimeout(resolve, 600));
        const afterOtherPort = document.querySelector('#now-song')?.textContent || '';
        return { learned: learned.action, afterOwnPort, afterOtherPort };
      })()`);
      console.log('SMOKE_MIDI_PORT', JSON.stringify(midiPort));
      if (midiPort.error || midiPort.afterOwnPort !== 'Opener' || midiPort.afterOtherPort !== 'Opener') {
        throw new Error('MIDI port binding did not behave as expected');
      }
      console.log('SMOKE_OK', shots.join(' '));
      clearTimeout(timeout);
      setTimeout(() => app.exit(0), 250);
    } catch (err) {
      console.error('SMOKE_FAIL', err.stack || err.message);
      clearTimeout(timeout);
      app.exit(1);
    }
  });
}

function registerIpc() {
  ipcMain.handle('app:state', () => publicState());
  ipcMain.handle('app:open-data-folder', () => shell.openPath(app.getPath('userData')));

  ipcMain.handle('wing:connect', async (_event, payload = {}) => {
    const settings = { ...store.data.settings, ...payload };
    const status = await controller.connect(settings);
    store.setSettings({ host: settings.host, port: settings.port });
    broadcast('wing:status', controller.status);
    return { status, data: store.data };
  });
  ipcMain.handle('wing:disconnect', () => {
    controller.disconnect();
    return controller.status;
  });
  ipcMain.handle('wing:discover', async () => discoverConsoles({ timeoutMs: 2500 }));

  ipcMain.handle('wing:capture', async (_event, payload = {}) => {
    const song = store.song(payload.songId);
    if (!song) throw new Error('Song not found.');
    const settings = store.data.settings;
    const result = await controller.capture(settings, song.scope, {
      onProgress: (p) => broadcast('wing:progress', p),
    });
    const updated = store.updateSong(song.id, { snapshot: result.snapshot });
    broadcastStore();
    return { song: updated, stats: result.stats };
  });

  ipcMain.handle('wing:recall', async (_event, payload = {}) => {
    const song = store.song(payload.songId);
    if (!song) throw new Error('Song not found.');
    const result = await controller.recallSong(song, store.data.settings, {
      onProgress: (p) => broadcast('wing:progress', p),
    });
    store.setActive(song.id);
    broadcastStore();
    return { ...result, songId: song.id };
  });

  ipcMain.handle('wing:stop-fade', () => controller.stopFade());

  ipcMain.handle('wing:undo', async () => {
    const result = await controller.undo(store.data.settings, {
      onProgress: (p) => broadcast('wing:progress', p),
    });
    return result;
  });

  ipcMain.handle('wing:set-strip', async (_event, payload = {}) => {
    await controller.setStripValue(
      payload.kind,
      payload.index,
      payload.key,
      payload.value,
      payload.type || 'f',
      { ack: Boolean(payload.ack) },
    );
    return { ok: true };
  });

  ipcMain.handle('wing:read-page', async (_event, payload = {}) => {
    return controller.readPage(payload.kind || 'ch', payload.from || 1, payload.count || 16, store.data.settings);
  });

  ipcMain.handle('wing:fade-strip', async (_event, payload = {}) => {
    return controller.fadeStrip(payload.kind, payload.index, store.data.settings, payload.mode);
  });

  ipcMain.handle('wing:fade-main', async (_event, payload = {}) => {
    if (payload.mode === 'restore') {
      const result = await controller.restoreMain(store.data.settings);
      broadcast('wing:main-restore', { available: false });
      return result;
    }
    const result = await controller.fadeMainOut(store.data.settings);
    broadcast('wing:main-restore', { available: true });
    return result;
  });

  ipcMain.handle('wing:scan-iem', async () => {
    return controller.scanIemSends(store.data.settings, {
      onProgress: (p) => broadcast('wing:progress', p),
    });
  });

  ipcMain.handle('wing:set-iem-pre', async (_event, payload = {}) => {
    return controller.setSendsPre(payload.targets || []);
  });

  ipcMain.handle('wing:anchor-capture', async () => {
    const anchor = await controller.captureAnchor(store.data.settings, {
      onProgress: (p) => broadcast('wing:progress', p),
    });
    store.setAnchor(anchor);
    broadcastStore();
    return anchor;
  });

  ipcMain.handle('wing:anchor-restore', async () => {
    if (!store.data.iemAnchor) throw new Error('No IEM anchor saved.');
    return controller.restoreAnchor(store.data.iemAnchor, store.data.settings);
  });

  ipcMain.handle('wing:scenes', async () => controller.getScenes());
  ipcMain.handle('wing:scene-recall', async (_event, payload = {}) => {
    return controller.recallScene({
      ...payload,
      settings: store.data.settings,
      anchor: payload.guard ? store.data.iemAnchor : null,
    });
  });

  ipcMain.handle('wing:raw', async (_event, payload = {}) => controller.raw(payload.address, payload));

  ipcMain.handle('song:add', (_event, payload = {}) => {
    const song = store.addSong(payload.name);
    broadcastStore();
    return song;
  });
  ipcMain.handle('song:update', (_event, payload = {}) => {
    const allowed = ['name', 'artist', 'notes', 'key', 'bpm', 'scope', 'fade'];
    const patch = {};
    for (const key of allowed) {
      if (payload.patch && Object.prototype.hasOwnProperty.call(payload.patch, key)) {
        patch[key] = payload.patch[key];
      }
    }
    const song = store.updateSong(payload.id, patch);
    broadcastStore();
    return song;
  });
  ipcMain.handle('song:delete', (_event, payload = {}) => {
    store.deleteSong(payload.id);
    broadcastStore();
    return { ok: true };
  });
  ipcMain.handle('song:duplicate', (_event, payload = {}) => {
    const song = store.duplicateSong(payload.id);
    broadcastStore();
    return song;
  });
  ipcMain.handle('song:preview', (_event, payload = {}) => {
    const song = store.song(payload.songId);
    if (!song || !song.snapshot) return null;
    const settings = store.data.settings;
    return previewRecall({
      snapshot: song.snapshot,
      scope: song.scope,
      iemBuses: settings.iemBuses,
      safeChannels: settings.safeChannels,
      fade: song.fade,
    });
  });
  ipcMain.handle('song:restore-snapshot', (_event, payload = {}) => {
    const song = store.restoreSnapshot(payload.id, payload.createdAt);
    broadcastStore();
    return song;
  });
  ipcMain.handle('show:check', (_event, payload = {}) => {
    return buildShowCheck({
      data: store.data,
      status: controller.status,
      scan: payload.scan || null,
      guardScenes: Boolean(payload.guardScenes),
      midi: payload.midi || null,
    });
  });
  ipcMain.handle('song:reorder', (_event, payload = {}) => {
    store.reorder(payload.ids || []);
    broadcastStore();
    return { ok: true };
  });
  ipcMain.handle('song:active', (_event, payload = {}) => {
    store.setActive(payload.id);
    broadcastStore();
    return { ok: true };
  });

  ipcMain.handle('settings:update', (_event, payload = {}) => {
    const settings = store.setSettings(payload);
    controller.tickMs = settings.tickMs;
    broadcastStore();
    return settings;
  });

  ipcMain.handle('macros:set', (_event, payload = {}) => {
    const macros = store.setMacros(payload.macros || []);
    broadcastStore();
    return macros;
  });

  ipcMain.handle('store:export', async () => {
    const stamp = new Date().toISOString().slice(0, 10);
    const result = await dialog.showSaveDialog(win, {
      title: 'Export Wing Master data',
      defaultPath: `wing-master-${stamp}.json`,
      filters: [{ name: 'Wing Master JSON', extensions: ['json'] }],
    });
    if (result.canceled || !result.filePath) return { canceled: true };
    fs.writeFileSync(result.filePath, store.exportJson());
    return { filePath: result.filePath };
  });

  ipcMain.handle('store:import', async () => {
    const result = await dialog.showOpenDialog(win, {
      title: 'Import Wing Master data',
      properties: ['openFile'],
      filters: [{ name: 'Wing Master JSON', extensions: ['json'] }],
    });
    if (result.canceled || !result.filePaths.length) return { canceled: true };
    const text = fs.readFileSync(result.filePaths[0], 'utf8');
    store.importJson(text);
    broadcastStore();
    return { data: store.data, filePath: result.filePaths[0] };
  });
}

app.whenReady().then(async () => {
  session.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => {
    callback(permission === 'midi' || permission === 'midiSysex');
  });
  session.defaultSession.setPermissionCheckHandler((_wc, permission) => {
    return permission === 'midi' || permission === 'midiSysex';
  });
  store = new Store(dataFile);
  store.load();
  if (isDemo) {
    store.data = demoStore();
  }
  if (isSmoke) {
    const { FakeWing } = require('./test/fake-wing');
    fakeWing = new FakeWing();
    const fakePort = await fakeWing.listen();
    fakeWing.addScene('Soundcheck', 1, {});
    fakeWing.addScene('Opener', 2, { '/ch/1/fdr': -10, '/ch/2/fdr': -8 });
    fakeWing.activeIdx = 2;
    store.data.settings.host = '127.0.0.1';
    store.data.settings.port = fakePort;
  }
  controller = new WingController();
  controller.on('status', (status) => broadcast('wing:status', status));
  controller.on('traffic', (entry) => broadcast('wing:traffic', entry));
  registerIpc();
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('before-quit', () => {
  if (controller) controller.disconnect();
  if (fakeWing) fakeWing.close();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin' || isSmoke) app.quit();
});
