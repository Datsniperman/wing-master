'use strict';

const api = window.wingMaster;

const KIND = {
  ch: { label: 'Inputs', short: 'IN', range: '1–40', parts: ['fader', 'mute', 'pan', 'sends'] },
  aux: { label: 'Aux in', short: 'AUX', range: '1–8', parts: ['fader', 'mute', 'pan', 'sends'] },
  bus: { label: 'Buses', short: 'BUS', range: '1–16', parts: ['fader', 'mute', 'pan'] },
  main: { label: 'Mains', short: 'MAIN', range: '1–4', parts: ['fader', 'mute', 'pan'] },
  mtx: { label: 'Matrices', short: 'MTX', range: '1–8', parts: ['fader', 'mute', 'pan'] },
  dca: { label: 'DCAs', short: 'DCA', range: '1–16', parts: ['fader', 'mute'] },
};

const KIND_ORDER = ['ch', 'aux', 'bus', 'main', 'mtx', 'dca'];
const PART_LABEL = { fader: 'Fader', mute: 'Mute', pan: 'Pan', sends: 'Sends' };

const S = {
  data: null,
  status: {},
  info: {},
  undo: false,
  undoCount: 0,
  showCheck: null,
  showCheckBusy: false,
  checkTimer: null,
  preview: null,
  previewKey: '',
  midi: {
    access: null,
    inputs: [],
    error: '',
    learning: null,
    pendingAction: 'go',
    last: new Map(),
  },
  dataPath: '',
  version: '1.0.0',
  smoke: false,
  selectedId: null,
  setlistQuery: '',
  keysReturnFocus: null,
  view: 'setlist',
  busy: 0,
  progressTimer: null,
  discovered: null,
  discoverBusy: false,
  draftsInit: false,
  hostDraft: '',
  portDraft: 2223,
  scenes: null,
  scenesAt: 0,
  scenesLoading: false,
  sceneIndex: 1,
  iemScan: null,
  oscLog: [],
  lastWarnings: [],
  iemBlock: '',
  mainRestore: false,
  guardScenes: localStorage.getItem('wm.guardScenes') !== '0',
  mixer: {
    kind: 'ch',
    from: 1,
    to: 16,
    count: 16,
    rows: [],
    loading: false,
    drag: new Set(),
    throttle: new Map(),
  },
};

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const P = (tag, attrs = {}, children = []) => {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = v;
    else el.setAttribute(k, v);
  }
  for (const child of [].concat(children)) el.append(child);
  return el;
};

function esc(value) {
  return String(value ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
}

function songs() {
  return S.data?.songs || [];
}

function songById(id) {
  return songs().find((song) => song.id === id) || null;
}

function selectedSong() {
  return songById(S.selectedId);
}

function activeSong() {
  return songById(S.data?.activeSongId);
}

function nextSong() {
  const list = songs();
  if (!list.length) return null;
  const index = list.findIndex((song) => song.id === S.data?.activeSongId);
  if (index < 0) return list[0];
  return list[index + 1] || null;
}

function prevSong() {
  const list = songs();
  const index = list.findIndex((song) => song.id === S.data?.activeSongId);
  return index > 0 ? list[index - 1] : null;
}

function fmtDb(value) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return '—';
  const n = Number(value);
  if (n <= -143.9) return '-∞';
  return n.toFixed(1);
}

function fmtSec(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '—';
  return `${n >= 10 ? n.toFixed(0) : n.toFixed(1)}s`;
}

function fmtDate(ts) {
  if (!ts) return '—';
  try {
    return new Date(ts).toLocaleString();
  } catch {
    return '—';
  }
}

function timeAgo(ts) {
  if (!ts) return 'never';
  const diff = Math.max(0, Date.now() - ts);
  if (diff < 60000) return 'just now';
  if (diff < 3600000) return `${Math.floor(diff / 60000)} min ago`;
  if (diff < 86400000) return `${Math.floor(diff / 3600000)} h ago`;
  return `${Math.floor(diff / 86400000)} d ago`;
}

function fmtRanges(list) {
  const values = [...new Set((list || []).map(Number).filter((n) => Number.isInteger(n) && n > 0))].sort(
    (a, b) => a - b,
  );
  if (!values.length) return '';
  const out = [];
  let start = values[0];
  let prev = values[0];
  for (let i = 1; i <= values.length; i += 1) {
    const v = values[i];
    if (v === prev + 1) {
      prev = v;
      continue;
    }
    out.push(start === prev ? String(start) : `${start}-${prev}`);
    start = v;
    prev = v;
  }
  return out.join(', ');
}

function parseRanges(text, max) {
  const out = new Set();
  for (const chunk of String(text || '').split(',')) {
    const part = chunk.trim();
    if (!part) continue;
    const range = part.match(/^(\d+)\s*-\s*(\d+)$/);
    if (range) {
      const a = Number(range[1]);
      const b = Number(range[2]);
      for (let i = Math.min(a, b); i <= Math.max(a, b); i += 1) {
        if (i >= 1 && i <= max) out.add(i);
      }
    } else {
      const n = Number(part);
      if (Number.isInteger(n) && n >= 1 && n <= max) out.add(n);
    }
  }
  return [...out].sort((a, b) => a - b);
}

function errText(err) {
  let text = err?.message || String(err);
  text = text.replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, '');
  return text || 'Unknown error';
}

function snapshotStats(snapshot) {
  const result = { strips: 0, values: 0, kinds: {} };
  if (!snapshot?.data) return result;
  for (const kind of KIND_ORDER) {
    const group = snapshot.data[kind];
    if (!group) continue;
    let count = 0;
    for (const strip of Object.values(group)) {
      result.strips += 1;
      count += 1;
      if (strip.fdr !== undefined) result.values += 1;
      if (strip.mute !== undefined) result.values += 1;
      if (strip.pan !== undefined) result.values += 1;
      if (strip.sends) {
        for (const send of Object.values(strip.sends)) {
          if (send.lvl !== undefined) result.values += 1;
          if (send.on !== undefined) result.values += 1;
        }
      }
    }
    if (count) result.kinds[kind] = count;
  }
  return result;
}

function snapshotKindSummary(stats) {
  const pieces = [];
  for (const kind of KIND_ORDER) {
    if (stats.kinds[kind]) pieces.push(`${KIND[kind].short} ${stats.kinds[kind]}`);
  }
  return pieces.join(' · ');
}

function showProgress(payload) {
  const wrap = $('#progress');
  if (!wrap) return;
  wrap.classList.remove('hidden');
  S.fadeRunning = payload?.phase === 'fade';
  $('#btn-stop-fade')?.classList.toggle('hidden', !S.fadeRunning);
  const value = Math.max(0, Math.min(1, Number(payload?.progress) || 0));
  const bar = $('.progress-bar i', wrap);
  if (bar) bar.style.width = `${value * 100}%`;
  const label = $('.progress-label', wrap);
  if (label) {
    const pct = Math.round(value * 100);
    label.textContent = `${payload?.label || 'Working'}${value > 0 && value < 1 ? ` · ${pct}%` : ''}`;
  }
}

function hideProgress() {
  $('#progress')?.classList.add('hidden');
  $('#btn-stop-fade')?.classList.add('hidden');
  S.fadeRunning = false;
}

function scheduleHideProgress(delay = 800) {
  clearTimeout(S.progressTimer);
  S.progressTimer = setTimeout(() => {
    if (!S.busy) hideProgress();
  }, delay);
}

function toast(message, type = 'info', ms = 4800) {
  const holder = $('#toasts');
  if (!holder) return;
  const el = P('div', { class: `toast ${type}` });
  el.textContent = String(message);
  holder.append(el);
  while (holder.children.length > 4) holder.firstElementChild.remove();
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transition = 'opacity .2s';
    setTimeout(() => el.remove(), 250);
  }, ms);
}

function showWarnings(list) {
  for (const warning of (list || []).slice(0, 4)) toast(warning, 'warn', 8500);
}

function beginBusy() {
  S.busy += 1;
  document.body.classList.add('is-busy');
  renderTopbar();
}

function endBusy() {
  S.busy = Math.max(0, S.busy - 1);
  if (!S.busy) document.body.classList.remove('is-busy');
  renderTopbar();
}

function handleError(err) {
  const message = errText(err);
  // A failed fade can still leave a usable undo. Refresh the counters after
  // every error, not only after a user cancel.
  api.getState().then((state) => {
    absorbState(state);
    renderTopbar();
  }).catch(() => {});
  if (/Fade cancelled/i.test(message)) {
    toast('Fade stopped. The console is where the fade left it.', 'warn', 7000);
    return;
  }
  if (/IEM safety check stopped/i.test(message)) {
    S.iemBlock = message;
    S.lastWarnings = [];
    if (S.view === 'song') renderSong();
  }
  toast(message, 'error', 10000);
}

async function withBusy(label, fn, options = {}) {
  if (S.busy) {
    toast('Wait for the current action to finish.', 'warn', 2500);
    return null;
  }
  beginBusy();
  if (options.progress !== false) showProgress({ progress: 0, label });
  try {
    return await fn();
  } catch (err) {
    handleError(err);
    return null;
  } finally {
    endBusy();
    scheduleHideProgress();
  }
}

function absorbState(state) {
  if (!state) return;
  if (state.data) S.data = state.data;
  if (state.status) S.status = state.status;
  if (state.info) S.info = state.info;
  S.undo = Boolean(state.undo);
  S.undoCount = Number(state.undoCount) || (state.undo ? 1 : 0);
  S.dataPath = state.dataPath || S.dataPath;
  S.version = state.version || S.version;
  S.smoke = Boolean(state.smoke);
  if (!S.draftsInit) {
    S.hostDraft = S.data?.settings?.host || '';
    S.portDraft = S.data?.settings?.port || 2223;
    S.draftsInit = true;
  }
  if (!S.selectedId || !songById(S.selectedId)) {
    S.selectedId = S.data?.activeSongId || songs()[0]?.id || null;
  }
}

async function boot() {
  bindStatic();
  try {
    const state = await api.getState();
    absorbState(state);
  } catch (err) {
    toast(`Could not load saved data: ${errText(err)}`, 'error', 10000);
  }
  if (!S.data) {
    S.data = {
      songs: [],
      settings: {
        host: '',
        port: 2223,
        fadeSec: 3,
        quickFadeSec: 1.5,
        curve: 'smooth',
        tickMs: 66,
        iemBuses: [],
        safeChannels: [],
        dcaCount: 16,
        allowPostFaderIem: false,
      },
      activeSongId: null,
      iemAnchor: null,
      macros: [],
    };
  }
  render();
  wireEvents();
  scheduleShowCheck(120);
  const host = S.data?.settings?.host;
  if (host) {
    setTimeout(() => {
      if (!S.status.connected && !S.status.connecting) connect(host, S.data.settings.port, true);
    }, 650);
  }
  if (S.data?.settings?.midiEnabled && navigator.requestMIDIAccess) {
    setTimeout(() => enableMidi(true), 900);
  }
  setInterval(() => {
    if (S.view === 'mixer' && S.status.connected && !S.mixer.loading) loadMixerPage(true);
  }, 2300);
  setInterval(() => {
    if (S.view === 'setlist' || S.view === 'song') renderTopbar();
    if (S.view === 'setlist') refreshShowCheck();
  }, 60000);
}

function bindStatic() {
  $('#btn-go')?.addEventListener('click', goNext);
  $('#btn-prev')?.addEventListener('click', goPrev);
  $('#btn-undo')?.addEventListener('click', undoRecall);
  $('#btn-stop-fade')?.addEventListener('click', async () => {
    try {
      const result = await api.stopFade();
      if (result?.stopped) toast('Fade stopped where it is.', 'warn', 5000);
    } catch (err) {
      toast(errText(err), 'error');
    }
  });
  for (const button of $$('.rail [data-view]')) {
    button.addEventListener('click', () => showView(button.dataset.view));
  }
}

