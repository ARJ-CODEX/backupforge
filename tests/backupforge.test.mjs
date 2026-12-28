import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);
const core = require('../core.js');
const engine = require('../engine.js');
const HELPER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'backupforge-hash');

async function tmpdir() { return fsp.mkdtemp(path.join(os.tmpdir(), 'bf-test-')); }
function profileFor(src, dest, extra = {}) {
  const v = core.validateProfile({ name: 'Test Profile', sources: [src], destination: dest, excludes: core.DEFAULT_EXCLUDES, ...extra }, []);
  assert.equal(v.ok, true, v.errors.join(' '));
  return v.profile;
}

/* ---------- core: excludes ---------- */
test('glob excludes: segment, suffix, path, **', () => {
  const c = core.compileExcludes(['node_modules', '*.tmp', 'build/**', 'docs/*.md', '.cache']);
  assert.equal(core.isExcluded('a/node_modules/x.js', c), true);
  assert.equal(core.isExcluded('a/b.tmp', c), true);
  assert.equal(core.isExcluded('build/out/app.bin', c), true);
  assert.equal(core.isExcluded('docs/readme.md', c), true);
  assert.equal(core.isExcluded('docs/sub/readme.md', c), false);
  assert.equal(core.isExcluded('src/main.js', c), false);
  assert.equal(core.isExcluded('.cache', c), true);
});
test('hostile exclude patterns are dropped or rejected', () => {
  const c = core.compileExcludes(['../etc', '..', '', null, 42, 'a/../../b']);
  assert.equal(c.length, 0);
  const v = core.validateProfile({ name: 'x', sources: ['/home/u/docs'], destination: '/mnt/b', excludes: ['../evil'] }, []);
  assert.equal(v.ok, false);
});

/* ---------- core: profile validation ---------- */
test('profile validation rejects dangerous layouts', () => {
  const bad = [
    { name: '', sources: ['/a'], destination: '/b' },
    { name: 'x', sources: [], destination: '/b' },
    { name: 'x', sources: ['/'], destination: '/b' },
    { name: 'x', sources: ['relative/path'], destination: '/b' },
    { name: 'x', sources: ['/home/u'], destination: '/home/u/backup' },
    { name: 'x', sources: ['/mnt/b/docs'], destination: '/mnt/b' },
    { name: 'x', sources: ['/a', '/a/b'], destination: '/c' },
    { name: 'x', sources: ['/a'], destination: '/' },
    { name: 'x', sources: ['/a\0b'], destination: '/c' },
  ];
  for (const b of bad) assert.equal(core.validateProfile(b, []).ok, false, JSON.stringify(b));
  const ok = core.validateProfile({ name: 'Docs', sources: ['/home/u/Documents/'], destination: '/media/usb/backup' }, []);
  assert.equal(ok.ok, true); assert.equal(ok.profile.sources[0], '/home/u/Documents');
});
test('slug ids are safe and unique', () => {
  assert.equal(core.slugId('My Docs!!', []), 'my-docs');
  assert.equal(core.slugId('My Docs', ['my-docs']), 'my-docs-2');
  assert.match(core.slugId('<script>alert(1)</script>', []), core.ID_RE);
  assert.match(core.slugId('', []), core.ID_RE);
});

/* ---------- core: schedule ---------- */
test('nextDue daily/weekly/manual', () => {
  const from = new Date(2026, 11, 16, 10, 0); // Wednesday
  assert.equal(core.nextDue({ frequency: 'manual', time: '20:00', weekday: 0 }, from), null);
  assert.equal(core.nextDue({ frequency: 'daily', time: '20:00', weekday: 0 }, from).getHours(), 20);
  assert.equal(core.nextDue({ frequency: 'daily', time: '09:00', weekday: 0 }, from).getDate(), 17);
  const weekly = core.nextDue({ frequency: 'weekly', time: '20:00', weekday: 0 }, from);
  assert.equal(weekly.getDay(), 0); assert.ok(weekly > from);
  const sameDay = core.nextDue({ frequency: 'weekly', time: '09:00', weekday: 3 }, from);
  assert.equal(sameDay.getDate(), 23);
});
test('scheduleState overdue detection', () => {
  const p = { schedule: { frequency: 'daily', time: '20:00', weekday: 0 }, createdAt: '2026-12-10T10:00:00', lastRunAt: '2026-12-14T20:05:00' };
  assert.equal(core.scheduleState(p, new Date(2026, 11, 16, 10)).overdue, true);
  p.lastRunAt = '2026-12-15T20:05:00';
  assert.equal(core.scheduleState(p, new Date(2026, 11, 16, 10)).overdue, false);
});

