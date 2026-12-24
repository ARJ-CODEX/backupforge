import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const core = require('../core.js');
const engine = require('../engine.js');
const { FileJobLock, acquireFileLockWait } = require('../job-claim.js');
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

async function setup() {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'bf-deep4-'));
  const src = path.join(dir, 'src'), dest = path.join(dir, 'dest');
  await fsp.mkdir(src, { recursive: true }); await fsp.mkdir(dest);
  await fsp.writeFile(path.join(src, 'a.txt'), 'hello');
  const v = core.validateProfile(
    { name: 'Deep4', sources: [src], destination: dest, excludes: [] }, []);
  assert.equal(v.ok, true, v.errors.join(' '));
  const r = await engine.executeBackup(v.profile, await engine.planBackup(v.profile, {}), {});
  return { dir, src, dest, profile: v.profile, snapshot: r.snapshot };
}

test('deep4: restore destination root symlink is refused in preview and execution', async () => {
  const { dir, profile, snapshot } = await setup();
  const outside = path.join(dir, 'outside');
  await fsp.mkdir(outside);
  await fsp.writeFile(path.join(outside, 'keep.txt'), 'keep');
  const link = path.join(dir, 'restore-link');
  await fsp.symlink(outside, link);
  // Preview refuses the root link itself (also spelled with a trailing
  // slash, where lstat would otherwise follow it).
  await assert.rejects(engine.planRestore(profile, snapshot, link, {}),
    /Restore target folder is a symbolic link/);
  await assert.rejects(engine.planRestore(profile, snapshot, `${link}/`, {}),
    /Restore target folder is a symbolic link/);
  // A plan made against a real folder, then swapped for a root link,
  // is refused at execution before anything is written outside.
  const tgt = path.join(dir, 'tgt');
  await fsp.mkdir(tgt);
  const plan = await engine.planRestore(profile, snapshot, tgt, {});
  await fsp.rmdir(tgt);
  await fsp.symlink(outside, tgt);
  await assert.rejects(engine.executeRestore(profile, plan, {}),
    /Restore target folder is a symbolic link/);
  assert.deepEqual(await fsp.readdir(outside), ['keep.txt']);
  assert.equal(await fsp.readFile(path.join(outside, 'keep.txt'), 'utf8'), 'keep');
});

test('deep4: restore ancestor swapped for a symlink after preview is refused', async () => {
  const { dir, profile, snapshot } = await setup();
  const outside = path.join(dir, 'outside');
  await fsp.mkdir(outside);
  const parent = path.join(dir, 'parent');
  const tgt = path.join(parent, 'tgt');
  await fsp.mkdir(tgt, { recursive: true });
  const plan = await engine.planRestore(profile, snapshot, tgt, {});
  assert.equal(typeof plan.realTarget, 'string');
  // Swap the ancestor for a link to outside; the root path now
  // resolves somewhere the user never confirmed.
  await fsp.rename(parent, path.join(dir, 'parent-real'));
  await fsp.symlink(outside, parent);
  await assert.rejects(engine.executeRestore(profile, plan, {}),
    /Restore target changed since the preview/);
  assert.deepEqual(await fsp.readdir(outside), []);
  // The same plan against the untouched real target still restores.
  await fsp.rm(parent);
  await fsp.rename(path.join(dir, 'parent-real'), parent);
  const rr = await engine.executeRestore(profile, plan, {});
  assert.deepEqual(rr.failures, []);
  assert.equal(await fsp.readFile(path.join(tgt, 'src', 'a.txt'), 'utf8'), 'hello');
});

test('deep4: scheduled-run merge preserves GUI profile/settings edits', () => {
  // Fresh on-disk store as the GUI left it while the backup ran:
  // profile renamed with new sources, a second profile added,
  // settings changed, GUI history on top.
  const disk = {
    profiles: [
      { id: 'p1', name: 'Renamed in GUI', sources: ['/home/u/NewDocs'],
        destination: '/mnt/bak', lastRunAt: '2026-12-20T00:00:00.000Z', lastSnapshot: 'old' },
      { id: 'p2', name: 'Added in GUI', sources: ['/home/u/Pics'],
        destination: '/mnt/bak', lastRunAt: null, lastSnapshot: null },
    ],
    history: [{ at: '2026-12-24T01:00:00.000Z', kind: 'profile-saved', profile: 'Renamed in GUI', detail: 'edited' }],
    settings: { reduceMotion: true },
  };
  const merged = core.mergeScheduledRun(disk, {
    profileId: 'p1',
    lastRunAt: '2026-12-24T02:00:00.000Z',
    lastSnapshot: '2026-12-24_020000',
    historyEntry: { at: '2026-12-24T02:00:00.000Z', kind: 'backup', profile: 'Old name', detail: 'Scheduled snapshot' },
  });
  assert.equal(merged.profileFound, true);
  assert.equal(merged.profiles.length, 2, 'GUI-added profile kept');
  assert.equal(merged.profiles[0].name, 'Renamed in GUI', 'GUI rename not overwritten');
  assert.deepEqual(merged.profiles[0].sources, ['/home/u/NewDocs']);
  assert.equal(merged.profiles[0].lastRunAt, '2026-12-24T02:00:00.000Z');
  assert.equal(merged.profiles[0].lastSnapshot, '2026-12-24_020000');
  assert.equal(merged.profiles[1].lastRunAt, null, 'other profile untouched');
  assert.equal(merged.settings.reduceMotion, true, 'GUI settings not overwritten');
  assert.equal(merged.history.length, 2);
  assert.equal(merged.history[0].kind, 'backup');
  assert.equal(merged.history[1].kind, 'profile-saved', 'GUI history kept');
  // Inputs are not mutated.
  assert.equal(disk.profiles[0].lastSnapshot, 'old');
  // Profile deleted in the GUI during the run is not resurrected.
  const gone = core.mergeScheduledRun(
    { profiles: [], history: [], settings: { reduceMotion: false } },
    { profileId: 'p1', lastRunAt: '2026-12-24T02:00:00.000Z', lastSnapshot: 's',
      historyEntry: { at: '2026-12-24T02:00:00.000Z', kind: 'backup', profile: 'x', detail: 'y' } });
  assert.equal(gone.profileFound, false);
  assert.deepEqual(gone.profiles, []);
  assert.equal(gone.history.length, 1);
});

