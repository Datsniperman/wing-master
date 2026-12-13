'use strict';

const { contextBridge, ipcRenderer } = require('electron');

const invoke = (channel, payload) => ipcRenderer.invoke(channel, payload);
const allowedEvents = new Set(['wing:status', 'wing:progress', 'wing:traffic', 'store:changed', 'wing:main-restore']);

contextBridge.exposeInMainWorld('wingMaster', {
  getState: () => invoke('app:state'),
  openDataFolder: () => invoke('app:open-data-folder'),

  connect: (payload) => invoke('wing:connect', payload),
  disconnect: () => invoke('wing:disconnect'),
  discover: () => invoke('wing:discover'),

  capture: (songId) => invoke('wing:capture', { songId }),
  recall: (songId) => invoke('wing:recall', { songId }),
  undo: () => invoke('wing:undo'),
  stopFade: () => invoke('wing:stop-fade'),

  setStrip: (payload) => invoke('wing:set-strip', payload),
  readPage: (payload) => invoke('wing:read-page', payload),
  fadeStrip: (payload) => invoke('wing:fade-strip', payload),
  fadeMain: (mode) => invoke('wing:fade-main', { mode }),

  scanIem: () => invoke('wing:scan-iem'),
  setIemPre: (targets) => invoke('wing:set-iem-pre', { targets }),
  captureAnchor: () => invoke('wing:anchor-capture'),
  restoreAnchor: () => invoke('wing:anchor-restore'),

  getScenes: () => invoke('wing:scenes'),
  recallScene: (payload) => invoke('wing:scene-recall', payload),

  raw: (payload) => invoke('wing:raw', payload),

  addSong: (name) => invoke('song:add', { name }),
  updateSong: (id, patch) => invoke('song:update', { id, patch }),
  deleteSong: (id) => invoke('song:delete', { id }),
  duplicateSong: (id) => invoke('song:duplicate', { id }),
  reorderSongs: (ids) => invoke('song:reorder', { ids }),
  setActiveSong: (id) => invoke('song:active', { id }),
  previewSong: (songId) => invoke('song:preview', { songId }),
  restoreSnapshot: (id, createdAt) => invoke('song:restore-snapshot', { id, createdAt }),
  showCheck: (scan, guardScenes, midi) => invoke('show:check', { scan, guardScenes, midi }),

  updateSettings: (patch) => invoke('settings:update', patch),
  setMacros: (macros) => invoke('macros:set', { macros }),
  exportData: () => invoke('store:export'),
  importData: () => invoke('store:import'),

  on: (channel, callback) => {
    if (!allowedEvents.has(channel)) return () => {};
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on(channel, handler);
    return () => ipcRenderer.removeListener(channel, handler);
  },
});