/* ---------- core: classify / manifest safety ---------- */
test('classify: hash wins over mtime', () => {
  const prev = new Map([['a', { size: 3, mtimeMs: 100, hash: 'x'.repeat(64) }], ['gone', { size: 1, mtimeMs: 1, hash: 'y'.repeat(64) }]]);
  const scan = [
    { rel: 'a', size: 3, mtimeMs: 999, hash: 'x'.repeat(64) },
    { rel: 'b', size: 5, mtimeMs: 1, hash: 'z'.repeat(64) },
  ];
  const c = core.classify(scan, prev);
  assert.equal(c.unchanged.length, 1); assert.equal(c.added.length, 1);
  assert.deepEqual(c.removedSinceLast, ['gone']); assert.equal(c.bytesToCopy, 5);
});
test('hostile manifest paths are rejected', () => {
  const good = 'a'.repeat(64);
  const m = core.sanitizeManifest({ files: [
    { rel: 'ok/file.txt', size: 1, hash: good },
    { rel: '../escape.txt', size: 1, hash: good },
    { rel: '/etc/passwd', size: 1, hash: good },
    { rel: 'a/../../b', size: 1, hash: good },
    { rel: 'a\\windows.txt', size: 1, hash: good },
    { rel: 'ok/file.txt', size: 1, hash: good },
    { rel: 'nohash.txt', size: 1, hash: 'nope' },
    { rel: 'negsize.txt', size: -5, hash: good },
    'garbage', null,
  ] });
  assert.equal(m.ok, false);
  assert.deepEqual(m.files.map(f => f.rel), ['ok/file.txt']);
  assert.ok(m.errors.length >= 7);
});
test('entitlements: free features on, pro gated, no fake checkout data', () => {
  assert.equal(core.hasEntitlement('free', 'incremental-backup'), true);
  // Paid-feature batch: these are free and fully working now.
  for (const f of ['encrypted-snapshots', 'retention-policies', 'selective-restore', 'snapshot-search'])
    assert.equal(core.hasEntitlement('free', f), true, f);
  assert.equal(core.hasEntitlement('free', 'remote-destinations'), false);
  assert.equal(core.hasEntitlement('pro', 'remote-destinations'), true);
});

/* ---------- engine: full cycle ---------- */
test('backup -> incremental -> verify -> restore preview -> restore', async () => {
  const root = await tmpdir();
  const src = path.join(root, 'Documents'), dest = path.join(root, 'BackupDisk');
  await fsp.mkdir(path.join(src, 'sub'), { recursive: true });
  await fsp.mkdir(path.join(src, 'node_modules'), { recursive: true });
  await fsp.writeFile(path.join(src, 'a.txt'), 'alpha');
  await fsp.writeFile(path.join(src, 'sub', 'b.txt'), 'beta'.repeat(1000));
  await fsp.writeFile(path.join(src, 'node_modules', 'junk.js'), 'junk');
  await fsp.writeFile(path.join(src, 'skip.tmp'), 'tmp');
  await fsp.symlink('/etc/hostname', path.join(src, 'link.txt'));
  const profile = profileFor(src, dest);

  const plan1 = await engine.planBackup(profile, { helperPath: HELPER });
  assert.equal(plan1.added.length, 2, JSON.stringify(plan1.skipped));
  assert.ok(plan1.skipped.some(s => s.reason.includes('Symbolic link')));
  assert.ok(plan1.skipped.some(s => s.reason.includes('Excluded')));
  const r1 = await engine.executeBackup(profile, plan1, { helperPath: HELPER });
  assert.equal(r1.copied, 2); assert.equal(r1.verify.ok, true);
  const snapDir = path.join(engine.profileDir(profile), r1.snapshot);
  assert.equal(await fsp.readFile(path.join(snapDir, 'Documents', 'a.txt'), 'utf8'), 'alpha');

  // Incremental: change one file, add one, delete one from source.
  await fsp.writeFile(path.join(src, 'a.txt'), 'alpha-v2');
  await fsp.writeFile(path.join(src, 'c.txt'), 'gamma');
  await fsp.rm(path.join(src, 'sub', 'b.txt'));
  const plan2 = await engine.planBackup(profile, { helperPath: HELPER });
  assert.equal(plan2.changed.length, 1); assert.equal(plan2.added.length, 1);
  assert.deepEqual(plan2.removedSinceLast, ['Documents/sub/b.txt']);
  const r2 = await engine.executeBackup(profile, plan2, { helperPath: HELPER });
  assert.equal(r2.copied, 2);
  // Deleted source file still exists in the first snapshot (never deleted).
  assert.equal(fs.existsSync(path.join(snapDir, 'Documents', 'sub', 'b.txt')), true);

  const snaps = await engine.listSnapshots(profile);
  assert.equal(snaps.length, 2); assert.ok(snaps.every(s => s.manifestOk));
  const v = await engine.verifySnapshot(profile, r2.snapshot, { helperPath: HELPER });
  assert.equal(v.ok, true); assert.equal(v.checked, 2);

  // Tamper detection.
  const tamperPath = path.join(engine.profileDir(profile), r2.snapshot, 'Documents', 'c.txt');
  await fsp.writeFile(tamperPath, 'evil');
  const v2 = await engine.verifySnapshot(profile, r2.snapshot, { helperPath: HELPER });
  assert.equal(v2.ok, false); assert.deepEqual(v2.mismatches, ['Documents/c.txt']);
  await fsp.writeFile(tamperPath, 'gamma');

  // Restore preview + execute into a fresh target with one conflicting file.
  const target = path.join(root, 'RestoreHere');
  await fsp.mkdir(path.join(target, 'Documents'), { recursive: true });
  await fsp.writeFile(path.join(target, 'Documents', 'a.txt'), 'different');
  await fsp.writeFile(path.join(target, 'keep-me.txt'), 'precious');
  const rp = await engine.planRestore(profile, r2.snapshot, target, { helperPath: HELPER });
  assert.equal(rp.overwrite.length, 1); assert.equal(rp.create.length, 1);
  const rr = await engine.executeRestore(profile, rp, { helperPath: HELPER });
  assert.equal(rr.written, 2); assert.equal(rr.mismatches.length, 0);
  assert.equal(await fsp.readFile(path.join(target, 'Documents', 'a.txt'), 'utf8'), 'alpha-v2');
  assert.equal(await fsp.readFile(path.join(target, 'keep-me.txt'), 'utf8'), 'precious'); // never deleted
  await fsp.rm(root, { recursive: true, force: true });
});

