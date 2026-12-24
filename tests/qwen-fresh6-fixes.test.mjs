import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const core = require(path.join(root, 'core.js'));
const engine = require(path.join(root, 'engine.js'));

async function makeSnapshot(t) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'bf-fresh6-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  const src = path.join(dir, 'src'), dest = path.join(dir, 'dest');
  await fsp.mkdir(path.join(src, 'sub'), { recursive: true });
  await fsp.mkdir(dest, { recursive: true });
  await fsp.writeFile(path.join(src, 'sub', 'a.txt'), 'alpha');
  const v = core.validateProfile(
    { name: 'P', sources: [src], destination: dest, excludes: [] }, []);
  assert.equal(v.ok, true, v.errors.join(' '));
  const plan = await engine.planBackup(v.profile, {});
  const r = await engine.executeBackup(v.profile, plan, {});
  return { dir, src, dest, profile: v.profile, snapshot: r.snapshot };
}

/* A symlinked ancestor folder in the restore target must block the
   files under it in the preview. Before the fix they classified as
   "identical" (the hash read the outside file through the link) and a
   restore could report full success while the target held nothing. */
test('fresh6: restore ancestor symlink blocks preview, never identical', async t => {
  const { dir, profile, snapshot } = await makeSnapshot(t);
  const outside = path.join(dir, 'outside');
  await fsp.mkdir(path.join(outside, 'sub'), { recursive: true });
  await fsp.writeFile(path.join(outside, 'sub', 'a.txt'), 'alpha');
  const target = path.join(dir, 'target');
  await fsp.mkdir(target, { recursive: true });
  await fsp.symlink(outside, path.join(target, 'src'));

  const rp = await engine.planRestore(profile, snapshot, target, {});
  assert.deepEqual(rp.identical, [], 'outside file must not count identical');
  assert.deepEqual(rp.create, []);
  assert.deepEqual(rp.overwrite, []);
  assert.deepEqual(rp.blocked, ['src/sub/a.txt']);
  assert.equal(rp.bytesToWrite, 0);
  const rr = await engine.executeRestore(profile, rp, {});
  assert.equal(rr.written, 0);
  assert.equal(rr.identical, 0);
  assert.deepEqual(rr.blocked, ['src/sub/a.txt']);
  assert.equal((await fsp.lstat(path.join(target, 'src'))).isSymbolicLink(), true);
});

/* Same containment at execution time: ancestor swapped for a link
   after a clean preview must turn "identical" into a failure. */
test('fresh6: ancestor swapped for symlink after preview fails identical check', async t => {
  const { dir, profile, snapshot } = await makeSnapshot(t);
  const target = path.join(dir, 'target');
  await fsp.mkdir(path.join(target, 'src', 'sub'), { recursive: true });
  await fsp.writeFile(path.join(target, 'src', 'sub', 'a.txt'), 'alpha');
  const rp = await engine.planRestore(profile, snapshot, target, {});
  assert.equal(rp.identical.length, 1);
  // Swap the real folder for a link to an identical outside copy.
  const outside = path.join(dir, 'outside');
  await fsp.mkdir(path.join(outside, 'sub'), { recursive: true });
  await fsp.writeFile(path.join(outside, 'sub', 'a.txt'), 'alpha');
  await fsp.rm(path.join(target, 'src'), { recursive: true });
  await fsp.symlink(outside, path.join(target, 'src'));

  const rr = await engine.executeRestore(profile, rp, {});
  assert.equal(rr.identical, 0, 'identical through a link must not count');
  assert.equal(rr.written, 0);
  assert.ok(rr.failures.some(f => f.rel === 'src/sub/a.txt'),
    JSON.stringify(rr.failures));
});

/* An existing destination file that cannot be hashed has no
   expectedHash, so execution could not detect a post-preview edit.
   The preview must block it instead of classifying it overwrite. */
test('fresh6: unhashable existing destination is blocked in preview', async t => {
  const { dir, profile, snapshot } = await makeSnapshot(t);
  const target = path.join(dir, 'target');
  await fsp.mkdir(path.join(target, 'src', 'sub'), { recursive: true });
  await fsp.writeFile(path.join(target, 'src', 'sub', 'a.txt'), 'different');
  // Fake hash helper that reports an error for every requested path
  // (simulates an unreadable destination file without needing a
  // non-root user for chmod 000).
  const helper = path.join(dir, 'fake-hash');
  await fsp.writeFile(helper,
    '#!/usr/bin/env node\n' +
    'let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>{' +
    'for(const p of d.split("\\0")) if(p) console.log(JSON.stringify({path:p,error:"unreadable"}));});\n',
    { mode: 0o755 });
  const rp = await engine.planRestore(profile, snapshot, target, { helperPath: helper });
  assert.deepEqual(rp.overwrite, [], 'unhashable file must not be overwrite');
  assert.deepEqual(rp.blocked, ['src/sub/a.txt']);
  assert.equal(rp.bytesToWrite, 0);
});

