'use strict';

const { formatRanges } = require('./model');
const { previewRecall } = require('./plan');

/**
 * A pre-show readiness check. It uses only saved data, the last IEM scan and
 * the live connection status, so it can run offline and never writes anything.
 */
function add(checks, level, id, title, detail, action, songId) {
  checks.push({ id, level, title, detail, action: action || null, songId: songId || null });
}

function buildShowCheck(options = {}) {
  const data = options.data || {};
  const status = options.status || {};
  const scan = options.scan || null;
  const now = Number(options.now) || Date.now();
  const settings = data.settings || {};
  const songs = Array.isArray(data.songs) ? data.songs : [];
  const buses = (settings.iemBuses || []).map(Number).filter((n) => Number.isInteger(n) && n > 0);
  const guardScenes = Boolean(options.guardScenes);
  const midi = options.midi || {};
  const checks = [];

  if (status.connected) {
    const latency = Number(status.latencyMs);
    add(
      checks,
      'ok',
      'connection',
      'Console online',
      `${status.name || 'WING'} at ${status.host || '—'}${Number.isFinite(latency) ? ` · ${latency} ms` : ''}`,
    );
  } else if (status.reconnecting) {
    add(
      checks,
      'warn',
      'connection',
      'Reconnecting to the console',
      status.error || 'The app will reconnect by itself. Do not recall until it is back.',
    );
  } else {
    add(checks, 'fail', 'connection', 'No console connection', 'Connect before you capture or recall a song.');
  }

  if (status.readOnly) {
    add(
      checks,
      'fail',
      'readonly',
      'OSC Remote Lock is ON',
      'The WING ignores every write. Turn the lock off in SETUP → REMOTE, then reconnect.',
    );
  }

  if (!buses.length) {
    add(
      checks,
      'fail',
      'iem',
      'No IEM buses protected',
      'Set the monitor buses in Tools before you capture a song.',
    );
  } else {
    add(checks, 'ok', 'iem', 'IEM buses protected', `Bus ${formatRanges(buses)} is never saved or recalled.`);
  }

  if (buses.length) {
    const scanBuses = scan
      ? (scan.buses && scan.buses.length ? scan.buses : (scan.rows || []).map((row) => row.bus))
          .map(Number)
          .filter((n) => Number.isInteger(n) && n > 0)
      : [];
    const missingScanBuses = buses.filter((bus) => !scanBuses.includes(bus));
    if (!scan) {
      add(
        checks,
        'fail',
        'scan',
        'IEM sends are not scanned',
        'POST-fader sends are unverified. Scan after soundcheck, then run the check again.',
      );
    } else if (scan.complete === false) {
      add(
        checks,
        'fail',
        'scan',
        'IEM scan is incomplete',
        `${scan.errors?.length || 0} strip(s) gave no reply. Fix the network and scan again.`,
      );
    } else if (missingScanBuses.length) {
      add(
        checks,
        'fail',
        'scan',
        `IEM scan does not cover Bus ${formatRanges(missingScanBuses)}`,
        'The bus list changed after the scan. Scan again before you recall.',
        'set-pre',
      );
    } else {
      const risky = (scan.rows || []).filter((row) => {
        const mode = String(row.mode || '').toUpperCase();
        const on = row.on;
        return mode !== 'PRE' && (on === null || on === undefined || Number(on) === 1);
      });
      if (risky.length) {
        add(
          checks,
          'fail',
          'scan',
          `${risky.length} IEM send${risky.length === 1 ? '' : 's'} not PRE`,
          'A channel fader change can move that monitor mix. Open Tools and set those sends to PRE.',
          'set-pre',
        );
      } else if (scan.at && now - Number(scan.at) > 30 * 60 * 1000) {
        add(checks, 'warn', 'scan', 'IEM scan is over 30 minutes old', 'Scan again to confirm the current send modes.');
      } else {
        add(checks, 'ok', 'scan', 'All active IEM sends are PRE', 'Channel fader recalls cannot move those monitor mixes.');
      }
    }
  }

  if (buses.length) {
    const anchorBuses = data.iemAnchor
      ? Object.keys(data.iemAnchor.buses || {})
          .map(Number)
          .filter((n) => Number.isInteger(n) && n > 0)
      : [];
    const missingAnchorBuses = buses.filter((bus) => !anchorBuses.includes(bus));
    if (!data.iemAnchor) {
      add(
        checks,
        guardScenes ? 'fail' : 'warn',
        'anchor',
        'No IEM anchor saved',
        'Guarded recall of a WING scene needs an anchor. Capture it in the WING tab.',
      );
    } else if (missingAnchorBuses.length) {
      add(
        checks,
        guardScenes ? 'fail' : 'warn',
        'anchor',
        `IEM anchor does not cover Bus ${formatRanges(missingAnchorBuses)}`,
        'Capture the anchor again after you change the IEM bus list.',
      );
    } else {
      add(checks, 'ok', 'anchor', 'IEM anchor covers every IEM bus', 'Guarded WING scene recall can put the monitor feeds back.');
    }
  }

  if (!songs.length) {
    add(checks, 'fail', 'songs', 'The setlist is empty', 'Add each song and capture its mix.');
  } else {
    const missing = songs.filter((song) => !song.snapshot);
    if (missing.length) {
      const names = missing.slice(0, 3).map((song) => song.name).join(', ');
      add(
        checks,
        'fail',
        'songs',
        `${missing.length} song${missing.length === 1 ? '' : 's'} not captured`,
        `${names}${missing.length > 3 ? '…' : ''}. Capture them before the show.`,
        'open-song',
        missing[0].id,
      );
    } else {
      add(checks, 'ok', 'songs', `${songs.length} songs ready`, 'Every song has a saved scene.');
    }
  }

  const ready = [];
  const empty = [];
  let values = 0;
  for (const song of songs) {
    if (!song.snapshot) continue;
    const preview = previewRecall({
      snapshot: song.snapshot,
      scope: song.scope,
      iemBuses: buses,
      safeChannels: settings.safeChannels || [],
      fade: song.fade || { sec: 0, per: {} },
    });
    values += preview.values;
    if (preview.strips > 0) ready.push(song);
    else empty.push(song);
  }
  if (empty.length) {
    add(
      checks,
      'fail',
      'scope',
      `${empty.length} song${empty.length === 1 ? '' : 's'} recall nothing`,
      `${empty.slice(0, 3).map((song) => song.name).join(', ')}${empty.length > 3 ? '…' : ''}. Check the Recall column in Song.`,
      'open-song',
      empty[0].id,
    );
  } else if (songs.length) {
    add(
      checks,
      'ok',
      'scope',
      `${values} values will be recalled`,
      `${ready.length} song${ready.length === 1 ? '' : 's'} with an active recall scope.`,
    );
  }

  const seen = new Map();
  const duplicates = new Set();
  for (const song of songs) {
    const key = String(song.name || '').trim().toLowerCase();
    if (!key) continue;
    if (seen.has(key)) duplicates.add(song.name);
    seen.set(key, true);
  }
  if (duplicates.size) {
    add(
      checks,
      'warn',
      'names',
      'Duplicate song names',
      `${[...duplicates].slice(0, 3).join(', ')}. Rename them to avoid a wrong recall.`,
    );
  }

  const dcaRecall = songs.filter((song) => song.scope?.dca?.recall);
  if (dcaRecall.length) {
    add(
      checks,
      'warn',
      'dca',
      'DCA recall is on',
      `${dcaRecall.slice(0, 3).map((song) => song.name).join(', ')}. A DCA can control a protected bus fader. Check the DCA tags.`,
    );
  }

  const mappings = settings.midiMappings || [];
  if (mappings.length) {
    const ports = (midi.inputs || []).map((name) => String(name).trim()).filter(Boolean);
    const missingPorts = [
      ...new Set(
        mappings
          .map((mapping) => mapping.device)
          .filter(Boolean)
          .filter((device) => !ports.includes(device)),
      ),
    ];
    if (!midi.enabled) {
      add(
        checks,
        'warn',
        'midi',
        'MIDI buttons are mapped but MIDI is off',
        'Open Tools → WING buttons and press Enable MIDI before the show.',
        'midi',
      );
    } else if (!ports.length) {
      add(
        checks,
        'warn',
        'midi',
        'MIDI buttons are mapped but no MIDI input is connected',
        'Check the WING USB-B cable or the MIDI interface.',
        'midi',
      );
    } else if (missingPorts.length) {
      add(
        checks,
        'warn',
        'midi',
        `MIDI port not connected: ${missingPorts.join(', ')}`,
        'A learned button will not fire until its port is back. Check the cable or learn the button again.',
        'midi',
      );
    } else {
      add(
        checks,
        'ok',
        'midi',
        `${mappings.length} MIDI button${mappings.length === 1 ? '' : 's'} ready`,
        'The learned WING ports are connected.',
      );
    }
  }

  if (status.connected && Number(status.latencyMs) > 120) {
    add(
      checks,
      'warn',
      'network',
      `Network reply is slow (${Number(status.latencyMs)} ms)`,
      'Fades can stutter on WiFi. Use a cable or 5 GHz for the show.',
    );
  }
  if (Number(settings.tickMs) > 120) {
    add(
      checks,
      'warn',
      'network',
      'Fade update rate is slow',
      `${settings.tickMs} ms between writes. 40–80 ms gives smoother fades.`,
    );
  }

  const fails = checks.filter((item) => item.level === 'fail').length;
  const warns = checks.filter((item) => item.level === 'warn').length;
  const score = Math.max(0, Math.min(100, 100 - fails * 22 - warns * 7));
  return {
    ok: fails === 0,
    score,
    fails,
    warns,
    checks,
    stats: {
      songs: songs.length,
      ready: ready.length,
      values,
      buses: buses.length,
    },
  };
}

module.exports = { buildShowCheck };