test('unchanged files are hardlinked between snapshots', async () => {
  const root = await tmpdir();
  const src = path.join(root, 'Data'), dest = path.join(root, 'Dest');
  await fsp.mkdir(src, { recursive: true });
  await fsp.writeFile(path.join(src, 'big.bin'), crypto.randomBytes(200_000));
  const profile = profileFor(src, dest);
  const r1 = await engine.executeBackup(profile, await engine.planBackup(profile, { helperPath: HELPER }), { helperPath: HELPER });
  // Force a distinct snapshot name second.
  await new Promise(r => setTimeout(r, 1100));
  const plan2 = await engine.planBackup(profile, { helperPath: HELPER });
  assert.equal(plan2.unchanged.length, 1); assert.equal(plan2.bytesToCopy, 0);
  const r2 = await engine.executeBackup(profile, plan2, { helperPath: HELPER });
  assert.equal(r2.linked, 1); assert.equal(r2.copied, 0);
  const i1 = (await fsp.stat(path.join(engine.profileDir(profile), r1.snapshot, 'Data', 'big.bin'))).ino;
  const i2 = (await fsp.stat(path.join(engine.profileDir(profile), r2.snapshot, 'Data', 'big.bin'))).ino;
  assert.equal(i1, i2);
  await fsp.rm(root, { recursive: true, force: true });
});

test('cancelled backup leaves no partial snapshot and deletes nothing else', async () => {
  const root = await tmpdir();
  const src = path.join(root, 'Data'), dest = path.join(root, 'Dest');
  await fsp.mkdir(src, { recursive: true });
  for (let i = 0; i < 30; i++) await fsp.writeFile(path.join(src, `f${i}.txt`), 'x'.repeat(5000));
  const profile = profileFor(src, dest);
  const plan = await engine.planBackup(profile, { helperPath: HELPER });
  let calls = 0;
  await assert.rejects(
    engine.executeBackup(profile, plan, { helperPath: HELPER, isCancelled: () => ++calls > 3 }),
    /cancelled/);
  const entries = await fsp.readdir(engine.profileDir(profile));
  assert.deepEqual(entries, []); // partial cleaned, nothing else touched
  await fsp.rm(root, { recursive: true, force: true });
});

test('prune refuses traversal, symlinks, and non-snapshot names', async () => {
  const root = await tmpdir();
  const src = path.join(root, 'Data'), dest = path.join(root, 'Dest');
  await fsp.mkdir(src, { recursive: true });
  await fsp.writeFile(path.join(src, 'a.txt'), 'a');
  const profile = profileFor(src, dest);
  const r1 = await engine.executeBackup(profile, await engine.planBackup(profile, { helperPath: HELPER }), { helperPath: HELPER });
  const outside = path.join(root, 'outside.txt');
  await fsp.writeFile(outside, 'keep');
  const res = await engine.pruneSnapshots(profile, ['../outside.txt', 'not-a-snapshot', r1.snapshot]);
  assert.deepEqual(res.removed, [r1.snapshot]);
  assert.equal(res.refused.length, 2);
  assert.equal(await fsp.readFile(outside, 'utf8'), 'keep');
  await fsp.rm(root, { recursive: true, force: true });
});