function wireEvents() {
  api.on('wing:status', (status) => {
    const wasConnected = Boolean(S.status.connected);
    const wasReconnecting = Boolean(S.status.reconnecting);
    S.status = { ...S.status, ...status };
    const isConnected = Boolean(status.connected);
    if (wasConnected && !isConnected) S.iemScan = null;
    renderTopbar();
    if (wasConnected !== isConnected) {
      render();
      if (isConnected && S.view === 'mixer') loadMixerPage();
      if (isConnected && S.view === 'wing') loadScenes(true);
      if (isConnected && wasReconnecting) toast('Console reconnected. Check the mix before the next GO.', 'success', 6000);
    }
    scheduleShowCheck(600);
  });

  api.on('store:changed', (payload) => {
    if (payload?.data) S.data = payload.data;
    if (!S.selectedId || !songById(S.selectedId)) {
      S.selectedId = S.data?.activeSongId || songs()[0]?.id || null;
    }
    renderTopbar();
    S.previewKey = '';
    scheduleShowCheck();
    if (S.view === 'mixer') return;
    render();
  });

  api.on('wing:progress', (payload) => {
    showProgress(payload);
    if (Number(payload?.progress) >= 1) scheduleHideProgress(1000);
  });

  api.on('wing:traffic', (entry) => {
    S.oscLog.push(entry);
    if (S.oscLog.length > 150) S.oscLog.splice(0, S.oscLog.length - 150);
    if (S.view === 'tools') renderOscLog();
  });

  api.on('wing:main-restore', (payload) => {
    S.mainRestore = Boolean(payload?.available);
    if (S.view === 'mixer') renderMixer();
  });

  document.addEventListener('click', onClick);
  document.addEventListener('change', onChange);
  document.addEventListener('input', onInput);
  document.addEventListener('keydown', onKeyDown);
  $('#keys-overlay')?.addEventListener('click', (event) => {
    if (event.target.id === 'keys-overlay') closeKeys();
  });
  document.addEventListener('pointerdown', (event) => {
    if (event.target.classList?.contains('fader')) {
      S.mixer.drag.add(event.target.closest('.strip')?.dataset.index);
    }
  });
  document.addEventListener('pointerup', () => {
    setTimeout(() => S.mixer.drag.clear(), 350);
  });
}

function render() {
  renderTopbar();
  renderRail();
  if (S.view === 'setlist') renderSetlist();
  else if (S.view === 'song') renderSong();
  else if (S.view === 'mixer') renderMixer();
  else if (S.view === 'wing') renderWing();
  else if (S.view === 'tools') renderTools();
}

function modelLabel(model) {
  const key = String(model || '').toLowerCase();
  if (key === 'ngc-full' || key === 'wing') return 'WING';
  if (key.includes('rack')) return 'WING Rack';
  if (key.includes('compact')) return 'WING Compact';
  return model || 'WING';
}

function renderTopbar() {
  const active = activeSong();
  const next = nextSong();
  const nowEl = $('#now-song');
  const nextEl = $('#next-song');
  if (nowEl) nowEl.textContent = active?.name || '—';
  if (nextEl) nextEl.textContent = next?.name || '—';

  const go = $('#btn-go');
  if (go) {
    go.innerHTML = next ? `GO <span>${fmtSec(next.fade?.sec ?? S.data?.settings?.fadeSec ?? 3)}</span>` : 'GO';
    go.disabled = !next || !S.status.connected || S.busy > 0;
    go.title = next
      ? `Recall "${next.name}" (Space)`
      : 'No next song. Add songs or recall a song from the setlist.';
  }
  const prev = $('#btn-prev');
  if (prev) {
    const target = prevSong();
    prev.disabled = !target || !S.status.connected || S.busy > 0;
    prev.title = target ? `Recall "${target.name}" (P)` : 'No previous song';
  }
  const undo = $('#btn-undo');
  if (undo) {
    undo.innerHTML = S.undoCount > 1 ? `UNDO ${S.undoCount}` : 'UNDO';
    undo.disabled = !S.undo || !S.status.connected || S.busy > 0;
    undo.title = S.undo
      ? `Undo the last recall (U) · ${S.undoCount} step${S.undoCount === 1 ? '' : 's'} available`
      : 'Nothing to undo';
  }

  const dot = $('#conn-dot');
  const connected = Boolean(S.status.connected);
  if (dot) {
    dot.className = `dot ${connected ? 'on' : S.status.reconnecting || S.status.connecting ? 'busy' : S.status.error ? 'error' : ''}`;
  }
  const text = $('#conn-text');
  if (text) {
    text.textContent = connected
      ? S.status.name || 'WING'
      : S.status.reconnecting
        ? 'Reconnecting…'
        : S.status.connecting
          ? 'Connecting…'
          : 'Offline';
  }
  const sub = $('#conn-sub');
  if (sub) {
    sub.textContent = connected
      ? `${S.status.host} · ${S.status.latencyMs == null ? '—' : S.status.latencyMs} ms${S.status.readOnly ? ' · READ-ONLY' : ''}`
      : S.status.reconnecting
        ? S.status.error || 'Lost contact. The app keeps trying.'
        : S.status.error
          ? 'Check connection'
          : 'No console';
    sub.style.color = connected && S.status.readOnly ? '#ff9b9b' : '';
  }
  const badge = $('#iem-badge');
  if (badge) {
    const buses = S.data?.settings?.iemBuses || [];
    badge.textContent = buses.length ? `IEM ${fmtRanges(buses)}` : 'IEM OFF';
    badge.className = `iem-badge ${buses.length ? '' : 'off'}`;
    badge.title = buses.length
      ? `Protected buses: ${fmtRanges(buses)}. These are never saved or recalled.`
      : 'No IEM buses protected. Set them in Tools.';
  }
}

function renderRail() {
  for (const button of $$('.rail [data-view]')) {
    button.classList.toggle('active', button.dataset.view === S.view);
  }
}

function showView(view) {
  S.view = view;
  for (const section of $$('.view')) section.classList.toggle('active', section.id === `view-${view}`);
  renderRail();
  if (view === 'setlist') renderSetlist();
  else if (view === 'song') renderSong();
  else if (view === 'mixer') {
    renderMixer();
    loadMixerPage();
  } else if (view === 'wing') {
    renderWing();
    if (S.status.connected) loadScenes();
  } else if (view === 'tools') {
    renderTools();
  }
  $('#main').scrollTop = 0;
}

async function connect(host, port, silent = false) {
  if (!host) {
    toast('Enter the WING IP address.', 'warn');
    return;
  }
  if (S.busy) return;
  beginBusy();
  try {
    const result = await api.connect({ host: String(host).trim(), port: Number(port) || 2223 });
    if (result?.data) S.data = result.data;
    if (result?.status) S.status = result.status;
    S.hostDraft = String(host).trim();
    S.portDraft = Number(port) || 2223;
    toast(`Connected to ${result?.status?.name || 'the WING'}.`, 'success', 3500);
    render();
  } catch (err) {
    S.status = { ...S.status, connecting: false, error: errText(err) };
    if (!silent) toast(errText(err), 'error', 9000);
    render();
  } finally {
    endBusy();
  }
}

async function discover() {
  if (S.discoverBusy) return;
  S.discoverBusy = true;
  S.discovered = null;
  renderSetlist();
  try {
    const found = await api.discover();
    S.discovered = found || [];
    if (!found?.length) toast('No WING found. Check that the laptop is on the same network.', 'warn', 7000);
  } catch (err) {
    toast(errText(err), 'error');
  } finally {
    S.discoverBusy = false;
    renderSetlist();
  }
}

function renderSetlist() {
  const search = $('#setlist-search');
  const searchWasFocused = Boolean(search && document.activeElement === search);
  const caret = searchWasFocused ? search.selectionStart ?? 0 : 0;
  const card = $('#connection-card');
  if (card) card.innerHTML = connectionCard();
  const check = $('#showcheck-card');
  if (check) check.innerHTML = showCheckCard();
  const body = $('#setlist-body');
  if (!body) return;
  body.innerHTML = setlistTable();
  applySetlistFilter();
  if (searchWasFocused) {
    const next = $('#setlist-search');
    if (next) {
      next.focus();
      next.setSelectionRange(caret, caret);
    }
  }
}

async function refreshShowCheck() {
  if (S.showCheckBusy || !S.data) return;
  S.showCheckBusy = true;
  try {
    S.showCheck = await api.showCheck(S.iemScan, S.guardScenes, {
      enabled: Boolean(S.midi.access),
      inputs: (S.midi.inputs || []).map((input) => input.name),
    });
  } catch {
    /* the card keeps the last result */
  } finally {
    S.showCheckBusy = false;
    if (S.view === 'setlist') renderSetlist();
  }
}

function scheduleShowCheck(delay = 450) {
  clearTimeout(S.checkTimer);
  S.checkTimer = setTimeout(() => refreshShowCheck(), delay);
}

async function runFullCheck() {
  if (S.showCheckBusy) return;
  if (S.status.connected) await scanIem();
  await refreshShowCheck();
  const check = S.showCheck;
  if (!check) return;
  if (check.ok) toast(`Show check passed (${check.score}/100).`, 'success', 5000);
  else toast(`Show check: ${check.fails} blocker${check.fails === 1 ? '' : 's'} and ${check.warns} warning${check.warns === 1 ? '' : 's'}.`, 'warn', 7000);
}

function checkRow(item) {
  const action = item.action
    ? `<button class="check-action" data-action="check-jump" data-target="${esc(item.action)}" ${item.songId ? `data-id="${esc(item.songId)}"` : ''}>Fix</button>`
    : '';
  return `<div class="check-row ${item.level}">
    <span class="check-dot"></span>
    <div class="check-body">
      <strong>${esc(item.title)}</strong>
      <span>${esc(item.detail)}</span>
    </div>
    ${action}
  </div>`;
}

function showCheckCard() {
  const check = S.showCheck;
  if (!check) {
    return `<section class="card showcheck idle">
      <div class="check-head">
        <div class="score"><span>—</span></div>
        <div class="check-title"><h3>Show check</h3><p>Testing the setlist, IEM protection and connection.</p></div>
        <button class="btn needs-idle" data-action="run-check" ${S.showCheckBusy ? 'disabled' : ''}>${S.showCheckBusy ? '<span class="spinner"></span>Checking' : 'Run full check'}</button>
      </div>
    </section>`;
  }
  const label = check.ok
    ? check.warns
      ? 'Ready with warnings'
      : 'Ready for the show'
    : 'Not ready yet';
  const tone = check.ok ? (check.warns ? 'warn' : 'ok') : 'bad';
  const summary = `${check.fails} blocker${check.fails === 1 ? '' : 's'} · ${check.warns} warning${check.warns === 1 ? '' : 's'} · ${check.stats.songs} song${check.stats.songs === 1 ? '' : 's'}`;
  return `<section class="card showcheck ${tone}">
    <div class="check-head">
      <div class="score"><span>${check.score}</span><small>/100</small></div>
      <div class="check-title">
        <h3>${esc(label)}</h3>
        <p>${esc(summary)}</p>
      </div>
      <button class="btn needs-idle" data-action="run-check" ${S.showCheckBusy ? 'disabled' : ''}>${S.showCheckBusy ? '<span class="spinner"></span>Checking' : 'Run full check'}</button>
    </div>
    <div class="check-list">${check.checks.map(checkRow).join('')}</div>
    <div class="note" style="margin-top:10px">A full check scans the IEM sends from the console. Everything else is checked from the saved show data.</div>
  </section>`;
}

function connectionCard() {
  const status = S.status;
  const connected = Boolean(status.connected);
  const reconnecting = Boolean(status.reconnecting);
  const dotClass = connected ? 'on' : reconnecting || status.connecting ? 'busy' : status.error ? 'error' : '';
  const title = connected
    ? status.name || 'WING'
    : reconnecting
      ? 'Reconnecting…'
      : status.connecting
        ? 'Connecting…'
        : 'No console';
  const line = connected
    ? `${modelLabel(status.model)} · ${status.host}:${status.port} · ${status.latencyMs == null ? '—' : status.latencyMs} ms`
    : status.error || 'Connect to the console on your network.';
  const discovered = (S.discovered || [])
    .map(
      (item) =>
        `<button class="btn tiny" data-action="use-console" data-host="${esc(item.ip)}">${esc(item.name || 'WING')} · ${esc(item.ip)}</button>`,
    )
    .join('');

  return `<section class="card connection">
    <div class="who">
      <span class="dot ${dotClass}"></span>
      <div>
        <h3>${esc(title)}</h3>
        <p>${esc(line)}</p>
        ${connected && status.activeScene ? `<p class="mono" style="margin-top:4px">Scene: ${esc(status.activeScene)}</p>` : ''}
      </div>
    </div>
    ${
      connected
        ? `<div class="inline">
            <button class="btn" data-action="discover" ${S.discoverBusy ? 'disabled' : ''}>${S.discoverBusy ? '<span class="spinner"></span>Scanning' : 'Rescan network'}</button>
            <button class="btn danger" data-action="disconnect">Disconnect</button>
          </div>`
        : reconnecting
          ? `<div class="inline">
              <span class="note">Attempt ${esc(status.reconnectAttempt || 1)}. The app retries by itself.</span>
              <button class="btn danger" data-action="disconnect">Stop retrying</button>
            </div>`
          : `<div class="conn-form">
            <div class="field"><label>Console IP</label><input class="input" data-draft="host" value="${esc(S.hostDraft)}" placeholder="192.168.1.62" spellcheck="false" /></div>
            <div class="field"><label>Port</label><input class="input port" data-draft="port" value="${esc(S.portDraft)}" inputmode="numeric" /></div>
            <button class="btn primary needs-idle" data-action="connect">Connect</button>
            <button class="btn needs-idle" data-action="discover" ${S.discoverBusy ? 'disabled' : ''}>${S.discoverBusy ? '<span class="spinner"></span>Scanning' : 'Discover'}</button>
          </div>`
    }
    ${connected && status.readOnly ? '<div class="help" style="color:#ff9b9b"><strong>OSC Remote Lock is ON.</strong> The WING will ignore every write. Turn it off in SETUP → REMOTE, then reconnect.</div>' : ''}
    <div class="help"><strong>WING control uses the network.</strong> OSC goes to UDP port 2223. The USB/ASIO connection carries audio and MIDI only; it cannot change the mix. WiFi works, but a cable gives cleaner fades.</div>
    ${discovered ? `<div class="discover-list">${discovered}</div>` : ''}
  </section>`;
}

