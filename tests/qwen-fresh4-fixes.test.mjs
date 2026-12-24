import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const core = require('../core.js');
const engine = require('../engine.js');
const { FileJobLock, acquireFileLockWait, procStartTicks } = require('../job-claim.js');
const { DiskStoreWatcher } = require('../store-sync.js');
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const mode = async p => (await fsp.stat(p)).mode & 0o7777;

async function backupFixture() {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'bf-fresh4-'));
  const src = path.join(dir, 'src'), dest = path.join(dir, 'dest');
  await fsp.mkdir(path.join(src, 'Documents'), { recursive: true });
  await fsp.mkdir(dest);
  await fsp.writeFile(path.join(src, 'Documents', 'note.txt'), 'hello');
  await fsp.chmod(path.join(src, 'Documents'), 0o700);
  await fsp.chmod(path.join(src, 'Documents', 'note.txt'), 0o640);
  const v = core.validateProfile(
    { name: 'Fresh4', sources: [src], destination: dest, excludes: [] }, []);
  assert.equal(v.ok, true, v.errors.join(' '));
  const r = await engine.executeBackup(v.profile, await engine.planBackup(v.profile, {}), {});
  return { dir, src, dest, profile: v.profile, snapshot: r.snapshot };
}

/* B1: intermediate symlink must not let directory-mode restore chmod
   a populated folder outside the approved destination. */
test('fresh4 B1: restore dir modes refuse intermediate symlink, outside folder untouched', async () => {
  const { dir, profile, snapshot } = await backupFixture();
  // Outside populated folder mirroring the snapshot layout.
  const outside = path.join(dir, 'outside');
  await fsp.mkdir(path.join(outside, 'Documents'), { recursive: true });
  await fsp.writeFile(path.join(outside, 'Documents', 'keep.txt'), 'keep');
  await fsp.chmod(path.join(outside, 'Documents'), 0o755);
  await fsp.chmod(outside, 0o755);
  // Target with pre-existing intermediate symlink: target/src -> outside.
  const target = path.join(dir, 'target');
  await fsp.mkdir(target);
  await fsp.symlink(outside, path.join(target, 'src'));
  const plan = await engine.planRestore(profile, snapshot, target, {});
  const result = await engine.executeRestore(profile, plan, {});
  assert.equal(await mode(path.join(outside, 'Documents')), 0o755,
    'outside Documents mode must not be chmod-ed through the symlink');
  assert.equal(await mode(outside), 0o755);
  assert.equal(await fsp.readFile(path.join(outside, 'Documents', 'keep.txt'), 'utf8'), 'keep');
  assert.equal(result.written, 0);
  assert.ok(result.failures.some(f => f.rel === 'src/Documents'),
    `dir-mode refusal must be reported, got ${JSON.stringify(result.failures)}`);
});

test('fresh4 B1: restore dir modes refuse final-segment symlink under a real parent', async () => {
  const { dir, profile, snapshot } = await backupFixture();
  const outsideDocs = path.join(dir, 'outside-docs');
  await fsp.mkdir(outsideDocs);
  await fsp.writeFile(path.join(outsideDocs, 'keep.txt'), 'keep');
  await fsp.chmod(outsideDocs, 0o755);
  const target = path.join(dir, 'target');
  await fsp.mkdir(path.join(target, 'src'), { recursive: true });
  await fsp.symlink(outsideDocs, path.join(target, 'src', 'Documents'));
  const plan = await engine.planRestore(profile, snapshot, target, {});
  const result = await engine.executeRestore(profile, plan, {});
  assert.equal(await mode(outsideDocs), 0o755);
  assert.equal(result.written, 0);
  assert.ok(result.failures.some(f => f.rel === 'src/Documents'));
});

test('fresh4 B1: normal restore still applies recorded dir/file modes and mtime', async () => {
  const { dir, profile, snapshot } = await backupFixture();
  const target = path.join(dir, 'target');
  const plan = await engine.planRestore(profile, snapshot, target, {});
  const result = await engine.executeRestore(profile, plan, {});
  assert.deepEqual(result.failures, []);
  assert.equal(result.written, 1);
  assert.equal(await mode(path.join(target, 'src', 'Documents')), 0o700);
  assert.equal(await mode(path.join(target, 'src', 'Documents', 'note.txt')), 0o640);
});

