// GameBoostForge MiniMax-lesson regression tests by A.R.J (2026-12-17).
// Real engine tests for the recovery-overwrite, cap, and partial
// read-back lessons; renderer/main guards are pinned statically.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const root = path.join(import.meta.dirname, '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');
const core = require('../core.js');
const engine = require('../engine.js');

async function tmpdir() { return fsp.mkdtemp(path.join(os.tmpdir(), 'bf-lessons-')); }
function profileFor(src, dest) {
  const v = core.validateProfile({ name: 'Test Profile', sources: [src],
    destination: dest, excludes: core.DEFAULT_EXCLUDES }, []);
  assert.equal(v.ok, true, v.errors.join(' '));
  return v.profile;
}
async function makeBackup(rootDir) {
  const src = path.join(rootDir, 'Documents'), dest = path.join(rootDir, 'Disk');
  await fsp.mkdir(src, { recursive: true });
  await fsp.writeFile(path.join(src, 'a.txt'), 'alpha');
  await fsp.writeFile(path.join(src, 'b.txt'), 'beta!');
  const profile = profileFor(src, dest);
  const plan = await engine.planBackup(profile, {});
  const result = await engine.executeBackup(profile, plan, {});
  return { src, dest, profile, result };
}

test('recovery overwrite: a pending .partial from a crashed run is never reused or deleted', async () => {
  const rootDir = await tmpdir();
  try {
    const src = path.join(rootDir, 'Documents'), dest = path.join(rootDir, 'Disk');
    await fsp.mkdir(src, { recursive: true });
    await fsp.writeFile(path.join(src, 'a.txt'), 'alpha');
    const profile = profileFor(src, dest);
    // Seed pending partials for the names the next run would claim first.
    const base = engine.profileDir(profile);
    await fsp.mkdir(base, { recursive: true });
    const stamp = core.snapshotName(new Date());
    const sentinels = [];
    for (const name of [stamp, `${stamp}-2`]) {
      const partial = path.join(base, `.partial-${name}`);
      await fsp.mkdir(partial);
      await fsp.writeFile(path.join(partial, 'sentinel.txt'), `keep ${name}`);
      sentinels.push(partial);
    }
    const plan = await engine.planBackup(profile, {});
    const result = await engine.executeBackup(profile, plan, {});
    assert.equal(result.verify.ok, true);
    for (const partial of sentinels)
      assert.match(await fsp.readFile(path.join(partial, 'sentinel.txt'), 'utf8'),
        /^keep /, 'pending partial left untouched');
    assert.ok(!sentinels.some(p => p.endsWith(result.snapshot)),
      'new snapshot claimed a distinct name');
  } finally { await fsp.rm(rootDir, { recursive: true, force: true }); }
});

test('cap/partial read-back: verify checks beyond 256 files and catches the last mismatch', async () => {
  const rootDir = await tmpdir();
  try {
    const snap = path.join(rootDir, 'snap');
    await fsp.mkdir(snap, { recursive: true });
    const hash = s => crypto.createHash('sha256').update(s).digest('hex');
    const files = [];
    for (let i = 0; i < 300; i++) {
      const rel = `f${String(i).padStart(3, '0')}.txt`;
      await fsp.writeFile(path.join(snap, rel), `data-${i}`);
      files.push({ rel, size: `data-${i}`.length, hash: hash(`data-${i}`) });
    }
    files[299] = { ...files[299], hash: hash('tampered') };
    const v = await engine.verifySnapshotDir(snap, files, {});
    assert.equal(v.checked, 300, 'no 256-file read-back cap');
    assert.equal(v.ok, false);
    assert.deepEqual(v.mismatches, ['f299.txt']);
  } finally { await fsp.rm(rootDir, { recursive: true, force: true }); }
});

test('partial read-back: restore reports a snapshot file tampered after the preview', async () => {
  const rootDir = await tmpdir();
  try {
    const { profile, result } = await makeBackup(rootDir);
    const target = path.join(rootDir, 'Restored');
    const plan = await engine.planRestore(profile, result.snapshot, target, {});
    assert.equal(plan.create.length, 2);
    // Tamper one snapshot file after planning: pre-write verification must
    // refuse it before it can overwrite anything (pre-dump hardening;
    // previously it was written and only reported by read-back).
    const snapFile = path.join(engine.profileDir(profile), result.snapshot,
      plan.create[0].rel);
    await fsp.writeFile(snapFile, 'tampered-content');
    const r = await engine.executeRestore(profile, plan, {});
    assert.deepEqual(r.failures.map(f => f.rel), [plan.create[0].rel]);
    assert.deepEqual(r.mismatches, []);
    assert.equal(r.written, 1, 'only the verified file counts as written');
    assert.equal(fs.existsSync(path.join(target, plan.create[0].rel)), false,
      'tampered file was never written to the target');
  } finally { await fsp.rm(rootDir, { recursive: true, force: true }); }
});

test('busy guard (static): renderer disables plan/run during a job, stale progress ignored', () => {
  const app = read('app.js');
  assert.match(app, /id="planBackup" \$\{activeJob \|\| busyOps\.has\('planBackup'\) \? 'disabled' : ''\}/);
  assert.match(app, /id="runBackup" \$\{activeJob \|\| busyOps\.has\('runBackup'\) \? 'disabled' : ''\}/);
  assert.match(app, /id="runRestore" \$\{activeJob \|\| busyOps\.has\('runRestore'\) \? 'disabled' : ''\}/);
  assert.match(app, /if \(!activeJob \|\| activeJob\.jobId !== jobId\) return;/,
    'progress/completion from a stale job cannot overwrite the current one');
  const main = read('main.js');
  assert.match(main, /jobClaim\.claimOrThrow\('backup'\)/,
    'main-process claim refuses a second job via IPC');
  assert.ok(main.includes("jobClaim.run('snapshot prune'") &&
    main.includes("jobClaim.run('profile delete'"),
    'prune and profile-delete are refused while a job runs');
});

test('timer: no unref anywhere; systemd schedule is Persistent (catches up, not silent)', () => {
  for (const f of ['app.js', 'main.js', 'engine.js', 'run-child.js', 'job-claim.js', 'back-law.js'])
    assert.doesNotMatch(read(f), /\.unref\(\)/, `${f}: no unref timer`);
  assert.match(read('main.js'), /Persistent=true/);
});

test('focus: progress updates bar/text in place instead of re-rendering the view', () => {
  const app = read('app.js');
  const onProgress = app.slice(app.indexOf('api.onProgress'),
    app.indexOf('api.onJobDone'));
  assert.match(onProgress, /bar\.style\.width =/);
  assert.doesNotMatch(onProgress, /innerHTML|render\(\)/,
    'progress ticks must not destroy focused controls');
});