function setlistTable() {
  const list = songs();
  const activeId = S.data?.activeSongId;
  if (!list.length) {
    return `<div class="card empty setlist-empty">
      <span class="badge">START HERE</span>
      <strong>No songs yet</strong>
      <p>Build the show one song at a time. Each song keeps its own mix and recall scope.</p>
      <ol class="empty-steps">
        <li>Connect the WING in the card above.</li>
        <li>Add a song and give it a name.</li>
        <li>Open the song, then press <strong>Capture from WING</strong>.</li>
      </ol>
      <div style="margin-top:14px"><button class="btn primary" data-action="add-song">+ Add first song</button></div>
    </div>`;
  }
  const query = String(S.setlistQuery || '').trim();
  const rows = list
    .map((song, index) => {
      const stats = snapshotStats(song.snapshot);
      const isActive = song.id === activeId;
      const isSelected = song.id === S.selectedId;
      const search = `${song.name} ${song.artist || ''} ${song.key || ''} ${song.bpm || ''}`.toLowerCase();
      return `<tr class="${isActive ? 'active-row' : ''} ${isSelected ? 'selected-row' : ''}" data-select-id="${esc(song.id)}" data-search="${esc(search)}">
        <td class="num">${index + 1}</td>
        <td class="song-cell">
          <div class="name">${esc(song.name)}</div>
          <div class="by">${esc(song.artist || 'No artist')}</div>
        </td>
        <td>${esc(song.key || '—')}</td>
        <td>${song.bpm ? esc(song.bpm) : '—'}</td>
        <td>${fmtSec(song.fade?.sec ?? 0)}</td>
        <td><span class="pill ${stats.strips ? 'ready' : 'missing'}">${stats.strips ? `READY · ${stats.strips}` : 'EMPTY'}</span></td>
        <td>
          <div class="actions">
            <button class="btn tiny needs-idle" data-action="recall-song" data-id="${esc(song.id)}" title="Recall ${esc(song.name)}" ${!stats.strips ? 'disabled' : ''}>Recall</button>
            <button class="btn tiny" data-action="open-song" data-id="${esc(song.id)}" title="Open the settings for ${esc(song.name)}">Scene</button>
            <button class="icon-btn" data-action="move-song" data-id="${esc(song.id)}" data-dir="-1" title="Move ${esc(song.name)} up" aria-label="Move ${esc(song.name)} up" ${index === 0 ? 'disabled' : ''}>↑</button>
            <button class="icon-btn" data-action="move-song" data-id="${esc(song.id)}" data-dir="1" title="Move ${esc(song.name)} down" aria-label="Move ${esc(song.name)} down" ${index === list.length - 1 ? 'disabled' : ''}>↓</button>
            <button class="icon-btn" data-action="duplicate-song" data-id="${esc(song.id)}" title="Duplicate ${esc(song.name)}" aria-label="Duplicate ${esc(song.name)}">⧉</button>
            <button class="icon-btn" data-action="delete-song" data-id="${esc(song.id)}" title="Delete ${esc(song.name)}" aria-label="Delete ${esc(song.name)}">×</button>
          </div>
        </td>
      </tr>`;
    })
    .join('');
  return `<div class="setlist-tools">
      <div class="setlist-find">
        <input id="setlist-search" class="input" type="search" value="${esc(query)}" placeholder="Find a song, artist or key" autocomplete="off" spellcheck="false" aria-label="Find a song" />
      </div>
      <span id="setlist-count" class="note" role="status" aria-live="polite">${list.length} song${list.length === 1 ? '' : 's'}</span>
    </div>
    <div class="table-wrap"><table class="table setlist-table">
    <thead><tr><th>#</th><th>Song</th><th>Key</th><th>BPM</th><th>Fade</th><th>Scene</th><th></th></tr></thead>
    <tbody>${rows}</tbody>
  </table></div>
  <div id="setlist-no-match" class="note" role="status" aria-live="polite" hidden>No song matches that search.</div>
  <div class="note" style="margin-top:10px">Click a row to select it. <strong>Recall</strong> applies only the scopes enabled for that song. Protected IEM buses and sends are never written.</div>`;
}

function applySetlistFilter() {
  const rows = $$('#setlist-body tr[data-search]');
  if (!rows.length) return;
  const query = String(S.setlistQuery || '').trim().toLowerCase();
  let shown = 0;
  for (const row of rows) {
    const match = !query || row.dataset.search.includes(query);
    row.hidden = !match;
    if (match) shown++;
  }
  const count = $('#setlist-count');
  if (count) {
    count.textContent = query
      ? `${shown} of ${rows.length} song${rows.length === 1 ? '' : 's'}`
      : `${rows.length} song${rows.length === 1 ? '' : 's'}`;
  }
  const empty = $('#setlist-no-match');
  if (empty) empty.hidden = !(query && shown === 0);
}

function renderSong() {
  const holder = $('#view-song');
  if (!holder) return;
  const song = selectedSong();
  if (!song) {
    holder.innerHTML = `<div class="card empty"><strong>No song selected</strong>Choose a song from the setlist, or add one.<div style="margin-top:14px"><button class="btn" data-action="go-setlist">Open setlist</button></div></div>`;
    return;
  }
  const stats = snapshotStats(song.snapshot);
  const settings = S.data.settings;
  const iem = settings.iemBuses || [];
  const isActive = song.id === S.data.activeSongId;
  const fade = song.fade || { sec: 3, per: {} };
  const warnings = S.lastWarnings || [];

  holder.innerHTML = `
    <div class="song-head">
      <div class="song-head-main">
        <input class="song-title" data-song-field="name" value="${esc(song.name)}" aria-label="Song name" />
        <input class="song-artist" data-song-field="artist" value="${esc(song.artist)}" placeholder="Artist" aria-label="Artist" />
        <div class="song-meta">
          <div class="field"><label>Key</label><input class="input" data-song-field="key" value="${esc(song.key)}" placeholder="E" /></div>
          <div class="field"><label>BPM</label><input class="input" data-song-field="bpm" value="${song.bpm ?? ''}" inputmode="numeric" placeholder="120" /></div>
          <div class="field wide"><label>Status</label><div class="status-line" style="padding-top:8px"><span class="pill ${isActive ? 'on' : stats.strips ? 'ready' : 'missing'}">${isActive ? 'ON STAGE' : stats.strips ? 'CAPTURED' : 'NOT CAPTURED'}</span></div></div>
        </div>
      </div>
      <div class="song-actions">
        <button class="btn needs-idle" data-action="capture-song" data-id="${esc(song.id)}" title="Read the current mix from the WING and save it to this song">Capture from WING</button>
        <button class="btn needs-idle" data-action="duplicate-song" data-id="${esc(song.id)}">Duplicate</button>
        <button class="btn primary needs-idle" data-action="recall-song" data-id="${esc(song.id)}" ${!stats.strips ? 'disabled' : ''}>Recall this song</button>
      </div>
    </div>

    ${S.iemBlock ? `<div class="alert"><strong>Recall blocked by IEM safety.</strong><br />${esc(S.iemBlock)}</div>` : ''}
    ${
      warnings.length
        ? `<div class="alert warn"><strong>Last recall notes</strong><ul>${warnings.map((w) => `<li>${esc(w)}</li>`).join('')}</ul></div>`
        : ''
    }

    <div id="recall-preview">${previewHtml(S.previewKey === previewKeyFor(song) ? S.preview : null)}</div>

    <div class="grid song">
      <div class="stack">
        <section class="card">
          <div class="section-title">
            <div><h3>Recall scope</h3><p class="sub">Save stores the value. Recall writes it back. Uncheck a part to leave it alone.</p></div>
            <span class="badge">${stats.strips} strips · ${stats.values} values</span>
          </div>
          <div class="table-wrap">
            <table class="table scope-table">
              <thead><tr><th>Group</th><th>Save</th><th>Recall</th><th>Parts</th><th>Fade</th></tr></thead>
              <tbody>${KIND_ORDER.map((kind) => scopeRow(kind, song, settings)).join('')}</tbody>
            </table>
          </div>
          <div class="note" style="margin-top:10px">
            <strong>IEM safety:</strong> ${iem.length ? `buses ${fmtRanges(iem)} are protected. Their masters and every send to them are never saved or recalled.` : 'no IEM buses are protected. Set them in Tools before you rely on this.'}
            <br />DCAs are off by default because one DCA can control a protected IEM bus fader.
          </div>
        </section>

        <section class="card">
          <div class="section-title"><div><h3>Song notes</h3><p class="sub">Visible during the show.</p></div></div>
          <textarea data-song-field="notes" rows="4" placeholder="Count, cues, who starts…">${esc(song.notes)}</textarea>
        </section>
      </div>

      <div class="stack">
        <section class="card">
          <div class="section-title"><div><h3>Fade</h3><p class="sub">Per song. Per group overrides are in the table.</p></div></div>
          <div class="field" style="max-width:150px">
            <label>Default fade (seconds)</label>
            <input class="input" type="number" min="0" max="60" step="0.5" data-song-fade value="${esc(fade.sec)}" />
          </div>
          <div class="kv" style="margin-top:14px">
            <div class="k">Curve</div><div class="v">${esc(settings.curve === 'linear' ? 'Linear' : 'Smooth')}</div>
            <div class="k">Update rate</div><div class="v">${esc(settings.tickMs)} ms</div>
            <div class="k">IEM protection</div><div class="v">${iem.length ? `<span class="badge green">BUS ${fmtRanges(iem)}</span>` : '<span class="badge red">OFF</span>'}</div>
          </div>
          <div class="note" style="margin-top:12px">Faders, pans and send levels move continuously. Mutes dip the fader first, then mute, so they do not click.</div>
        </section>

        <section class="card">
          <div class="section-title">
            <div><h3>IEM safety</h3><p class="sub">PRE-fader sends stay fixed when a channel fader moves.</p></div>
            <button class="btn tiny needs-idle" data-action="scan-iem">Scan</button>
          </div>
          ${renderIemCard(settings)}
        </section>

        <section class="card">
          <div class="section-title"><div><h3>Saved scene</h3><p class="sub">${stats.strips ? `Captured ${timeAgo(song.snapshot?.createdAt)}` : 'Not captured yet'}</p></div></div>
          <div class="kv">
            <div class="k">Strips</div><div class="v">${stats.strips}</div>
            <div class="k">Values</div><div class="v">${stats.values}</div>
            <div class="k">Groups</div><div class="v">${esc(snapshotKindSummary(stats) || '—')}</div>
            <div class="k">Captured</div><div class="v">${esc(fmtDate(song.snapshot?.createdAt))}</div>
            <div class="k">Console scene</div><div class="v mono">${esc(song.snapshot?.scene || '—')}</div>
          </div>
        </section>

        ${historyCard(song)}

        <section class="card">
          <button class="btn danger" data-action="delete-song" data-id="${esc(song.id)}">Delete song</button>
        </section>
      </div>
    </div>`;
  loadPreview(song);
}

function previewKeyFor(song) {
  const settings = S.data?.settings || {};
  return [
    song.id,
    song.updatedAt,
    song.snapshot?.createdAt || 0,
    (settings.iemBuses || []).join(','),
    (settings.safeChannels || []).join(','),
  ].join('|');
}

async function loadPreview(song) {
  const key = previewKeyFor(song);
  if (S.previewKey === key) return;
  S.previewKey = key;
  let preview = null;
  try {
    preview = await api.previewSong(song.id);
  } catch {
    preview = null;
  }
  if (S.previewKey !== key) return;
  S.preview = preview;
  const holder = $('#recall-preview');
  if (holder && S.view === 'song') holder.innerHTML = previewHtml(preview);
}