/* B2: timer sync decision. */
test('fresh4 B2: timerSyncAction tracks schedule edits only when a timer is installed', () => {
  const daily9 = { frequency: 'daily', time: '09:00', weekday: 0 };
  const daily10 = { frequency: 'daily', time: '10:00', weekday: 0 };
  const weekly = { frequency: 'weekly', time: '09:00', weekday: 1 };
  const manual = { frequency: 'manual', time: '09:00', weekday: 0 };
  assert.equal(core.timerSyncAction(daily9, daily10, true), 'install');
  assert.equal(core.timerSyncAction(daily9, weekly, true), 'install');
  assert.equal(core.timerSyncAction(daily9, manual, true), 'remove');
  assert.equal(core.timerSyncAction(weekly, { ...weekly, weekday: 2 }, true), 'install');
  assert.equal(core.timerSyncAction(daily9, { ...daily9 }, true), null, 'unchanged: no churn');
  assert.equal(core.timerSyncAction(daily9, daily10, false), null, 'no timer: save never creates one');
  assert.equal(core.timerSyncAction(daily9, manual, false), null);
  assert.equal(core.timerSyncAction(null, daily9, true), 'install');
  // main wiring: profile-save syncs and reports honestly; app shows it.
  const main = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
  assert.match(main, /core\.timerSyncAction\(previousSchedule, v\.profile\.schedule,/);
  assert.match(main, /timerSync = \{ action, ok: r\.ok, message: r\.message \}/);
  const app = fs.readFileSync(path.join(root, 'app.js'), 'utf8');
  assert.match(app, /saved\.timerSync/);
  assert.match(app, /Schedule timer removed \(Manual only\)/);
});

/* B3: GUI adopts scheduled-run state from disk on state reads. */
test('fresh4 B3: DiskStoreWatcher adopts headless run state, respects dirty/unchanged/corrupt', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'bf-store-'));
  const file = path.join(dir, 'backupforge-store.json');
  const parse = raw => (raw && Array.isArray(raw.profiles) ? raw : null);
  const memory = {
    profiles: [{ id: 'p1', name: 'P', lastRunAt: '2026-12-20T00:00:00.000Z', lastSnapshot: 'old' }],
    history: [], settings: { reduceMotion: true },
  };
  await fsp.writeFile(file, JSON.stringify(memory));
  const watcher = new DiskStoreWatcher(file, parse);
  await watcher.noteCurrent();
  // Unchanged stamp: no adoption, same object.
  let r = await watcher.reloadIfChanged(memory, { dirty: false });
  assert.equal(r.changed, false);
  assert.equal(r.store, memory);
  // Headless run rewrites the store (atomic rename, like main does).
  const disk = {
    profiles: [{ id: 'p1', name: 'P', lastRunAt: '2026-12-24T00:00:00.000Z', lastSnapshot: 'snap-new' }],
    history: [{ at: '2026-12-24T00:00:00.000Z', kind: 'backup', profile: 'P', detail: 'Scheduled' }],
    settings: { reduceMotion: false },
  };
  const tmp = `${file}.tmp-test`;
  await fsp.writeFile(tmp, JSON.stringify(disk));
  await fsp.rename(tmp, file);
  // Dirty GUI state is never clobbered, and the stamp is not consumed.
  r = await watcher.reloadIfChanged(memory, { dirty: true });
  assert.equal(r.changed, false);
  assert.equal(r.store.profiles[0].lastRunAt, '2026-12-20T00:00:00.000Z');
  // Clean read adopts run state + history, keeps GUI-owned settings.
  r = await watcher.reloadIfChanged(memory, { dirty: false });
  assert.equal(r.changed, true);
  assert.equal(r.store.profiles[0].lastRunAt, '2026-12-24T00:00:00.000Z');
  assert.equal(r.store.profiles[0].lastSnapshot, 'snap-new');
  assert.equal(r.store.history.length, 1);
  assert.equal(r.store.settings.reduceMotion, true, 'GUI settings win');
  // Corrupt disk record never replaces good memory.
  await fsp.writeFile(file, '{corrupt');
  const r2 = await watcher.reloadIfChanged(r.store, { dirty: false });
  assert.equal(r2.changed, false);
  assert.equal(r2.store.profiles[0].lastSnapshot, 'snap-new');
  // main wiring: bf:state reloads; renderer refreshes on focus.
  const main = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
  assert.match(main, /watcher\(\)\.reloadIfChanged\(store, \{ dirty: storeDirty \}\)/);
  const app = fs.readFileSync(path.join(root, 'app.js'), 'utf8');
  assert.match(app, /addEventListener\('focus', focusRefresh\)/);
  // store-sync.js must ship in the packaged app.
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.ok(pkg.build.files.includes('store-sync.js'));
});

