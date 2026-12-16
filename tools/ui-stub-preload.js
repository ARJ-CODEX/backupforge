'use strict';
/* UI smoke stub by A.R.J: realistic sample data, including hostile/long text. */
const { contextBridge } = require('electron');
const long = 'A very long profile name that must wrap without overflowing its frame on a narrow window 1234567890';
const profile = {
  id: 'home-backup', name: long,
  sources: ['/home/user/Documents', '/home/user/Pictures'],
  destination: '/media/user/BackupDiskWithAVeryLongNameThatMustWrapCleanly',
  excludes: ['.cache', 'node_modules', '*.tmp'],
  schedule: { frequency: 'daily', time: '20:00', weekday: 0 },
  keepSnapshots: 10, verifyAfterBackup: true,
  createdAt: '2026-12-01T10:00:00Z', lastRunAt: '2026-12-15T20:05:00Z',
  lastSnapshot: '2026-12-15_200500',
  scheduleInfo: { state: 'overdue', overdue: true, nextDue: '2026-12-16T20:00:00Z' },
};
const ok = data => Promise.resolve({ ok: true, data });
contextBridge.exposeInMainWorld('backupForge', {
  state: () => ok({
    profiles: [profile],
    history: [{ at: '2026-12-15T20:05:00Z', kind: 'backup', profile: long, detail: 'Snapshot 2026-12-15_200500: 2148 files, 51 copied, 2078 linked, verified OK.' }],
    settings: { reduceMotion: false }, home: '/home/user',
    suggestions: ['/home/user/Documents', '/home/user/Pictures'],
    hashEngineAvailable: true, version: '1.0.0',
  }),
  setSettings: r => ok({ reduceMotion: r }),
  pickFolder: () => ok({ path: null }),
  saveProfile: p => ok({ ...profile, ...p }),
  deleteProfile: () => ok({ deleted: profile.id, note: 'kept' }),
  planBackup: () => ok({ token: 't', summary: {
    previousSnapshot: '2026-12-15_200500', addedCount: 3, changedCount: 2, unchangedCount: 2143,
    skippedCount: 2, removedCount: 1, bytesToCopy: 1500000, bytesTotal: 87000000,
    destFreeBytes: 50000000000, warnings: [], hashEngine: 'rust',
    added: [{ rel: 'Documents/<script>alert(1)</script>.txt', size: 1200 }],
    changed: [{ rel: 'Documents/Project 0/src/module-0.js', size: 2400 }],
    removed: ['Pictures/old.jpg'],
    skipped: [{ rel: 'Documents/passwd-link', reason: 'Symbolic link (never followed)' }],
  } }),
  runBackup: () => ok({ jobId: 'j1' }),
  cancelJob: () => ok({ cancelling: true }),
  snapshots: () => ok({ profileDir: '/media/user/BackupDisk/BackupForge-home-backup', snapshots: [
    { name: '2026-12-15_200500', createdAt: '2026-12-15T20:05:00Z', fileCount: 2148, totalBytes: 87000000, manifestOk: true, verifiedAt: '2026-12-15T20:06:00Z' },
    { name: '2026-12-14_200500', createdAt: '2026-12-14T20:05:00Z', fileCount: 2100, totalBytes: 85000000, manifestOk: true, verifiedAt: null },
  ] }),
  verify: () => ok({ ok: true, checked: 2148, mismatches: [], missing: [] }),
  planRestore: () => ok({ token: 't2', summary: {
    snapshot: '2026-12-15_200500', target: '/home/user/Recovered', createCount: 10,
    overwriteCount: 1, identicalCount: 2137, blocked: [], bytesToWrite: 2000000,
    create: [{ rel: 'Documents/new.txt', size: 10 }], overwrite: [{ rel: 'Documents/a.txt', size: 20 }],
  } }),
  runRestore: () => ok({ jobId: 'j2' }),
  prune: () => ok({ removed: [], refused: [] }),
  timer: () => ok({ installed: true, active: true }),
  openFolder: () => ok({ opened: '/tmp' }),
  onProgress: () => {}, onJobDone: () => {},
});