function previewHtml(preview) {
  if (!preview) {
    return `<section class="card preview-card">
      <div class="section-title"><div><h3>Recall preview</h3><p class="sub">Capture this song to see what a recall will write.</p></div></div>
      <div class="note">The preview is calculated from the saved scene and the song scope. It never reads or writes the console.</div>
    </section>`;
  }
  const pieces = KIND_ORDER.filter((kind) => preview.kinds[kind]).map(
    (kind) => `${KIND[kind].short} ${preview.kinds[kind].strips}`,
  );
  const protectedCount = preview.skipped.iemBuses + preview.skipped.iemSends;
  return `<section class="card preview-card">
    <div class="section-title">
      <div><h3>Recall preview</h3><p class="sub">What this recall covers. Values that already match are skipped.</p></div>
      <span class="badge ${preview.strips ? 'green' : 'red'}">${preview.strips ? 'READY' : 'EMPTY SCOPE'}</span>
    </div>
    <div class="preview-grid">
      <div class="metric"><strong>${preview.strips}</strong><span>strips</span></div>
      <div class="metric"><strong>${preview.values}</strong><span>values</span></div>
      <div class="metric"><strong>${fmtSec(preview.durationMs / 1000)}</strong><span>fade</span></div>
      <div class="metric"><strong>${protectedCount}</strong><span>IEM values skipped</span></div>
    </div>
    <div class="preview-kinds">${pieces.length ? esc(pieces.join(' · ')) : 'No groups are in the recall scope.'}</div>
    ${preview.skipped.safeChannels ? `<div class="note" style="margin-top:8px">${preview.skipped.safeChannels} safe strip${preview.skipped.safeChannels === 1 ? ' is' : 's are'} never touched.</div>` : ''}
    ${protectedCount ? `<div class="note" style="margin-top:8px">${preview.skipped.iemBuses} protected bus master${preview.skipped.iemBuses === 1 ? '' : 's'} and ${preview.skipped.iemSends} send${preview.skipped.iemSends === 1 ? '' : 's'} to them are excluded.</div>` : ''}
  </section>`;
}

function historyCard(song) {
  const list = song.history || [];
  const rows = list
    .map((item) => {
      const stats = snapshotStats(item);
      return `<div class="history-row">
        <div><strong>${esc(fmtDate(item.createdAt))}</strong><span>${stats.strips} strips · ${stats.values} values${item.scene ? ` · ${esc(item.scene)}` : ''}</span></div>
        <button class="btn tiny needs-idle" data-action="restore-snapshot" data-id="${esc(song.id)}" data-at="${esc(item.createdAt)}">Restore</button>
      </div>`;
    })
    .join('');
  return `<section class="card">
    <div class="section-title"><div><h3>Scene history</h3><p class="sub">The last five captures. Restore puts an older one back.</p></div><span class="badge">${list.length}</span></div>
    ${rows || '<div class="note">No older captures yet. Each new capture keeps the scene it replaces.</div>'}
    <div class="note" style="margin-top:8px">Restore changes the saved scene only. It does not write to the console until you recall the song.</div>
  </section>`;
}

function scopeRow(kind, song, settings) {
  const meta = KIND[kind];
  const scope = song.scope[kind];
  const fadeVal = song.fade.per?.[kind] ?? '';
  const parts = meta.parts
    .map(
      (part) =>
        `<label class="chip-check"><input type="checkbox" data-part-kind="${kind}" data-part-key="${part}" ${scope[part] ? 'checked' : ''} />${PART_LABEL[part]}</label>`,
    )
    .join('');
  const range = kind === 'dca' ? `1–${settings.dcaCount || 16}` : meta.range;
  const iem = kind === 'bus' && settings.iemBuses?.length ? ` · IEM ${fmtRanges(settings.iemBuses)}` : '';
  return `<tr>
    <td><div class="kind-name">${meta.label}</div><div class="kind-sub">${range}${iem}</div></td>
    <td><input class="cb" type="checkbox" data-scope-kind="${kind}" data-scope-key="save" ${scope.save ? 'checked' : ''} aria-label="Save ${meta.label}" /></td>
    <td><input class="cb" type="checkbox" data-scope-kind="${kind}" data-scope-key="recall" ${scope.recall ? 'checked' : ''} aria-label="Recall ${meta.label}" /></td>
    <td><div class="parts">${parts}</div></td>
    <td><input class="input mini" type="number" min="0" max="60" step="0.5" placeholder="${esc(song.fade.sec)}" data-fade-kind="${kind}" value="${fadeVal === '' ? '' : esc(fadeVal)}" aria-label="${meta.label} fade override" /></td>
  </tr>`;
}

function iemRowRisky(row) {
  const mode = String(row?.mode || '').toUpperCase();
  const on = row?.on;
  return mode !== 'PRE' && (on === null || on === undefined || Number(on) === 1);
}

function renderIemCard(settings) {
  const buses = settings.iemBuses || [];
  const safe = settings.safeChannels || [];
  const scan = S.iemScan;
  const rows = scan?.rows || [];
  const bad = rows.filter(iemRowRisky);
  const incomplete = Boolean(scan && scan.complete === false);
  return `<div class="kv">
      <div class="k">Protected buses</div><div class="v">${buses.length ? `<span class="badge green">${fmtRanges(buses)}</span>` : '<span class="badge red">none</span>'}</div>
      <div class="k">Never touched strips</div><div class="v">${safe.length ? fmtRanges(safe) : '—'}</div>
      <div class="k">POST sends</div><div class="v">${scan ? (incomplete ? '<span class="badge red">incomplete</span>' : bad.length ? `<span class="badge red">${bad.length} risky</span>` : '<span class="badge green">all PRE</span>') : '<span class="badge">not scanned</span>'}</div>
    </div>
    <div class="note" style="margin-top:10px">The app never writes protected bus masters or any send to them. A POST-fader send still follows its channel fader, so a POST send can move the IEM mix indirectly. Use PRE sends for a fully safe show.</div>
    ${incomplete ? `<div class="alert warn" style="margin-top:10px"><strong>Scan incomplete.</strong> ${scan.errors?.length || 0} strip(s) could not be read. Scan again before you trust this result.</div>` : ''}
    ${
      scan && bad.length
        ? `<div class="table-wrap" style="margin-top:10px"><table class="table scan-table"><thead><tr><th>Strip</th><th>Bus</th><th>Mode</th></tr></thead><tbody>${bad
            .slice(0, 6)
            .map(
              (row) =>
                `<tr><td>${row.kind === 'aux' ? 'Aux' : 'Input'} ${row.index}</td><td>${row.bus}</td><td class="mode-bad">${esc(row.mode || 'UNKNOWN')}</td></tr>`,
            )
            .join('')}</tbody></table></div>
          <div style="margin-top:8px"><button class="btn tiny needs-idle" data-action="fix-iem">Set ${bad.length} POST send${bad.length === 1 ? '' : 's'} to PRE</button></div>`
        : ''
    }`;
}

function renderMixer() {
  const holder = $('#view-mixer');
  if (!holder) return;
  if (!S.data) return;
  if (!S.status.connected) {
    holder.innerHTML = `<div class="page-head"><div><h2>Mixer</h2><p>Live control of inputs, buses, mains, matrices and DCAs.</p></div></div>
      <div class="card empty"><strong>Console offline</strong>Connect to the WING to use the mixer.<div style="margin-top:14px"><button class="btn primary" data-action="go-setlist">Go to connection</button></div></div>`;
    return;
  }
  if (!S.mixer.rows.length) S.mixer.to = S.mixer.from + S.mixer.count - 1;
  const tabs = KIND_ORDER.map(
    (kind) => `<button data-action="mixer-kind" data-kind="${kind}" class="${S.mixer.kind === kind ? 'active' : ''}">${KIND[kind].label.toUpperCase()}</button>`,
  ).join('');
  holder.innerHTML = `<div class="page-head"><div><h2>Mixer</h2><p>Live strip control. Changes go straight to the console.</p></div>
      <div class="inline"><span class="badge">${esc(modelLabel(S.status.model))}</span><span class="badge">${S.status.host}</span></div>
    </div>
    <div class="mixer-head">
      <div class="mixer-tabs">${tabs}</div>
      <div class="mixer-tools">
        <button class="btn tiny" data-action="mixer-page" data-dir="-1">◀</button>
        <span class="page-info" id="mixer-page-info">${S.mixer.from}–${S.mixer.to}</span>
        <button class="btn tiny" data-action="mixer-page" data-dir="1">▶</button>
        <button class="btn tiny" data-action="mixer-refresh">Refresh</button>
        <span class="badge" style="margin-left:6px">${fmtSec(S.data.settings.quickFadeSec ?? 1.5)} dip</span>
        <button class="btn tiny needs-idle" data-action="fade-main-out">Fade mains</button>
        <button class="btn tiny needs-idle" data-action="fade-main-restore" ${S.mainRestore ? '' : 'disabled'}>Restore</button>
      </div>
    </div>
    <div id="mixer-grid" class="mixer-grid">${mixerCards(S.mixer.rows)}</div>
    <div class="note" style="margin-top:12px">Faders show −60 dB or lower as −∞. <strong>FADE</strong> dips the strip to silence, mutes it, then puts the fader back for the next unmute.</div>`;
  updateMixerDom();
}

function mixerCards(rows) {
  if (!rows.length) {
    const placeholders = [];
    for (let i = S.mixer.from; i <= S.mixer.to; i += 1) {
      placeholders.push(
        `<div class="strip" data-kind="${S.mixer.kind}" data-index="${i}"><div class="strip-head"><span class="idx">${KIND[S.mixer.kind].short} ${i}</span><span class="name">—</span></div><div class="fader-wrap"><input class="fader" type="range" min="-60" max="10" step="0.1" value="-6" disabled /></div><div class="db">—</div><div class="strip-btns"><button class="mute" disabled>MUTE</button><button class="fade-btn" disabled>FADE</button></div></div>`,
      );
    }
    return placeholders.join('');
  }
  return rows.map((row) => stripCard(row)).join('');
}

function stripCard(row) {
  const fdr = Number.isFinite(Number(row.fdr)) ? Math.max(-60, Math.min(10, Number(row.fdr))) : -60;
  const muted = Number(row.mute) === 1;
  return `<div class="strip ${muted ? 'muted' : ''}" data-kind="${S.mixer.kind}" data-index="${row.index}">
    <div class="strip-head"><span class="idx">${KIND[S.mixer.kind].short} ${row.index}</span><span class="name">${esc(row.name)}</span></div>
    <div class="fader-wrap"><input class="fader" type="range" min="-60" max="10" step="0.1" value="${fdr}" ${row.fdr === null ? 'disabled' : ''} aria-label="${esc(row.name)} fader" /></div>
    <div class="db">${fmtDb(row.fdr)}</div>
    <div class="strip-btns"><button class="mute ${muted ? 'on' : ''}" data-action="mixer-mute" data-index="${row.index}">MUTE</button><button class="fade-btn needs-idle" data-action="mixer-dip" data-index="${row.index}" title="Fade to mute">FADE</button></div>
  </div>`;
}

function updateMixerDom() {
  const grid = $('#mixer-grid');
  if (!grid) return;
  const rows = S.mixer.rows || [];
  const indexes = [...grid.children].map((el) => Number(el.dataset.index));
  const incoming = rows.map((row) => row.index);
  if (incoming.length && (indexes.length !== incoming.length || indexes.some((v, i) => v !== incoming[i]))) {
    grid.innerHTML = mixerCards(rows);
  } else if (!incoming.length && grid.children.length) {
    grid.innerHTML = mixerCards([]);
  }
  for (const row of rows) {
    const card = grid.querySelector(`.strip[data-index="${row.index}"]`);
    if (!card) continue;
    const name = $('.name', card);
    if (name) name.textContent = row.name || `CH ${row.index}`;
    const fader = $('.fader', card);
    if (fader && document.activeElement !== fader && !S.mixer.drag.has(String(row.index))) {
      fader.value = String(Number.isFinite(Number(row.fdr)) ? Math.max(-60, Math.min(10, Number(row.fdr))) : -60);
      fader.disabled = row.fdr === null;
    }
    const db = $('.db', card);
    if (db) db.textContent = fmtDb(row.fdr);
    const mute = $('.mute', card);
    if (mute) {
      mute.classList.toggle('on', Number(row.mute) === 1);
      mute.dataset.index = String(row.index);
    }
    card.classList.toggle('muted', Number(row.mute) === 1);
  }
  const info = $('#mixer-page-info');
  if (info) info.textContent = `${S.mixer.from}–${S.mixer.to}`;
}

async function loadMixerPage(silent = false) {
  if (!S.status.connected || S.mixer.loading) return;
  S.mixer.loading = true;
  const requestedKind = S.mixer.kind;
  const requestedFrom = S.mixer.from;
  try {
    const result = await api.readPage({
      kind: requestedKind,
      from: requestedFrom,
      count: S.mixer.count,
    });
    if (requestedKind !== S.mixer.kind || requestedFrom !== S.mixer.from) return;
    S.mixer.rows = result.rows || [];
    S.mixer.to = result.to || S.mixer.from + S.mixer.count - 1;
    if (S.view === 'mixer') updateMixerDom();
  } catch (err) {
    if (!silent) toast(errText(err), 'error');
  } finally {
    S.mixer.loading = false;
  }
}