/* B4: corrupt / recycled-PID locks are reclaimed; live locks respected. */
async function ageFile(file, msAgo) {
  const t = new Date(Date.now() - msAgo);
  await fsp.utimes(file, t, t);
}
test('fresh4 B4: corrupt and empty old locks are reclaimed, fresh corrupt is busy not stolen', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'bf-lock-'));
  for (const content of ['{corrupt', '', '{"pid":"nope"}', '{"pid":-3}']) {
    const lockPath = path.join(dir, 'job.lock');
    await fsp.writeFile(lockPath, content);
    // Fresh corrupt file: a creator may be mid-write; must not steal.
    assert.equal(new FileJobLock(lockPath).acquire('job'), false,
      `fresh corrupt lock ${JSON.stringify(content)} must be busy`);
    await ageFile(lockPath, 60_000);
    const lock = new FileJobLock(lockPath);
    assert.equal(lock.acquire('job'), true,
      `old corrupt lock ${JSON.stringify(content)} must be reclaimed`);
    assert.equal(lock.release(), true);
  }
  // Store-lock wait path also recovers from an old corrupt lock.
  const storeLock = path.join(dir, 'store.lock');
  await fsp.writeFile(storeLock, 'garbage');
  await ageFile(storeLock, 60_000);
  const release = await acquireFileLockWait(storeLock, 'store save', 1000);
  release();
  // Fresh corrupt store lock: the wait outlives the grace period and
  // reclaims it instead of failing STORE_BUSY forever.
  await fsp.writeFile(storeLock, '');
  const release2 = await acquireFileLockWait(storeLock, 'store save', 8000);
  release2();
  // Release never unlinks a successor's lock.
  const mine = new FileJobLock(storeLock);
  assert.equal(mine.acquire('store save'), true);
  await fsp.writeFile(storeLock, JSON.stringify(
    { pid: process.pid, token: 'successor', kind: 'store save', at: new Date().toISOString() }));
  assert.equal(mine.release(), false);
  assert.equal(fs.existsSync(storeLock), true);
});

test('fresh4 B4: live holder respected; recycled PID (identity mismatch) reclaimed', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'bf-lock2-'));
  const lockPath = path.join(dir, 'job.lock');
  const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{},30000)'], { stdio: 'ignore' });
  try {
    const childStart = procStartTicks(child.pid);
    assert.ok(childStart, 'proc start ticks available on Linux');
    // Live holder with matching identity: respected however old.
    await fsp.writeFile(lockPath, JSON.stringify(
      { pid: child.pid, pidStart: childStart, kind: 'backup', at: new Date().toISOString() }));
    await ageFile(lockPath, 3_600_000);
    assert.equal(new FileJobLock(lockPath).acquire('job'), false, 'live lock must be respected');
    // Same live PID but different start identity: PID was recycled.
    await fsp.writeFile(lockPath, JSON.stringify(
      { pid: child.pid, pidStart: childStart + 100000, kind: 'backup', at: new Date().toISOString() }));
    const lock = new FileJobLock(lockPath);
    assert.equal(lock.acquire('job'), true, 'recycled-PID lock must be reclaimed');
    assert.equal(lock.release(), true);
    // Legacy lock (no pidStart) created long before this process started.
    await fsp.writeFile(lockPath, JSON.stringify(
      { pid: child.pid, kind: 'backup', at: '2000-01-01T00:00:00.000Z' }));
    const lock2 = new FileJobLock(lockPath);
    assert.equal(lock2.acquire('job'), true, 'legacy recycled-PID lock must be reclaimed');
    assert.equal(lock2.release(), true);
    // Legacy lock from a genuinely live holder (created just now).
    await fsp.writeFile(lockPath, JSON.stringify(
      { pid: child.pid, kind: 'backup', at: new Date().toISOString() }));
    assert.equal(new FileJobLock(lockPath).acquire('job'), false,
      'legacy live lock must be respected');
    // Dead PID lock reclaimed.
    const dead = spawnSync(process.execPath, ['-e', '']);
    await fsp.writeFile(lockPath, JSON.stringify(
      { pid: dead.pid, pidStart: 1, kind: 'backup', at: new Date().toISOString() }));
    const lock3 = new FileJobLock(lockPath);
    assert.equal(lock3.acquire('job'), true, 'dead-owner lock must be reclaimed');
    assert.equal(lock3.release(), true);
  } finally { child.kill('SIGKILL'); }
});

