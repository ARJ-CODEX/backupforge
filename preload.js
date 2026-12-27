'use strict';
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('backupForge', {
  reportExitState: state => { ipcRenderer.invoke('back-law:state', state).catch(() => {}); },
  state: () => ipcRenderer.invoke('bf:state'),
  setSettings: reduceMotion => ipcRenderer.invoke('bf:settings', { reduceMotion }),
  pickFolder: title => ipcRenderer.invoke('bf:pick-folder', { title }),
  saveProfile: profile => ipcRenderer.invoke('bf:profile-save', { profile }),
  deleteProfile: (id, confirmed) => ipcRenderer.invoke('bf:profile-delete', { id, confirmed }),
  planBackup: (id, passphrase) => ipcRenderer.invoke('bf:plan-backup', { id, passphrase }),
  runBackup: (id, token) => ipcRenderer.invoke('bf:run-backup', { id, token }),
  cancelJob: jobId => ipcRenderer.invoke('bf:job-cancel', { jobId }),
  snapshots: id => ipcRenderer.invoke('bf:snapshots', { id }),
  verify: (id, snapshot, passphrase) => ipcRenderer.invoke('bf:verify', { id, snapshot, passphrase }),
  planRestore: (id, snapshot, target, passphrase, select) => ipcRenderer.invoke('bf:plan-restore', { id, snapshot, target, passphrase, select }),
  searchSnapshots: (id, query, passphrase) => ipcRenderer.invoke('bf:search-snapshots', { id, query, passphrase }),
  retentionPreview: id => ipcRenderer.invoke('bf:retention-preview', { id }),
  runRestore: (id, token, confirmed) => ipcRenderer.invoke('bf:run-restore', { id, token, confirmed }),
  prune: (id, snapshots, confirmed) => ipcRenderer.invoke('bf:prune', { id, snapshots, confirmed }),
  timer: (id, action) => ipcRenderer.invoke('bf:timer', { id, action }),
  openFolder: id => ipcRenderer.invoke('bf:open-folder', { id }),
  onProgress: cb => ipcRenderer.on('bf:progress', (_e, data) => cb(data)),
  onJobDone: cb => ipcRenderer.on('bf:job-done', (_e, data) => cb(data)),
});