function renderWing() {
  const holder = $('#view-wing');
  if (!holder) return;
  if (!S.data) return;
  if (!S.status.connected) {
    holder.innerHTML = `<div class="page-head"><div><h2>WING</h2><p>Console scenes and the IEM guard.</p></div></div>
      <div class="card empty"><strong>Console offline</strong>Connect to read the WING scene list.<div style="margin-top:14px"><button class="btn primary" data-action="go-setlist">Go to connection</button></div></div>`;
    return;
  }
  const anchor = S.data.iemAnchor;
  const anchorBuses = anchor ? Object.keys(anchor.buses || {}).length : 0;
  const anchorSends = anchor ? Object.keys(anchor.sends || {}).length : 0;
  const activeScene = S.scenes?.active || S.status.activeScene || '';
  const sceneRows = (S.scenes?.scenes || [])
    .map((name, index) => {
      const isActive = name === activeScene || name === S.scenes?.active;
      return `<tr class="${isActive ? 'active-row' : ''}">
        <td class="num">${index + 1}</td>
        <td class="scene-name">${esc(name)}${isActive ? ' <span class="pill on">ACTIVE</span>' : ''}</td>
        <td><div class="actions"><button class="btn tiny needs-idle" data-action="scene-recall" data-index="${index + 1}">Recall</button></div></td>
      </tr>`;
    })
    .join('');
  holder.innerHTML = `<div class="page-head"><div><h2>WING</h2><p>Native console scenes, with an IEM guard that restores your monitor anchor.</p></div>
      <div class="inline"><button class="btn" data-action="refresh-scenes">Refresh scenes</button></div>
    </div>
    <div class="grid two">
      <section class="card">
        <div class="section-title"><div><h3>Current console scene</h3><p class="sub">Read from the WING.</p></div></div>
        <div class="scene-current">${esc(activeScene || 'No scene information')}</div>
        <div class="kv" style="margin-top:14px">
          <div class="k">Show</div><div class="v">${esc(S.scenes?.show || '—')}</div>
          <div class="k">Scene index</div><div class="v">${S.scenes?.actidx == null ? '—' : esc(S.scenes.actidx)}</div>
          <div class="k">Tag</div><div class="v">${S.scenes?.activeid == null ? '—' : esc(S.scenes.activeid)}</div>
          <div class="k">Console</div><div class="v">${esc(modelLabel(S.status.model))} · ${esc(S.status.host)}</div>
        </div>
        <div class="divider"></div>
        <div class="field" style="max-width:180px"><label>Recall by scene index</label><input class="input" type="number" min="0" data-scene-index value="${esc(S.sceneIndex)}" /></div>
        <div class="inline" style="margin-top:8px">
          <button class="btn primary needs-idle" data-action="scene-index-recall">Recall index</button>
          <button class="btn tiny needs-idle" data-action="scene-nav" data-action-name="PREV">PREV</button>
          <button class="btn tiny needs-idle" data-action="scene-nav" data-action-name="NEXT">NEXT</button>
        </div>
        <div class="note" style="margin-top:10px">These are the WING's own scenes. The app's songs are separate. Use one system for a show, not both.</div>
      </section>

      <section class="card">
        <div class="section-title"><div><h3>IEM guard</h3><p class="sub">Protects the IEM anchor when you recall a WING scene.</p></div>
          <span class="badge ${anchor ? 'green' : 'red'}">${anchor ? 'ANCHOR SET' : 'NO ANCHOR'}</span>
        </div>
        <label class="inline" style="cursor:pointer;margin-bottom:10px"><input type="checkbox" id="guard-scenes" ${S.guardScenes ? 'checked' : ''} /> <span>Guard IEM on scene recall</span></label>
        <div class="kv">
          <div class="k">Anchor created</div><div class="v">${anchor ? esc(fmtDate(anchor.createdAt)) : '—'}</div>
          <div class="k">Protected buses</div><div class="v">${anchor ? `${anchorBuses} bus master${anchorBuses === 1 ? '' : 's'}` : '—'}</div>
          <div class="k">Protected strips</div><div class="v">${anchor ? `${anchorSends} channel send group${anchorSends === 1 ? '' : 's'}` : '—'}</div>
          <div class="k">Bus list</div><div class="v">${fmtRanges(S.data.settings.iemBuses || []) || 'none'}</div>
        </div>
        <div class="inline" style="margin-top:12px">
          <button class="btn needs-idle" data-action="anchor-capture">Capture IEM anchor</button>
          <button class="btn needs-idle" data-action="anchor-restore" ${anchor ? '' : 'disabled'}>Restore IEM now</button>
        </div>
        <div class="note warn" style="margin-top:10px">The guard restores IEM bus masters and sends right after the scene loads. A POST-fader send can still follow its channel fader. Use PRE sends for a fully safe show.</div>
      </section>
    </div>

    <section class="card" style="margin-top:14px">
      <div class="section-title"><div><h3>Console scenes</h3><p class="sub">${S.scenesLoading ? 'Loading…' : S.scenes ? `${S.scenes.scenes.length} scene${S.scenes.scenes.length === 1 ? '' : 's'}` : 'Not loaded'}</p></div>
        <button class="btn tiny" data-action="refresh-scenes">Refresh</button>
      </div>
      ${
        S.scenesLoading
          ? '<div class="empty">Loading scene list…</div>'
          : sceneRows
            ? `<div class="table-wrap"><table class="table"><thead><tr><th>#</th><th>Scene</th><th></th></tr></thead><tbody>${sceneRows}</tbody></table></div>`
            : '<div class="empty">No scene list shown. Use the scene index above. The show must be open on the console.</div>'
      }
    </section>`;
}

function renderTools() {
  const holder = $('#view-tools');
  if (!holder) return;
  if (!S.data) return;
  const settings = S.data.settings;
  const iem = settings.iemBuses || [];
  const scan = S.iemScan;
  const bad = (scan?.rows || []).filter(iemRowRisky);
  const incomplete = Boolean(scan && scan.complete === false);
  const macroRows = (S.data.macros || [])
    .map(
      (macro) => `<div class="macro-row">
        <div><div class="label">${esc(macro.label)}</div><div class="addr">${esc(macro.address)} = ${esc(macro.value)}</div></div>
        <div class="inline"><button class="btn tiny needs-idle" data-action="macro-run" data-id="${esc(macro.id)}">Run</button><button class="icon-btn" data-action="macro-delete" data-id="${esc(macro.id)}">×</button></div>
      </div>`,
    )
    .join('');
  holder.innerHTML = `<div class="page-head"><div><h2>Tools</h2><p>Rig settings, IEM safety, WING buttons, macros, raw OSC and backups.</p></div></div>
    <div>${midiCard()}</div>
    <div class="grid two" style="margin-top:14px">
      <section class="card">
        <div class="section-title"><div><h3>Console and defaults</h3><p class="sub">Used for new captures and the connection.</p></div></div>
        <div class="grid two" style="gap:10px">
          <div class="field"><label>Console IP</label><input class="input" id="set-host" value="${esc(settings.host)}" placeholder="192.168.1.62" /></div>
          <div class="field"><label>OSC port</label><input class="input" id="set-port" value="${esc(settings.port)}" inputmode="numeric" /></div>
          <div class="field"><label>Default fade (s)</label><input class="input" id="set-fade" type="number" min="0" max="60" step="0.5" value="${esc(settings.fadeSec)}" /></div>
          <div class="field"><label>Quick fade / dip (s)</label><input class="input" id="set-quick" type="number" min="0" max="30" step="0.1" value="${esc(settings.quickFadeSec ?? 1.5)}" /></div>
          <div class="field"><label>Fade curve</label><select class="select" id="set-curve"><option value="smooth" ${settings.curve === 'smooth' ? 'selected' : ''}>Smooth</option><option value="linear" ${settings.curve === 'linear' ? 'selected' : ''}>Linear</option></select></div>
          <div class="field"><label>Fade update (ms)</label><input class="input" id="set-tick" type="number" min="20" max="200" step="1" value="${esc(settings.tickMs)}" /></div>
          <div class="field"><label>DCA count</label><select class="select" id="set-dca"><option value="16" ${settings.dcaCount === 16 ? 'selected' : ''}>16</option><option value="8" ${settings.dcaCount === 8 ? 'selected' : ''}>8</option></select></div>
          <div class="field"><label>Allow POST IEM</label><select class="select" id="set-allow-post"><option value="0" ${!settings.allowPostFaderIem ? 'selected' : ''}>No — block risky recall</option><option value="1" ${settings.allowPostFaderIem ? 'selected' : ''}>Yes — warn only</option></select></div>
        </div>
        <div class="divider"></div>
        <div class="label">IEM buses (never saved or recalled)</div>
        <div class="iem-grid">${Array.from({ length: 16 }, (_, i) => {
          const bus = i + 1;
          return `<label class="iem-check"><input type="checkbox" data-iem-bus="${bus}" ${iem.includes(bus) ? 'checked' : ''} /> Bus ${bus}</label>`;
        }).join('')}</div>
        <div class="field" style="margin-top:12px"><label>Input/aux strips never recalled (ranges)</label><input class="input" id="set-safe" value="${esc(fmtRanges(settings.safeChannels || []))}" placeholder="1-4, 40" /></div>
        <div class="note" style="margin-top:10px">Changing IEM buses does not add protected data to old captures. Re-capture the songs and the anchor after a change.</div>
        <div style="margin-top:12px"><button class="btn primary" data-action="save-settings">Save settings</button></div>
      </section>

      <section class="card">
        <div class="section-title"><div><h3>IEM send check</h3><p class="sub">Reads the mode of every send to a protected bus.</p></div>
          <button class="btn needs-idle" data-action="scan-iem">Scan now</button>
        </div>
        ${
          !iem.length
            ? '<div class="alert warn">No IEM buses are protected. Set at least one bus above.</div>'
            : !scan
              ? '<div class="note">Scan once after soundcheck. The app will block a song recall when a POST-fader send would follow a channel fader.</div>'
              : incomplete
                ? `<div class="alert warn"><strong>Scan incomplete.</strong> ${scan.errors?.length || 0} strip(s) could not be read. Scan again before a show.</div>`
              : bad.length
                ? `<div class="alert warn"><strong>${bad.length} active send${bad.length === 1 ? '' : 's'} not PRE.</strong> Check these before a show.</div>
                   <div class="table-wrap"><table class="table scan-table"><thead><tr><th>Strip</th><th>Bus</th><th>Level</th><th>Mode</th></tr></thead><tbody>${bad
                     .map(
                       (row) => `<tr><td>${row.kind === 'aux' ? 'Aux' : 'Input'} ${row.index}</td><td>${row.bus}</td><td>${fmtDb(row.lvl)}</td><td class="mode-bad">${esc(row.mode)}</td></tr>`,
                     )
                     .join('')}</tbody></table></div>
                   <div style="margin-top:10px"><button class="btn needs-idle" data-action="fix-iem">Set ${bad.length} POST send${bad.length === 1 ? '' : 's'} to PRE</button></div>`
                : '<div class="alert good"><strong>All active IEM sends are PRE.</strong> Channel fader recalls will not move those monitor mixes.</div>'
        }
        <div class="note warn" style="margin-top:10px">Changing a send from POST to PRE can change the monitor level. Check every IEM mix after the change.</div>
      </section>
    </div>

    <div class="grid two" style="margin-top:14px">
      <section class="card">
        <div class="section-title"><div><h3>Macros</h3><p class="sub">One button, one OSC message.</p></div></div>
        <div class="macro-list">${macroRows || '<div class="note">No macros yet.</div>'}</div>
        <div class="divider"></div>
        <div class="grid two" style="gap:8px">
          <div class="field"><label>Label</label><input class="input" id="macro-label" placeholder="Mute FX 1" /></div>
          <div class="field"><label>OSC address</label><input class="input mono" id="macro-address" placeholder="/fx/1/mute" /></div>
          <div class="field"><label>Type</label><select class="select" id="macro-type"><option value="i">Integer</option><option value="f">Float</option><option value="s">String</option></select></div>
          <div class="field"><label>Value</label><input class="input" id="macro-value" placeholder="1" /></div>
        </div>
        <div style="margin-top:10px"><button class="btn" data-action="macro-add">Add macro</button></div>
      </section>

      <section class="card">
        <div class="section-title"><div><h3>OSC console</h3><p class="sub">Read or write any WING node.</p></div></div>
        <div class="grid two" style="gap:8px">
          <div class="field" style="grid-column:1/-1"><label>Address</label><input class="input mono" id="osc-address" value="/ch/1/fdr" /></div>
          <div class="field"><label>Mode</label><select class="select" id="osc-mode"><option value="get">Query</option><option value="set">Set</option><option value="dump">Dump</option></select></div>
          <div class="field"><label>Type</label><select class="select" id="osc-type"><option value="f">Float</option><option value="i">Integer</option><option value="s">String</option></select></div>
          <div class="field" style="grid-column:1/-1"><label>Value</label><input class="input" id="osc-value" placeholder="-6.0" /></div>
        </div>
        <div class="inline" style="margin-top:10px"><button class="btn primary" data-action="osc-send">Send</button><span class="note">Query and Dump read from the console. Set writes immediately.</span></div>
        <div class="osc-log" id="osc-log" style="margin-top:12px">${oscLogHtml()}</div>
      </section>
    </div>

    <section class="card" style="margin-top:14px">
      <div class="section-title"><div><h3>Data</h3><p class="sub">Songs, settings and the IEM anchor live in one JSON file.</p></div></div>
      <div class="inline">
        <button class="btn" data-action="export-data">Export backup</button>
        <button class="btn" data-action="import-data">Import backup</button>
        <button class="btn" data-action="open-data">Open data folder</button>
      </div>
      <div class="note mono" style="margin-top:10px">${esc(S.dataPath || '')}</div>
      <div class="note" style="margin-top:8px">Every save also writes a .bak copy and one dated backup per day next to this file. The last 8 days are kept.</div>
      <div class="note" style="margin-top:8px">WING Master <span class="mono">v${esc(S.version || '1.0.0')}</span>. Control path: OSC UDP 2223. Audio path: USB/ASIO. The two are independent.</div>
    </section>`;
}

function midiCard() {
  if (!window.WingMidi) {
    return `<section class="card"><div class="alert warn"><strong>MIDI did not load.</strong> Restart the app.</div></section>`;
  }
  const midi = window.WingMidi;
  const settings = S.data.settings;
  const mappings = settings.midiMappings || [];
  const enabled = Boolean(S.midi.access);
  const inputs = S.midi.inputs || [];
  const ports = new Set(inputs.map((input) => String(input.name || '').trim()));
  const missingPorts = [
    ...new Set(
      mappings
        .map((mapping) => mapping.device)
        .filter(Boolean)
        .filter((device) => !ports.has(device)),
    ),
  ];
  const supported = Boolean(navigator.requestMIDIAccess);
  const learning = S.midi.learning;
  const selected = learning || S.midi.pendingAction || 'go';
  const options = midi.ACTIONS.map(
    (action) => `<option value="${esc(action.id)}" ${action.id === selected ? 'selected' : ''}>${esc(action.label)}</option>`,
  ).join('');
  const status = !supported
    ? 'Web MIDI is not available in this build.'
    : !enabled
      ? 'MIDI is off. Enable it, then learn the WING buttons.'
      : inputs.length
        ? `Listening on ${inputs.map((input) => input.name || 'MIDI input').join(', ')}.`
        : 'No MIDI input found. Connect the WING USB-B cable or a MIDI interface, then reopen this tab.';
  const rows = mappings
    .map(
      (mapping) => `<tr>
        <td>${esc(midi.actionLabel(mapping.action))}</td>
        <td class="mono">${esc(midi.describeMapping(mapping))}${enabled && mapping.device && !ports.has(mapping.device) ? ' <span class="badge red">PORT MISSING</span>' : ''}</td>
        <td><button class="btn tiny needs-idle" data-action="midi-test" data-id="${esc(mapping.id)}">Test</button><button class="btn tiny" data-action="midi-remove" data-id="${esc(mapping.id)}">Remove</button></td>
      </tr>`,
    )
    .join('');
  return `<section class="card midi-card">
    <div class="section-title">
      <div><h3>WING buttons (MIDI)</h3><p class="sub">Use the WING Custom Control buttons for GO, PREV and UNDO.</p></div>
      <span class="badge ${enabled ? 'green' : 'red'}">${enabled ? 'MIDI ON' : 'MIDI OFF'}</span>
    </div>
    <div class="midi-status ${enabled ? 'on' : ''}">${esc(status)}</div>
    ${S.midi.error ? `<div class="alert warn" style="margin-top:10px"><strong>MIDI error.</strong> ${esc(S.midi.error)}</div>` : ''}
    ${enabled && missingPorts.length ? `<div class="alert warn" style="margin-top:10px"><strong>MIDI port not connected.</strong> ${esc(missingPorts.join(', '))}. Check the cable, or learn the button again.</div>` : ''}
    <div class="midi-controls">
      ${
        enabled
          ? '<button class="btn" data-action="midi-disable">Turn MIDI off</button>'
          : `<button class="btn primary" data-action="midi-enable" ${supported ? '' : 'disabled'}>Enable MIDI</button>`
      }
      <div class="field"><label>Button action</label><select class="select" id="midi-action">${options}</select></div>
      <button class="btn ${learning ? 'primary' : ''}" data-action="midi-learn">${learning ? 'Listening…' : 'Learn'}</button>
      ${learning ? '<button class="btn" data-action="midi-cancel-learn">Cancel</button>' : ''}
    </div>
    ${learning ? '<div class="alert midi-listen"><strong>Listening.</strong> Press the WING button now. The next MIDI note or CC becomes this action.</div>' : ''}
    <div class="table-wrap" style="margin-top:12px">
      ${
        rows
          ? `<table class="table midi-table"><thead><tr><th>Action</th><th>WING button</th><th></th></tr></thead><tbody>${rows}</tbody></table>`
          : '<div class="note">No buttons learned yet. Choose an action, press Learn, then press a WING CC button.</div>'
      }
    </div>
    <div class="note" style="margin-top:10px"><strong>On the WING:</strong> SETUP → REMOTE → turn on USB MIDI remote. Then SETUP → CC EDIT → pick a CC button → <strong>MIDI NOTE (PUSH)</strong> → MIDI Ch 1 → Note 60. Connect the WING USB-B cable, or WING MIDI OUT to a MIDI interface. Then choose the action here, press Learn, and press that WING button.</div>
    <div class="note warn" style="margin-top:8px">For MIDI CC, use PUSH, not TOGGLE: a toggle button sends only on every other press. The app cannot draw new buttons on the WING screen. It listens to your WING CC buttons, the same idea as wcc and wxfade.</div>
  </section>`;
}

function bindMidiInputs() {
  if (!S.midi.access) {
    S.midi.inputs = [];
    return;
  }
  const before = new Set((S.midi.inputs || []).map((input) => String(input.name || '').trim()));
  S.midi.inputs = [...S.midi.access.inputs.values()];
  for (const input of S.midi.inputs) input.onmidimessage = onMidiMessage;
  const after = new Set(S.midi.inputs.map((input) => String(input.name || '').trim()));
  const mappedPorts = new Set(
    (S.data?.settings?.midiMappings || []).map((mapping) => mapping.device).filter(Boolean),
  );
  const lost = [...before].filter((name) => name && !after.has(name) && mappedPorts.has(name));
  if (lost.length) toast(`MIDI button port lost: ${lost.join(', ')}.`, 'warn', 9000);
}

async function enableMidi(silent = false) {
  if (S.midi.access) return true;
  if (!navigator.requestMIDIAccess) {
    S.midi.error = 'This app build has no Web MIDI support.';
    if (S.view === 'tools') renderTools();
    return false;
  }
  S.midi.error = '';
  try {
    const access = await navigator.requestMIDIAccess({ sysex: false });
    S.midi.access = access;
    access.onstatechange = () => {
      bindMidiInputs();
      if (S.view === 'tools') renderTools();
      scheduleShowCheck(200);
    };
    bindMidiInputs();
    if (!S.data.settings.midiEnabled) await api.updateSettings({ midiEnabled: true });
    if (!silent) {
      toast(
        S.midi.inputs.length
          ? `MIDI on. ${S.midi.inputs.length} input${S.midi.inputs.length === 1 ? '' : 's'} found.`
          : 'MIDI on. No MIDI input found yet.',
        S.midi.inputs.length ? 'success' : 'warn',
        5000,
      );
    }
    if (S.view === 'tools') renderTools();
    scheduleShowCheck(200);
    return true;
  } catch (err) {
    S.midi.error = errText(err);
    if (!silent) toast(`MIDI did not start: ${S.midi.error}`, 'error', 9000);
    if (S.view === 'tools') renderTools();
    return false;
  }
}

async function disableMidi() {
  if (S.midi.access) S.midi.access.onstatechange = null;
  for (const input of S.midi.inputs || []) input.onmidimessage = null;
  S.midi.access = null;
  S.midi.inputs = [];
  S.midi.learning = null;
  try {
    await api.updateSettings({ midiEnabled: false });
  } catch (err) {
    handleError(err);
  }
  if (S.view === 'tools') renderTools();
  scheduleShowCheck(200);
}

function midiDeviceName(event) {
  return String(event?.target?.name || event?.currentTarget?.name || '').trim();
}

function onMidiMessage(event) {
  if (!window.WingMidi || !S.data?.settings) return;
  const message = window.WingMidi.parseMidiMessage(event.data);
  if (!message) return;
  const device = midiDeviceName(event);
  const key = `${message.type}:${message.channel}:${message.number}:${device}`;
  if (S.midi.learning) {
    if (!message.on) return;
    const action = S.midi.learning;
    S.midi.learning = null;
    const midi = window.WingMidi;
    const mappings = S.data.settings.midiMappings || [];
    const mapping = {
      id: midi.newId(),
      action,
      type: message.type,
      channel: message.channel,
      number: message.number,
      device: midiDeviceName(event),
    };
    const next = [
      mapping,
      ...mappings.filter((item) => midi.mappingKey(item) !== midi.mappingKey(mapping)),
    ].slice(0, 32);
    api
      .updateSettings({ midiMappings: next })
      .then(() => {
        toast(`Learned ${midi.describeMapping(mapping)} → ${midi.actionLabel(action)}.`, 'success', 6000);
        if (S.view === 'tools') renderTools();
        scheduleShowCheck(200);
      })
      .catch(handleError);
    return;
  }
  const mapping = window.WingMidi.matchMapping(
    S.data?.settings?.midiMappings || [],
    message,
    device,
  );
  if (!mapping) return;
  const now = Date.now();
  if (now - (S.midi.last.get(key) || 0) < 250) return;
  S.midi.last.set(key, now);
  runMidiAction(mapping.action);
}

async function learnMidi() {
  if (!window.WingMidi) return;
  const action = $('#midi-action')?.value || 'go';
  S.midi.pendingAction = action;
  if (!S.midi.access && !(await enableMidi())) return;
  S.midi.learning = action;
  renderTools();
  toast(`Press the WING button for ${window.WingMidi.actionLabel(action)}.`, 'info', 9000);
}

function runMidiAction(action) {
  if (action === 'stop') {
    api
      .stopFade()
      .then((result) => {
        if (result?.stopped) toast('MIDI: fade stopped.', 'warn', 3000);
      })
      .catch(handleError);
    return;
  }
  if (!S.status.connected) {
    toast('MIDI: the console is offline.', 'warn', 3000);
    return;
  }
  if (S.busy) {
    toast('MIDI: wait for the current action to finish.', 'warn', 2500);
    return;
  }
  if (action === 'go') {
    toast('MIDI: GO', 'info', 1400);
    goNext();
  } else if (action === 'prev') {
    toast('MIDI: PREV', 'info', 1400);
    goPrev();
  } else if (action === 'undo') {
    toast('MIDI: UNDO', 'info', 1400);
    undoRecall();
  } else if (action === 'mains-out') {
    toast('MIDI: fade mains out', 'info', 1400);
    fadeMain('out');
  } else if (action === 'mains-restore') {
    toast('MIDI: restore mains', 'info', 1400);
    fadeMain('restore');
  }
}

function testMidiMapping(id) {
  const mapping = (S.data?.settings?.midiMappings || []).find((item) => item.id === id);
  if (mapping) runMidiAction(mapping.action);
}

async function removeMidiMapping(id) {
  const next = (S.data?.settings?.midiMappings || []).filter((item) => item.id !== id);
  try {
    await api.updateSettings({ midiMappings: next });
    toast('MIDI button removed.', 'info', 2500);
    scheduleShowCheck(200);
  } catch (err) {
    handleError(err);
  }
}

function oscLogHtml() {
  const rows = S.oscLog
    .slice(-80)
    .map((entry) => {
      const time = new Date(entry.time).toLocaleTimeString();
      const dir = entry.direction === 'recv' ? '←' : entry.direction === 'send' ? '→' : '·';
      return `<div class="osc-line"><span class="t">${esc(time)}</span><span class="d ${entry.direction === 'recv' ? 'recv' : ''}">${dir}</span><span class="a">${esc(entry.address)}</span><span class="v">${esc(entry.detail)}</span></div>`;
    })
    .join('');
  return rows || '<div class="note">No OSC traffic yet.</div>';
}

function renderOscLog() {
  const el = $('#osc-log');
  if (el) el.innerHTML = oscLogHtml();
}

async function loadScenes(force = false) {
  if (!S.status.connected || S.scenesLoading) return;
  if (!force && S.scenes && Date.now() - S.scenesAt < 15000) return;
  S.scenesLoading = true;
  if (S.view === 'wing') renderWing();
  try {
    S.scenes = await api.getScenes();
    S.scenesAt = Date.now();
  } catch (err) {
    toast(errText(err), 'error');
    S.scenes = null;
  } finally {
    S.scenesLoading = false;
    if (S.view === 'wing') renderWing();
  }
}

async function captureSong(id) {
  const song = songById(id);
  if (!song) return;
  if (!S.status.connected) {
    toast('Connect to the WING first.', 'warn');
    return;
  }
  await withBusy(`Capturing ${song.name}`, async () => {
    const result = await api.capture(id);
    S.lastWarnings = [];
    S.selectedId = id;
    S.previewKey = '';
    toast(`Captured ${result.stats.strips} strips from the console.`, 'success');
    render();
    scheduleShowCheck(200);
  });
}

async function recallSong(id) {
  const song = songById(id);
  if (!song) return;
  if (!S.status.connected) {
    toast('Connect to the WING first.', 'warn');
    return;
  }
  if (!song.snapshot) {
    toast('Capture this song before you recall it.', 'warn');
    return;
  }
  S.iemBlock = '';
  S.lastWarnings = [];
  await withBusy(`Recalling ${song.name}`, async () => {
    const result = await api.recall(id);
    S.undoCount = Number(result.undoCount) || 0;
    S.undo = S.undoCount > 0;
    S.selectedId = id;
    S.lastWarnings = result.warnings || [];
    toast(`Recalled “${song.name}” in ${fmtSec((result.durationMs || 0) / 1000)}.`, 'success', 6000);
    showWarnings(result.warnings);
    render();
  });
}

async function goNext() {
  const target = nextSong();
  if (!target) {
    toast('No next song. Add one or recall a song from the setlist.', 'warn');
    return;
  }
  if (!S.status.connected) {
    toast('Connect to the WING first.', 'warn');
    return;
  }
  S.selectedId = target.id;
  await recallSong(target.id);
}

async function goPrev() {
  const target = prevSong();
  if (!target) {
    toast('No previous song.', 'warn');
    return;
  }
  if (!S.status.connected) {
    toast('Connect to the WING first.', 'warn');
    return;
  }
  S.selectedId = target.id;
  await recallSong(target.id);
}

async function undoRecall() {
  if (!S.undo) {
    toast('Nothing to undo.', 'warn');
    return;
  }
  await withBusy('Undo last recall', async () => {
    const result = await api.undo();
    S.undoCount = Number(result.undoCount) || 0;
    S.undo = S.undoCount > 0;
    toast(
      `Undo finished in ${fmtSec((result.durationMs || 0) / 1000)}.${S.undoCount ? ` ${S.undoCount} more undo step${S.undoCount === 1 ? '' : 's'}.` : ''}`,
      'success',
    );
    if (result.filtered) {
      toast(`${result.filtered} value${result.filtered === 1 ? ' was' : 's were'} skipped because of the current IEM protection.`, 'warn', 8000);
    }
    if (result.risk?.length) {
      toast(`Undo used ${result.risk.length} POST-fader IEM send${result.risk.length === 1 ? '' : 's'}. Check the IEM mixes.`, 'warn', 9000);
    }
    render();
  });
}

async function scanIem() {
  if (!S.status.connected) {
    toast('Connect to the WING first.', 'warn');
    return;
  }
  await withBusy('Scanning IEM sends', async () => {
    S.iemScan = await api.scanIem();
    S.iemScan.at = Date.now();
    const bad = (S.iemScan.rows || []).filter(iemRowRisky);
    if (S.iemScan.complete === false) {
      toast(`Scan incomplete: ${S.iemScan.errors?.length || 0} strip(s) could not be read. Scan again.`, 'error', 9000);
    } else {
      toast(bad.length ? `${bad.length} active IEM sends are not PRE.` : 'All active IEM sends are PRE.', bad.length ? 'warn' : 'success', 7000);
    }
    render();
  });
}

async function fixIemSends() {
  if (S.iemScan?.complete === false) {
    toast('The IEM scan is incomplete. Scan again before changing sends.', 'warn', 7000);
    return;
  }
  const rows = (S.iemScan?.rows || []).filter(iemRowRisky);
  if (!rows.length) {
    toast('No POST-fader IEM sends to change.', 'warn');
    return;
  }
  if (!confirm(`Set ${rows.length} active send(s) to PRE?\n\nThis can change the IEM mix. Check every monitor mix after the change.`)) return;
  await withBusy('Setting IEM sends to PRE', async () => {
    const result = await api.setIemPre(rows);
    toast(`Changed ${result.changed} send(s) to PRE. Check the IEM mixes.`, 'success', 7000);
    S.iemScan = await api.scanIem();
    S.iemScan.at = Date.now();
    render();
    scheduleShowCheck(200);
  });
}

async function captureAnchor() {
  if (!S.status.connected) {
    toast('Connect to the WING first.', 'warn');
    return;
  }
  if (!(S.data.settings.iemBuses || []).length) {
    toast('Set at least one IEM bus in Tools first.', 'warn');
    return;
  }
  await withBusy('Capturing IEM anchor', async () => {
    await api.captureAnchor();
    toast('IEM anchor saved. It will be restored after guarded WING scene recalls.', 'success', 6000);
    render();
  });
}

async function restoreAnchor() {
  if (!S.data.iemAnchor) {
    toast('Capture the IEM anchor first.', 'warn');
    return;
  }
  if (!confirm('Restore the IEM anchor now? This writes the protected bus masters and sends.')) return;
  await withBusy('Restoring IEM anchor', async () => {
    const result = await api.restoreAnchor();
    toast(`IEM anchor restored (${result.values} values).`, 'success');
    render();
  });
}

async function recallScene(payload) {
  if (!S.status.connected) {
    toast('Connect to the WING first.', 'warn');
    return;
  }
  if (S.guardScenes && !S.data.iemAnchor) {
    toast('Capture the IEM anchor first, or turn off the guard in the WING tab.', 'warn', 7000);
    return;
  }
  await withBusy('Recalling WING scene', async () => {
    const result = await api.recallScene({ ...payload, guard: S.guardScenes });
    toast(
      result.restored ? `Scene recalled. IEM anchor restored (${result.restored.values} values).` : 'Scene recalled.',
      'success',
      6000,
    );
    await loadScenes(true);
    render();
  });
}

async function saveSettings() {
  const patch = {
    host: $('#set-host')?.value?.trim() || '',
    port: Number($('#set-port')?.value) || 2223,
    fadeSec: Math.max(0, Number($('#set-fade')?.value) || 0),
    quickFadeSec: Math.max(0, Number($('#set-quick')?.value) || 0),
    curve: $('#set-curve')?.value || 'smooth',
    tickMs: Math.max(20, Math.min(200, Number($('#set-tick')?.value) || 66)),
    dcaCount: Number($('#set-dca')?.value) === 8 ? 8 : 16,
    allowPostFaderIem: $('#set-allow-post')?.value === '1',
    iemBuses: $$('[data-iem-bus]')
      .filter((input) => input.checked)
      .map((input) => Number(input.dataset.iemBus)),
    safeChannels: parseRanges($('#set-safe')?.value || '', 40),
  };
  const beforeBuses = (S.data.settings.iemBuses || []).join(',');
  try {
    await api.updateSettings(patch);
    if (beforeBuses !== (patch.iemBuses || []).join(',')) {
      // An old scan does not prove the new bus list. Force a fresh scan.
      S.iemScan = null;
      S.showCheck = null;
    }
    S.hostDraft = patch.host;
    S.portDraft = patch.port;
    toast('Settings saved.', 'success');
    render();
    scheduleShowCheck(200);
  } catch (err) {
    handleError(err);
  }
}

async function sendOsc() {
  const address = $('#osc-address')?.value?.trim();
  const mode = $('#osc-mode')?.value || 'get';
  const type = $('#osc-type')?.value || 'f';
  const rawValue = $('#osc-value')?.value ?? '';
  if (!address?.startsWith('/')) {
    toast('OSC address must start with /.', 'warn');
    return;
  }
  let value = rawValue;
  if (mode === 'set') {
    value = type === 's' ? rawValue : Number(rawValue);
    if (type !== 's' && !Number.isFinite(value)) {
      toast('Enter a number for this OSC value.', 'warn');
      return;
    }
  }
  try {
    if (mode === 'set') {
      await api.raw({ address, mode, type, value });
      toast('OSC set sent.', 'success', 2200);
    } else {
      S.oscLog.push({
        time: Date.now(),
        direction: 'send',
        address,
        detail: mode === 'dump' ? '*' : '',
      });
      const result = await api.raw({ address, mode });
      if (mode === 'dump') {
        toast('Dump received. Open the log to inspect it.', 'success', 3000);
      } else {
        toast('Query complete.', 'success', 2500);
      }
      if (result?.text) {
        S.oscLog.push({ time: Date.now(), direction: 'recv', address, detail: String(result.text).slice(0, 500) });
      }
      renderOscLog();
    }
  } catch (err) {
    handleError(err);
  }
}

async function addMacro() {
  const label = $('#macro-label')?.value?.trim();
  const address = $('#macro-address')?.value?.trim();
  const type = $('#macro-type')?.value || 'i';
  const rawValue = $('#macro-value')?.value ?? '';
  if (!label || !address?.startsWith('/')) {
    toast('Enter a label and an OSC address that starts with /.', 'warn');
    return;
  }
  let value = rawValue;
  if (type !== 's') {
    value = Number(rawValue);
    if (!Number.isFinite(value)) {
      toast('Macro value must be a number.', 'warn');
      return;
    }
  }
  const id = globalThis.crypto?.randomUUID?.() || `m-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const macros = [...(S.data.macros || []), { id, label, address, type, value }];
  try {
    await api.setMacros(macros);
    toast('Macro added.', 'success');
    render();
  } catch (err) {
    handleError(err);
  }
}