/* Headless end-to-end: real Electron main, temp HOME/userData, seeded
   store, plus a pre-seeded corrupt job lock (B4 recovery in situ). */
test('fresh4 headless: --backup-profile backs up, records run state, recovers corrupt lock',
  { timeout: 120000 }, async t => {
    let electronBin = null;
    try { electronBin = require('electron'); } catch {}
    if (typeof electronBin !== 'string' || !fs.existsSync(electronBin))
      return t.skip('electron binary not installed');
    const hasXvfb = spawnSync('which', ['xvfb-run']).status === 0;
    if (!process.env.DISPLAY && !hasXvfb) return t.skip('no display and no xvfb-run');

    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'bf-headless-'));
    const home = path.join(dir, 'home');
    const src = path.join(dir, 'src'), dest = path.join(dir, 'dest');
    const userData = path.join(home, '.config', 'backupforge');
    await fsp.mkdir(path.join(src, 'sub'), { recursive: true });
    await fsp.mkdir(dest, { recursive: true });
    await fsp.mkdir(userData, { recursive: true });
    await fsp.writeFile(path.join(src, 'a.txt'), 'alpha');
    await fsp.writeFile(path.join(src, 'sub', 'b.txt'), 'beta');
    const v = core.validateProfile({
      name: 'Headless', sources: [src], destination: dest, excludes: [],
      schedule: { frequency: 'daily', time: '09:00', weekday: 0 },
    }, []);
    assert.equal(v.ok, true, v.errors.join(' '));
    await fsp.writeFile(path.join(userData, 'backupforge-store.json'), JSON.stringify(
      { profiles: [v.profile], history: [], settings: { reduceMotion: false } }));
    // Corrupt lock left by a crashed run must not deadlock the schedule.
    const jobLock = path.join(userData, 'backupforge-job.lock');
    await fsp.writeFile(jobLock, '{corrupt');
    await ageFile(jobLock, 60_000);

    const args = ['--no-sandbox', root, '--backup-profile', v.profile.id];
    const cmd = process.env.DISPLAY ? electronBin : 'xvfb-run';
    const cmdArgs = process.env.DISPLAY ? args : ['-a', electronBin, ...args];
    const r = spawnSync(cmd, cmdArgs, {
      encoding: 'utf8', timeout: 90000,
      env: { ...process.env, HOME: home, XDG_CONFIG_HOME: path.join(home, '.config') },
    });
    assert.equal(r.status, 0, `headless exit ${r.status}: ${r.stdout} ${r.stderr}`.slice(-2000));
    assert.match(r.stdout, /snapshot .* complete \(2 files/);
    const store = JSON.parse(await fsp.readFile(
      path.join(userData, 'backupforge-store.json'), 'utf8'));
    assert.ok(store.profiles[0].lastRunAt, 'lastRunAt recorded');
    assert.ok(store.profiles[0].lastSnapshot, 'lastSnapshot recorded');
    assert.equal(store.history[0].kind, 'backup');
    const snapDir = path.join(dest, `BackupForge-${v.profile.id}`, store.profiles[0].lastSnapshot);
    assert.equal(await fsp.readFile(path.join(snapDir, 'src', 'a.txt'), 'utf8'), 'alpha');
    assert.equal(await fsp.readFile(path.join(snapDir, 'src', 'sub', 'b.txt'), 'utf8'), 'beta');
    assert.equal(fs.existsSync(jobLock), false, 'job lock released after run');
  });
