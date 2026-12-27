'use strict';
/* UI smoke stub by A.R.J: realistic sample data, including hostile/long text. */
const { contextBridge } = require('electron');
const long = 'A very long profile name that must wrap without overflowing its frame on a narrow window 1234567890';
const LONG = 'averylongunbrokenlabelthatmustneveroverflowitsframe0123456789abcdef';
const profile = {
  id: 'home-backup', name: long,
  sources: ['/home/user/' + LONG + '/Documents', '/home/user/Pictures/' + LONG],
  destination: '/media/user/' + LONG + '/BackupDiskWithAVeryLongNameThatMustWrapCleanly',
  excludes: ['.cache', 'node_modules', '*.tmp'],
  schedule: { frequency: 'daily', time: '20:00', weekday: 0 },
  keepSnapshots: 10, verifyAfterBackup: true,
  encryption: { enabled: true },
  retention: { keepLast: 10, keepDaily: 7, keepWeekly: 4, keepMonthly: 6, autoApply: false },
  createdAt: '2026-12-01T10:00:00Z', lastRunAt: '2026-12-15T20:05:00Z',
  lastSnapshot: '2026-12-15_200500',
  scheduleInfo: { state: 'overdue', overdue: true, nextDue: '2026-12-16T20:00:00Z' },
};
const ok = data => Promise.resolve({ ok: true, data });
contextBridge.exposeInMainWorld('backupForge', {
  state: () => ok({
    profiles: [profile],
    history: [{ at: '2026-12-15T20:05:00Z', kind: 'backup', profile: long, detail: 'Snapshot 2026-12-15_200500: 123456789 files, 98765432 copied, 123456789 linked, verified OK. ' + LONG }],
    historyTotal: 1, historyLimit: 50, historyTruncated: false,
    settings: { reduceMotion: false }, home: '/home/user',
    suggestions: ['/home/user/Documents', '/home/user/Pictures'],
    hashEngineAvailable: true, version: '1.0.6',
  }),
  setSettings: r => ok({ reduceMotion: r }),
  pickFolder: () => ok({ path: null }),
  saveProfile: p => ok({ ...profile, ...p }),
  deleteProfile: () => ok({ deleted: profile.id, note: 'kept' }),
  planBackup: () => ok({ token: 't', summary: {
    previousSnapshot: '2026-12-15_200500', addedCount: 123456789, changedCount: 98765432, unchangedCount: 1234567890,
    skippedCount: 123456, removedCount: 654321, bytesToCopy: 123456789012345, bytesTotal: 987654321098765,
    destFreeBytes: 12345678901234, warnings: [], hashEngine: 'rust',
    added: [{ rel: 'Documents/<script>alert(1)</script>.txt', size: 1200 },
      { rel: LONG + '/' + LONG + '.tar.gz', size: 12345678901 }],
    changed: [{ rel: 'Documents/Project 0/src/module-0.js', size: 2400 }],
    removed: ['Pictures/old.jpg'],
    skipped: [{ rel: 'Documents/passwd-link', reason: 'Symbolic link (never followed)' }],
    sampleLimit: 200, addedTruncated: true, changedTruncated: true, removedTruncated: true, skippedTruncated: true,
  } }),
  runBackup: () => ok({ jobId: 'j1' }),
  cancelJob: () => ok({ cancelling: true }),
  snapshots: () => ok({ profileDir: '/media/user/BackupDisk/BackupForge-home-backup', snapshots: [
    { name: '2026-12-15_200500', createdAt: '2026-12-15T20:05:00Z', fileCount: 123456789, totalBytes: 98765432109876, manifestOk: false, encrypted: true, verifiedAt: '2026-12-15T20:06:00Z' },
    { name: '2026-12-14_200500', createdAt: '2026-12-14T20:05:00Z', fileCount: 98765432, totalBytes: 87654321098765, manifestOk: true, verifiedAt: null },
  ] }),
  verify: () => ok({ ok: true, checked: 123456789, mismatches: [], missing: [] }),
  planRestore: () => ok({ token: 't2', summary: {
    snapshot: '2026-12-15_200500', target: '/home/user/Recovered', createCount: 1234567,
    overwriteCount: 654321, identicalCount: 123456789, blocked: [], blockedCount: 0, blockedTruncated: false,
    sampleLimit: 200, createTruncated: true, overwriteTruncated: true, bytesToWrite: 123456789012,
    create: [{ rel: 'Documents/new.txt', size: 10 }], overwrite: [{ rel: 'Documents/a.txt', size: 20 }],
  } }),
  runRestore: () => ok({ jobId: 'j2' }),
  prune: () => ok({ removed: [], refused: [] }),
  searchSnapshots: () => ok({ results: [{ snapshot: '2026-12-15_200500', rel: 'Documents/' + LONG + '/report.pdf', size: 123456, encrypted: true }],
    totalMatches: 1, truncated: false, limit: 500, searchedSnapshots: 1, lockedSnapshots: 1, corruptSnapshots: 0, totalSnapshots: 2 }),
  retentionPreview: () => ok({ policy: profile.retention, totalSnapshots: 2,
    keep: [{ name: '2026-12-15_200500', reasons: ['newest snapshot (always kept)'] }], prune: ['2026-12-14_200500'] }),
  timer: () => ok({ installed: true, active: true }),
  openFolder: () => ok({ opened: '/tmp' }),
  onProgress: () => {}, onJobDone: () => {},
});