async function runMacro(id) {
  const macro = (S.data.macros || []).find((item) => item.id === id);
  if (!macro) return;
  try {
    await api.raw({ address: macro.address, mode: 'set', type: macro.type, value: macro.value });
    toast(`Sent ${macro.label}.`, 'success', 2500);
  } catch (err) {
    handleError(err);
  }
}

async function deleteMacro(id) {
  try {
    await api.setMacros((S.data.macros || []).filter((item) => item.id !== id));
    render();
  } catch (err) {
    handleError(err);
  }
}

async function addSong() {
  const name = prompt('Song name', `Song ${songs().length + 1}`);
  if (name === null) return;
  try {
    const song = await api.addSong(name.trim() || `Song ${songs().length + 1}`);
    if (song) {
      S.selectedId = song.id;
      S.setlistQuery = '';
      showView('song');
    }
  } catch (err) {
    handleError(err);
  }
}

async function moveSong(id, direction) {
  const list = songs().map((song) => song.id);
  const index = list.indexOf(id);
  const target = index + direction;
  if (index < 0 || target < 0 || target >= list.length) return;
  [list[index], list[target]] = [list[target], list[index]];
  try {
    await api.reorderSongs(list);
    render();
  } catch (err) {
    handleError(err);
  }
}

async function deleteSong(id) {
  const song = songById(id);
  if (!song) return;
  if (!confirm(`Delete “${song.name}” and its saved scene? This cannot be undone.`)) return;
  try {
    await api.deleteSong(id);
    if (S.selectedId === id) S.selectedId = S.data?.activeSongId || songs()[0]?.id || null;
    render();
  } catch (err) {
    handleError(err);
  }
}