/* Profile cap: the store loader keeps at most MAX_PROFILES, so
   creating beyond it must refuse instead of reporting "saved" and
   vanishing on restart. */
test('fresh6: profile creation refuses at the store cap (static wiring)', () => {
  assert.equal(core.MAX_PROFILES, 200);
  const main = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
  assert.match(main, /\.slice\(0, core\.MAX_PROFILES\)/);
  assert.match(main, /!existing && store\.profiles\.length >= core\.MAX_PROFILES/);
  assert.match(main, /Profile limit reached/);
});

/* Timer removal: nothing installed is already removed, not a failure;
   a disable error with nothing left is not incomplete either. */
test('fresh6: removeTimer treats not-installed as removed (static wiring)', () => {
  const main = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
  assert.match(main, /if \(!anyTimerUnitExists\(profile\)\)\s*\n\s*return \{ ok: true, message: 'Schedule timer is not installed\./);
  assert.match(main, /timers\.target\.wants/);
  assert.match(main, /disable\.code !== 0 && !problems\.length && anyTimerUnitExists\(profile\)/);
});

/* Failed scheduled run: history entry merges, lastRunAt does not move
   (profile stays overdue), GUI-owned fields win. */
test('fresh6: mergeScheduledRun failure entry keeps lastRunAt', () => {
  const disk = {
    profiles: [{ id: 'p1', name: 'P', lastRunAt: '2026-12-20T00:00:00.000Z', lastSnapshot: 'old' }],
    history: [], settings: { reduceMotion: true },
  };
  const merged = core.mergeScheduledRun(disk, {
    profileId: 'p1',
    historyEntry: { at: '2026-12-24T00:00:00.000Z', kind: 'backup-failed', profile: 'P', detail: 'x' },
  });
  assert.equal(merged.profiles[0].lastRunAt, '2026-12-20T00:00:00.000Z');
  assert.equal(merged.profiles[0].lastSnapshot, 'old');
  assert.equal(merged.history[0].kind, 'backup-failed');
  assert.equal(merged.settings.reduceMotion, true);
  const main = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
  assert.match(main, /kind: 'backup-failed', profile: p\.name/);
});

/* Headless scheduled failure is recorded in store history (visible in
   the GUI), exits non-zero, and does not mark the profile backed up. */
test('fresh6 headless: failed scheduled backup records history, stays overdue',
  { timeout: 120000 }, async t => {
    let electronBin = null;
    try { electronBin = require('electron'); } catch {}
    if (typeof electronBin !== 'string' || !fs.existsSync(electronBin))
      return t.skip('electron binary not installed');
    const hasXvfb = spawnSync('which', ['xvfb-run']).status === 0;
    if (!process.env.DISPLAY && !hasXvfb) return t.skip('no display and no xvfb-run');

    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'bf-fresh6-headless-'));
    t.after(() => fsp.rm(dir, { recursive: true, force: true }));
    const home = path.join(dir, 'home');
    const dest = path.join(dir, 'dest');
    const userData = path.join(home, '.config', 'backupforge');
    await fsp.mkdir(dest, { recursive: true });
    await fsp.mkdir(userData, { recursive: true });
    // Source folder does not exist: the scheduled backup must fail.
    const v = core.validateProfile({
      name: 'HeadlessFail', sources: [path.join(dir, 'missing-src')],
      destination: dest, excludes: [],
      schedule: { frequency: 'daily', time: '09:00', weekday: 0 },
    }, []);
    assert.equal(v.ok, true, v.errors.join(' '));
    await fsp.writeFile(path.join(userData, 'backupforge-store.json'), JSON.stringify(
      { profiles: [v.profile], history: [], settings: { reduceMotion: false } }));

    const args = ['--no-sandbox', root, '--backup-profile', v.profile.id];
    const cmd = process.env.DISPLAY ? electronBin : 'xvfb-run';
    const cmdArgs = process.env.DISPLAY ? args : ['-a', electronBin, ...args];
    const r = spawnSync(cmd, cmdArgs, {
      encoding: 'utf8', timeout: 90000,
      env: { ...process.env, HOME: home, XDG_CONFIG_HOME: path.join(home, '.config') },
    });
    assert.equal(r.status, 1, `headless exit ${r.status}: ${r.stdout} ${r.stderr}`.slice(-2000));
    const store = JSON.parse(await fsp.readFile(
      path.join(userData, 'backupforge-store.json'), 'utf8'));
    assert.equal(store.profiles[0].lastRunAt, null, 'failed run must not mark backed up');
    assert.equal(store.history.length, 1);
    assert.equal(store.history[0].kind, 'backup-failed');
    assert.match(store.history[0].detail, /Scheduled backup failed/);
  });
