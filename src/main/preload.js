'use strict';

const { contextBridge, ipcRenderer, webUtils } = require('electron');

const START_ARG = (process.argv.find((a) => a.startsWith('--xy-start=')) || '').slice('--xy-start='.length);

function subscribe(channel, cb) {
  const listener = (_event, payload) => {
    try { cb(payload); } catch (err) { console.error('[preload] listener error:', err); }
  };
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld('xy', {
  startedAt: Number(START_ARG) || 0,
  info: () => ipcRenderer.invoke('app:info'),
  openDialog: () => ipcRenderer.invoke('dialog:open'),
  openDoc: (path, opts = {}) => ipcRenderer.invoke('doc:open', { path, encoding: opts.encoding || null, opId: opts.opId || null }),
  closeDoc: (id) => ipcRenderer.invoke('doc:close', id),
  lines: (id, start, count, focus) => ipcRenderer.invoke('doc:lines', { id, start, count, focus: focus || null }),
  setEncoding: (id, encoding, opId) => ipcRenderer.invoke('doc:setEncoding', { id, encoding, opId: opId || null }),
  search: (payload) => ipcRenderer.invoke('doc:search', payload),
  cancelSearch: (searchId) => ipcRenderer.invoke('search:cancel', searchId),
  jsonPrepare: (docId) => ipcRenderer.invoke('doc:jsonPrepare', docId),
  jsonChildren: (docId, nodeId, offset, limit) => ipcRenderer.invoke('doc:jsonChildren', { docId, nodeId, offset, limit }),
  jsonValue: (docId, nodeId) => ipcRenderer.invoke('doc:jsonValue', { docId, nodeId }),
  breakPrepare: (docId) => ipcRenderer.invoke('doc:breakPrepare', docId),
  getSession: () => ipcRenderer.invoke('session:get'),
  saveSession: (payload) => ipcRenderer.send('session:save', payload),
  savePretty: (docId) => ipcRenderer.invoke('doc:savePretty', docId),
  editBegin: (docId) => ipcRenderer.invoke('doc:editBegin', docId),
  draftSave: (docId, content) => ipcRenderer.invoke('doc:draftSave', { docId, content }),
  draftSaveSync: (docId, content) => ipcRenderer.sendSync('doc:draftSaveSync', { docId, content }),
  reloadDoc: (docId) => ipcRenderer.invoke('doc:reload', docId),
  saveDoc: (docId, content) => ipcRenderer.invoke('doc:save', { docId, content }),
  saveAs: (docId, content) => ipcRenderer.invoke('doc:saveAs', { docId, content }),
  discardDraft: (docId) => ipcRenderer.invoke('doc:discardDraft', docId),
  newUntitled: () => ipcRenderer.invoke('doc:newUntitled'),
  reveal: (docId) => ipcRenderer.invoke('doc:reveal', docId),
  recent: () => ipcRenderer.invoke('recent:list'),
  clearRecent: () => ipcRenderer.invoke('recent:clear'),
  removeRecent: (p) => ipcRenderer.invoke('recent:remove', p),
  winMinimize: () => ipcRenderer.send('win:minimize'),
  winToggleMaximize: () => ipcRenderer.send('win:toggleMaximize'),
  winClose: () => ipcRenderer.send('win:close'),
  isMaximized: () => ipcRenderer.invoke('win:isMaximized'),
  getPathForFile: (file) => {
    try { return webUtils.getPathForFile(file); } catch (_) { return ''; }
  },
  copyText: (text) => ipcRenderer.invoke('clipboard:write', text),
  onOpenProgress: (cb) => subscribe('open:progress', cb),
  onSearchProgress: (cb) => subscribe('search:progress', cb),
  onJsonStage: (cb) => subscribe('json:stage', cb),
  onWinState: (cb) => subscribe('win:state', cb),
  onOpenFile: (cb) => subscribe('app:openFile', cb),
  onMenuAction: (cb) => subscribe('app:action', cb)
});