async function handleSongChange(target) {
  const song = selectedSong();
  if (!song) return;
  if (target.dataset.songField) {
    const field = target.dataset.songField;
    const patch = {};
    if (field === 'bpm') {
      const value = target.value.trim();
      patch.bpm = value ? Number(value) : null;
      if (patch.bpm !== null && !Number.isFinite(patch.bpm)) {
        toast('BPM must be a number.', 'warn');
        return;
      }
    } else if (field === 'name') {
      if (!target.value.trim()) {
        toast('Song name cannot be empty.', 'warn');
        target.value = song.name;
        return;
      }
      patch.name = target.value.trim();
    } else {
      patch[field] = target.value;
    }
    try {
      await api.updateSong(song.id, patch);
    } catch (err) {
      handleError(err);
    }
    return;
  }
  if (target.dataset.scopeKind) {
    const kind = target.dataset.scopeKind;
    const key = target.dataset.scopeKey;
    const scope = JSON.parse(JSON.stringify(song.scope));
    scope[kind][key] = target.checked;
    try {
      await api.updateSong(song.id, { scope });
    } catch (err) {
      handleError(err);
    }
    return;
  }
  if (target.dataset.partKind) {
    const kind = target.dataset.partKind;
    const key = target.dataset.partKey;
    const scope = JSON.parse(JSON.stringify(song.scope));
    scope[kind][key] = target.checked;
    try {
      await api.updateSong(song.id, { scope });
    } catch (err) {
      handleError(err);
    }
    return;
  }
  if (target.dataset.fadeKind) {
    const kind = target.dataset.fadeKind;
    const fade = { ...song.fade, per: { ...(song.fade.per || {}) } };
    const raw = target.value.trim();
    if (!raw) delete fade.per[kind];
    else fade.per[kind] = Math.max(0, Number(raw));
    try {
      await api.updateSong(song.id, { fade });
    } catch (err) {
      handleError(err);
    }
    return;
  }
  if (target.hasAttribute('data-song-fade')) {
    const raw = target.value.trim();
    const sec = raw === '' ? 0 : Math.max(0, Number(raw));
    if (!Number.isFinite(sec)) {
      toast('Fade time must be a number.', 'warn');
      return;
    }
    const fade = { ...song.fade, sec };
    try {
      await api.updateSong(song.id, { fade });
    } catch (err) {
      handleError(err);
    }
  }
}