test('restore refuses symlink escape and hostile manifest', async () => {
  const root = await tmpdir();
  const src = path.join(root, 'Data'), dest = path.join(root, 'Dest');
  await fsp.mkdir(src, { recursive: true });
  await fsp.writeFile(path.join(src, 'a.txt'), 'a');
  const profile = profileFor(src, dest);
  const r1 = await engine.executeBackup(profile, await engine.planBackup(profile, { helperPath: HELPER }), { helperPath: HELPER });
  // Hostile manifest edit.
  const mPath = path.join(engine.profileDir(profile), r1.snapshot, engine.MANIFEST);
  const m = JSON.parse(await fsp.readFile(mPath, 'utf8'));
  m.files.push({ rel: '../evil.txt', size: 1, hash: 'a'.repeat(64) });
  await fsp.writeFile(mPath, JSON.stringify(m));
  await assert.rejects(engine.planRestore(profile, r1.snapshot, path.join(root, 'T'), { helperPath: HELPER }), /not trustworthy/);
  assert.equal(fs.existsSync(path.join(root, 'evil.txt')), false);
  await fsp.rm(root, { recursive: true, force: true });
});

test('rust hasher agrees with node and refuses symlinks; node fallback works', async () => {
  const root = await tmpdir();
  const files = [];
  for (let i = 0; i < 40; i++) {
    const p = path.join(root, `f${i}.bin`);
    await fsp.writeFile(p, crypto.randomBytes(1000 + i * 137));
    files.push(p);
  }
  await fsp.symlink(files[0], path.join(root, 'link.bin'));
  const withRust = await engine.hashFiles([...files, path.join(root, 'link.bin')], { helperPath: HELPER });
  assert.equal(withRust.engine, 'rust');
  assert.equal(withRust.hashes.size, 40);
  assert.equal(withRust.errors.length, 1);
  const nodeOnly = await engine.hashFiles(files, { helperPath: '/nonexistent/helper' });
  assert.equal(nodeOnly.engine, 'node');
  for (const p of files) assert.equal(withRust.hashes.get(p), nodeOnly.hashes.get(p));
  // Known SHA-256 vectors.
  const empty = path.join(root, 'empty'); await fsp.writeFile(empty, '');
  const abc = path.join(root, 'abc'); await fsp.writeFile(abc, 'abc');
  const vec = await engine.hashFiles([empty, abc], { helperPath: HELPER });
  assert.equal(vec.hashes.get(empty), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  assert.equal(vec.hashes.get(abc), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  await fsp.rm(root, { recursive: true, force: true });
});

test('stress: 3000 files plan + backup + verify', async () => {
  const root = await tmpdir();
  const src = path.join(root, 'Many'), dest = path.join(root, 'Dest');
  for (let d = 0; d < 30; d++) {
    await fsp.mkdir(path.join(src, `dir${d}`), { recursive: true });
    for (let i = 0; i < 100; i++)
      await fsp.writeFile(path.join(src, `dir${d}`, `file-${i}.txt`), `content ${d}/${i} `.repeat(20));
  }
  const profile = profileFor(src, dest);
  const t0 = Date.now();
  const plan = await engine.planBackup(profile, { helperPath: HELPER });
  assert.equal(plan.added.length, 3000);
  const r = await engine.executeBackup(profile, plan, { helperPath: HELPER });
  assert.equal(r.fileCount, 3000); assert.equal(r.verify.ok, true);
  const plan2 = await engine.planBackup(profile, { helperPath: HELPER });
  assert.equal(plan2.unchanged.length, 3000); assert.equal(plan2.bytesToCopy, 0);
  console.log(`stress 3000 files: ${Date.now() - t0} ms total`);
  await fsp.rm(root, { recursive: true, force: true });
});

test('duplicate source basenames get distinct prefixes', async () => {
  const root = await tmpdir();
  const a = path.join(root, 'one', 'Docs'), b = path.join(root, 'two', 'Docs'), dest = path.join(root, 'Dest');
  await fsp.mkdir(a, { recursive: true }); await fsp.mkdir(b, { recursive: true });
  await fsp.writeFile(path.join(a, 'x.txt'), 'from-one');
  await fsp.writeFile(path.join(b, 'x.txt'), 'from-two');
  const v = core.validateProfile({ name: 'Multi', sources: [a, b], destination: dest, excludes: [] }, []);
  assert.equal(v.ok, true, v.errors.join(' '));
  const plan = await engine.planBackup(v.profile, { helperPath: HELPER });
  assert.deepEqual(plan.scan.map(f => f.rel).sort(), ['Docs-2/x.txt', 'Docs/x.txt']);
  await fsp.rm(root, { recursive: true, force: true });
});