test('deep4: GUI save adopts newer scheduled-run state instead of erasing it', () => {
  const memory = {
    profiles: [{ id: 'p1', name: 'GUI name', lastRunAt: '2026-12-20T00:00:00.000Z', lastSnapshot: 'old' }],
    history: [{ at: '2026-12-24T03:00:00.000Z', kind: 'settings', profile: '', detail: 'gui' }],
    settings: { reduceMotion: true },
  };
  const disk = {
    profiles: [
      { id: 'p1', name: 'Stale name', lastRunAt: '2026-12-24T02:00:00.000Z', lastSnapshot: 'new-snap' },
      { id: 'deleted-in-gui', name: 'Ghost', lastRunAt: '2026-12-24T02:00:00.000Z', lastSnapshot: 's' },
    ],
    history: [
      { at: '2026-12-24T02:00:00.000Z', kind: 'backup', profile: 'GUI name', detail: 'Scheduled snapshot' },
      { at: '2026-12-24T03:00:00.000Z', kind: 'settings', profile: '', detail: 'gui' },
    ],
    settings: { reduceMotion: false },
  };
  const merged = core.adoptNewerRunState(memory, disk);
  assert.equal(merged.profiles.length, 1, 'deleted profile not resurrected');
  assert.equal(merged.profiles[0].name, 'GUI name', 'GUI profile fields win');
  assert.equal(merged.profiles[0].lastRunAt, '2026-12-24T02:00:00.000Z', 'scheduled run adopted');
  assert.equal(merged.profiles[0].lastSnapshot, 'new-snap');
  assert.equal(merged.settings.reduceMotion, true, 'GUI settings win');
  assert.equal(merged.history.length, 2, 'history union, duplicates removed');
  assert.equal(merged.history[0].kind, 'settings', 'newest first');
  // An older disk record never rolls the GUI record back.
  const older = core.adoptNewerRunState(merged, {
    profiles: [{ id: 'p1', lastRunAt: '2026-12-01T00:00:00.000Z', lastSnapshot: 'ancient' }],
    history: [], settings: { reduceMotion: false },
  });
  assert.equal(older.profiles[0].lastSnapshot, 'new-snap');
});

test('deep4: store lock waits for the holder, then acquires; timeout is honest', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'bf-deep4-lock-'));
  const lockPath = path.join(dir, 'store.lock');
  const holder = new FileJobLock(lockPath);
  assert.equal(holder.acquire('scheduled store save'), true);
  const waiting = acquireFileLockWait(lockPath, 'store save', 5000);
  setTimeout(() => holder.release(), 120);
  const release = await waiting;
  release();
  // A lock that never frees reports STORE_BUSY instead of hanging.
  const stuck = new FileJobLock(lockPath);
  assert.equal(stuck.acquire('store save'), true);
  await assert.rejects(acquireFileLockWait(lockPath, 'store save', 150),
    e => e.code === 'STORE_BUSY');
  stuck.release();
  await fsp.rm(dir, { recursive: true, force: true });
});

test('deep4: headless completion merges into the fresh disk store, never the stale copy', () => {
  const main = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
  const headless = main.slice(main.indexOf('async function headlessBackup'));
  assert.match(headless, /acquireFileLockWait\(storeLockPath\(\), 'scheduled store save'\)/);
  assert.match(headless, /const disk = await readDiskStore\(\);/);
  assert.match(headless, /core\.mergeScheduledRun\(disk, \{/);
  assert.doesNotMatch(headless, /JSON\.stringify\(store,/,
    'headless must not serialize its stale in-memory store');
  // GUI saves adopt the scheduled record under the same lock.
  assert.match(main, /acquireFileLockWait\(storeLockPath\(\), 'store save'\)/);
  assert.match(main, /core\.adoptNewerRunState\(store, disk\)/);
  // A failed save must not poison the chain for every later flush.
  assert.match(main, /saveChain = saveChain\.catch\(\(\) => \{\}\)\.then\(\(\) => writeStore\(gen\)\);/);
});