function openKeys() {
  const overlay = $('#keys-overlay');
  if (!overlay) return;
  S.keysReturnFocus = document.activeElement;
  overlay.hidden = false;
  const app = $('.app');
  if (app) app.inert = true;
  $('#keys-close')?.focus();
}

function closeKeys() {
  const overlay = $('#keys-overlay');
  if (!overlay || overlay.hidden) return;
  overlay.hidden = true;
  const app = $('.app');
  if (app) app.inert = false;
  if (S.keysReturnFocus?.focus) S.keysReturnFocus.focus();
  S.keysReturnFocus = null;
}

function onKeyDown(event) {
  const overlay = $('#keys-overlay');
  if (overlay && !overlay.hidden) {
    if (event.key === 'Escape') {
      event.preventDefault();
      closeKeys();
    } else if (event.key === 'Tab') {
      event.preventDefault();
      $('#keys-close')?.focus();
    }
    return;
  }
  // Escape must work in every field. A live fade can start while the find
  // bar or a song title has focus, and the operator still needs to stop it.
  if (event.key === 'Escape') {
    event.preventDefault();
    if (document.activeElement?.id === 'setlist-search') {
      S.setlistQuery = '';
      document.activeElement.value = '';
      applySetlistFilter();
      document.activeElement.blur();
    }
    api
      .stopFade()
      .then((result) => {
        if (result?.stopped) toast('Fade stopped where it is.', 'warn', 5000);
      })
      .catch(() => {});
    return;
  }
  const tag = document.activeElement?.tagName?.toLowerCase();
  if (tag === 'input' || tag === 'textarea' || tag === 'select' || document.activeElement?.isContentEditable) return;
  if (event.metaKey || event.ctrlKey || event.altKey) return;
  if (event.key === '?') {
    event.preventDefault();
    openKeys();
  } else if (event.code === 'Space') {
    event.preventDefault();
    goNext();
  } else if (event.key === 'p' || event.key === 'P') {
    goPrev();
  } else if (event.key === 'u' || event.key === 'U') {
    undoRecall();
  }
}

function onInput(event) {
  const target = event.target;
  if (target.id === 'setlist-search') {
    S.setlistQuery = target.value;
    applySetlistFilter();
  } else if (target.dataset.draft === 'host') S.hostDraft = target.value;
  else if (target.dataset.draft === 'port') S.portDraft = target.value;
  else if (target.matches('.fader')) mixerFaderInput(target);
  else if (target.hasAttribute('data-scene-index')) S.sceneIndex = Number(target.value) || 0;
}

function mixerFaderInput(fader) {
  const card = fader.closest('.strip');
  if (!card) return;
  const index = Number(card.dataset.index);
  const value = Number(fader.value);
  const db = $('.db', card);
  if (db) db.textContent = fmtDb(value <= -59.9 ? -144 : value);
  queueFader(S.mixer.kind, index, value);
}

function queueFader(kind, index, value) {
  const key = `${kind}:${index}`;
  const now = Date.now();
  let state = S.mixer.throttle.get(key);
  if (!state) {
    state = { last: 0, timer: null, pending: null };
    S.mixer.throttle.set(key, state);
  }
  state.pending = value;
  const send = () => {
    const next = state.pending;
    state.pending = null;
    state.last = Date.now();
    if (next === null) return;
    api.setStrip({ kind, index, key: 'fdr', value: next, type: 'f' }).catch(() => {});
  };
  if (now - state.last > 80) send();
  else if (!state.timer) {
    state.timer = setTimeout(() => {
      state.timer = null;
      send();
    }, 80 - (now - state.last));
  }
}

async function toggleMute(index) {
  const row = S.mixer.rows.find((item) => item.index === index);
  if (!row) return;
  const next = Number(row.mute) === 1 ? 0 : 1;
  row.mute = next;
  updateMixerDom();
  try {
    await api.setStrip({ kind: S.mixer.kind, index, key: 'mute', value: next, type: 'i', ack: true });
  } catch (err) {
    handleError(err);
  }
}

async function fadeMixerStrip(index) {
  await withBusy('Fade to mute', async () => {
    await api.fadeStrip({ kind: S.mixer.kind, index });
    toast('Fade complete.', 'success', 2200);
    await loadMixerPage(true);
  }, { progress: false });
}

async function fadeMain(mode) {
  await withBusy(mode === 'restore' ? 'Restoring mains' : 'Fading mains out', async () => {
    await api.fadeMain(mode);
    S.mainRestore = mode !== 'restore';
    toast(mode === 'restore' ? 'Main outputs restored.' : 'Main outputs faded out.', 'success');
    renderMixer();
  }, { progress: false });
}

async function onClick(event) {
  const target = event.target.closest('[data-action]');
  if (!target) {
    const row = event.target.closest('[data-select-id]');
    if (row) {
      S.selectedId = row.dataset.selectId;
      renderSetlist();
    }
    return;
  }
  const action = target.dataset.action;
  if (target.disabled) return;
  if (S.busy && target.classList.contains('needs-idle')) return;

  switch (action) {
    case 'go-setlist':
      showView('setlist');
      break;
    case 'add-song':
      await addSong();
      break;
    case 'open-song':
      S.selectedId = target.dataset.id;
      showView('song');
      break;
    case 'recall-song':
      S.selectedId = target.dataset.id;
      await recallSong(target.dataset.id);
      break;
    case 'delete-song':
      await deleteSong(target.dataset.id);
      break;
    case 'duplicate-song': {
      try {
        const copy = await api.duplicateSong(target.dataset.id || selectedSong()?.id);
        if (copy) {
          S.selectedId = copy.id;
          toast(`Duplicated as “${copy.name}”.`, 'success', 3500);
          showView('song');
        }
      } catch (err) {
        handleError(err);
      }
      break;
    }
    case 'restore-snapshot': {
      const id = target.dataset.id || selectedSong()?.id;
      if (!id) break;
      if (!confirm('Put this older capture back? The current saved scene is kept in the history.')) return;
      try {
        await api.restoreSnapshot(id, Number(target.dataset.at));
        S.previewKey = '';
        toast('Older capture restored. Recall the song to write it to the console.', 'success', 6000);
        render();
      } catch (err) {
        handleError(err);
      }
      break;
    }
    case 'run-check':
      await runFullCheck();
      break;
    case 'check-jump':
      if (target.dataset.target === 'set-pre') {
        showView('tools');
        toast('Scan, then set the POST sends to PRE.', 'info', 5000);
      } else if (target.dataset.target === 'midi') {
        showView('tools');
        toast('Enable MIDI, then learn or reconnect the WING buttons.', 'info', 5000);
      } else if (target.dataset.target === 'open-song' && target.dataset.id) {
        S.selectedId = target.dataset.id;
        showView('song');
      }
      break;
    case 'show-keys':
      openKeys();
      break;
    case 'hide-keys':
      closeKeys();
      break;
    case 'move-song':
      await moveSong(target.dataset.id, Number(target.dataset.dir));
      break;
    case 'capture-song':
      await captureSong(target.dataset.id);
      break;
    case 'connect':
      await connect(S.hostDraft, S.portDraft);
      break;
    case 'disconnect':
      try {
        await api.disconnect();
        S.status = { ...S.status, connected: false, error: null };
        toast('Disconnected.', 'info', 2500);
        render();
      } catch (err) {
        handleError(err);
      }
      break;
    case 'discover':
      await discover();
      break;
    case 'use-console':
      S.hostDraft = target.dataset.host;
      await connect(S.hostDraft, S.portDraft);
      break;
    case 'scan-iem':
      await scanIem();
      break;
    case 'fix-iem':
      await fixIemSends();
      break;
    case 'anchor-capture':
      await captureAnchor();
      break;
    case 'anchor-restore':
      await restoreAnchor();
      break;
    case 'refresh-scenes':
      await loadScenes(true);
      break;
    case 'scene-recall':
      await recallScene({ index: Number(target.dataset.index) });
      break;
    case 'scene-index-recall':
      await recallScene({ index: Number(S.sceneIndex) });
      break;
    case 'scene-nav':
      await recallScene({ action: target.dataset.actionName });
      break;
    case 'save-settings':
      await saveSettings();
      break;
    case 'export-data':
      try {
        const result = await api.exportData();
        if (!result?.canceled) toast(`Exported to ${result.filePath}`, 'success', 5000);
      } catch (err) {
        handleError(err);
      }
      break;
    case 'import-data':
      if (!confirm('Replace all songs, settings and the IEM anchor with a backup file?')) return;
      try {
        const result = await api.importData();
        if (result?.canceled) return;
        if (result?.data) S.data = result.data;
        S.iemScan = null;
        S.draftsInit = false;
        S.setlistQuery = '';
        absorbState(await api.getState());
        toast('Backup imported.', 'success');
        render();
      } catch (err) {
        handleError(err);
      }
      break;
    case 'open-data':
      try {
        await api.openDataFolder();
      } catch (err) {
        handleError(err);
      }
      break;
    case 'mixer-kind':
      S.mixer.kind = target.dataset.kind;
      S.mixer.from = 1;
      S.mixer.rows = [];
      S.mixer.throttle.clear();
      renderMixer();
      await loadMixerPage();
      break;
    case 'mixer-page': {
      const dir = Number(target.dataset.dir);
      const maxCount =
        S.mixer.kind === 'ch'
          ? 40
          : S.mixer.kind === 'aux'
            ? 8
            : S.mixer.kind === 'bus'
              ? 16
              : S.mixer.kind === 'main'
                ? 4
                : S.mixer.kind === 'mtx'
                  ? 8
                  : S.data.settings.dcaCount || 16;
      const from = Math.max(1, Math.min(maxCount, S.mixer.from + dir * S.mixer.count));
      if (from === S.mixer.from) return;
      S.mixer.from = from;
      S.mixer.rows = [];
      S.mixer.throttle.clear();
      renderMixer();
      await loadMixerPage();
      break;
    }
    case 'mixer-refresh':
      await loadMixerPage();
      break;
    case 'mixer-mute':
      await toggleMute(Number(target.dataset.index));
      break;
    case 'mixer-dip':
      await fadeMixerStrip(Number(target.dataset.index));
      break;
    case 'fade-main-out':
      await fadeMain('out');
      break;
    case 'fade-main-restore':
      await fadeMain('restore');
      break;
    case 'macro-add':
      await addMacro();
      break;
    case 'macro-run':
      await runMacro(target.dataset.id);
      break;
    case 'macro-delete':
      await deleteMacro(target.dataset.id);
      break;
    case 'osc-send':
      await sendOsc();
      break;
    case 'midi-enable':
      await enableMidi();
      break;
    case 'midi-disable':
      await disableMidi();
      break;
    case 'midi-learn':
      await learnMidi();
      break;
    case 'midi-cancel-learn':
      S.midi.learning = null;
      renderTools();
      break;
    case 'midi-test':
      testMidiMapping(target.dataset.id);
      break;
    case 'midi-remove':
      await removeMidiMapping(target.dataset.id);
      break;
    default:
      break;
  }
}

async function onChange(event) {
  const target = event.target;
  if (target.id === 'midi-action') {
    S.midi.pendingAction = target.value || 'go';
    return;
  }
  if (target.id === 'guard-scenes') {
    S.guardScenes = target.checked;
    localStorage.setItem('wm.guardScenes', S.guardScenes ? '1' : '0');
    return;
  }
  if (target.matches('.fader')) {
    const card = target.closest('.strip');
    if (!card) return;
    const index = Number(card.dataset.index);
    queueFader(S.mixer.kind, index, Number(target.value));
    S.mixer.drag.delete(String(index));
    return;
  }
  if (target.hasAttribute('data-scene-index')) {
    S.sceneIndex = Number(target.value) || 0;
    return;
  }
  await handleSongChange(target);
}

// Keep the promise chain for song changes calm when several fields change quickly.
window.addEventListener('error', (event) => {
  if (event.message) console.error('UI error:', event.message);
});

boot();
