import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const core = require('../core.js');
const engine = require('../engine.js');
const { FileJobLock } = require('../job-claim.js');

async function setup() {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'bf-deep2-'));
  const src = path.join(root, 'src'), dest = path.join(root, 'dest');
  await fsp.mkdir(src); await fsp.mkdir(dest);
  const v = core.validateProfile(
    { name: 'Deep2', sources: [src], destination: dest, excludes: [], verifyAfterBackup: true }, []);
  assert.equal(v.ok, true, v.errors.join(' '));
  return { root, src, dest, profile: v.profile };
}
const modeOf = async p => (await fsp.stat(p)).mode & 0o7777;

test('deep2: unreadable items refuse the backup instead of an empty/incomplete success', async () => {
  const { root, src, profile } = await setup();
  await fsp.writeFile(path.join(src, 'a.txt'), 'data');
  // A helper that errors on every file simulates unreadable source files
  // (chmod cannot block the root user running this suite).
  const helper = path.join(root, 'fail-hash');
  await fsp.writeFile(helper,
    '#!/bin/sh\ntr "\\0" "\\n" | while IFS= read -r p; do [ -n "$p" ] && printf \'{"path":"%s","error":"EACCES"}\\n\' "$p"; done\n');
  await fsp.chmod(helper, 0o755);
  const plan = await engine.planBackup(profile, { helperPath: helper });
  assert.equal(plan.scan.length, 0);
  assert.ok(plan.skipped.some(s => s.error && /Could not hash/.test(s.reason)));
  assert.ok(plan.warnings.some(w => /could not be read/.test(w) && /refuse/.test(w)));
  await assert.rejects(engine.executeBackup(profile, plan, {}), /Backup refused/);
  assert.deepEqual(await engine.listSnapshots(profile), []);
  // By-design skips (symlinks) do not block.
  await fsp.symlink(path.join(src, 'a.txt'), path.join(src, 'link.txt'));
  const plan2 = await engine.planBackup(profile, {});
  assert.ok(plan2.skipped.some(s => /Symbolic link/.test(s.reason) && !s.error));
  const res = await engine.executeBackup(profile, plan2, {});
  assert.equal(res.fileCount, 1);
  assert.equal(res.skippedTotal, 1);
});

test('deep2: file and directory modes survive backup/restore; chmod-only change is backed up', async () => {
  const { root, src, profile } = await setup();
  await fsp.mkdir(path.join(src, 'private'));
  await fsp.writeFile(path.join(src, 'private', 'id'), 'SECRET');
  await fsp.writeFile(path.join(src, 'run.sh'), '#!/bin/sh\n');
  await fsp.chmod(path.join(src, 'private'), 0o700);
  await fsp.chmod(path.join(src, 'private', 'id'), 0o600);
  await fsp.chmod(path.join(src, 'run.sh'), 0o751);
  const r1 = await engine.executeBackup(profile, await engine.planBackup(profile, {}), {});
  assert.equal(await modeOf(path.join(r1.path, 'src', 'private')), 0o700);
  assert.equal(await modeOf(path.join(r1.path, 'src', 'private', 'id')), 0o600);
  assert.equal(await modeOf(path.join(r1.path, 'src', 'run.sh')), 0o751);
  // chmod-only change: classified changed, copied, old snapshot untouched.
  await fsp.chmod(path.join(src, 'run.sh'), 0o700);
  const plan2 = await engine.planBackup(profile, {});
  assert.deepEqual(plan2.changed.map(f => f.rel), ['src/run.sh']);
  const r2 = await engine.executeBackup(profile, plan2, {});
  assert.equal(await modeOf(path.join(r2.path, 'src', 'run.sh')), 0o700);
  assert.equal(await modeOf(path.join(r1.path, 'src', 'run.sh')), 0o751);
  // Restore preserves modes, including the private directory.
  const tgt = path.join(root, 'tgt');
  const rp = await engine.planRestore(profile, r2.snapshot, tgt, {});
  const rr = await engine.executeRestore(profile, rp, {});
  assert.deepEqual(rr.failures, []);
  assert.equal(await modeOf(path.join(tgt, 'src', 'private')), 0o700);
  assert.equal(await modeOf(path.join(tgt, 'src', 'private', 'id')), 0o600);
  assert.equal(await modeOf(path.join(tgt, 'src', 'run.sh')), 0o700);
  // Mode-only difference at restore target is an overwrite, not identical.
  await fsp.chmod(path.join(tgt, 'src', 'run.sh'), 0o755);
  const rp2 = await engine.planRestore(profile, r2.snapshot, tgt, {});
  assert.deepEqual(rp2.overwrite.map(f => f.rel), ['src/run.sh']);
  await engine.executeRestore(profile, rp2, {});
  assert.equal(await modeOf(path.join(tgt, 'src', 'run.sh')), 0o700);
  // Pruning a snapshot containing a read-only directory still works.
  await fsp.chmod(path.join(src, 'private'), 0o500);
  const r3 = await engine.executeBackup(profile, await engine.planBackup(profile, {}), {});
  assert.equal(await modeOf(path.join(r3.path, 'src', 'private')), 0o500);
  const pruned = await engine.pruneSnapshots(profile, [r3.snapshot]);
  assert.deepEqual(pruned.removed, [r3.snapshot]);
});

test('deep2: identical file changed after restore preview is reported, not counted restored', async () => {
  const { root, src, profile } = await setup();
  await fsp.writeFile(path.join(src, 'a.txt'), 'ORIGINAL');
  const r = await engine.executeBackup(profile, await engine.planBackup(profile, {}), {});
  const tgt = path.join(root, 'tgt');
  await engine.executeRestore(profile, await engine.planRestore(profile, r.snapshot, tgt, {}), {});
  const rp = await engine.planRestore(profile, r.snapshot, tgt, {});
  assert.equal(rp.identical.length, 1);
  await fsp.writeFile(path.join(tgt, 'src', 'a.txt'), 'TAMPERED!');
  const rr = await engine.executeRestore(profile, rp, {});
  assert.equal(rr.identical, 0);
  assert.equal(rr.written, 0);
  assert.ok(rr.failures.some(f => /changed since/.test(f.error)));
  assert.equal(await fsp.readFile(path.join(tgt, 'src', 'a.txt'), 'utf8'), 'TAMPERED!');
});

test('deep2: blocked restore destinations do not inflate bytesToWrite', async () => {
  const { root, src, profile } = await setup();
  await fsp.writeFile(path.join(src, 'a.txt'), '1234567890');
  await fsp.writeFile(path.join(src, 'b.txt'), '12345');
  const r = await engine.executeBackup(profile, await engine.planBackup(profile, {}), {});
  const tgt = path.join(root, 'tgt');
  await fsp.mkdir(path.join(tgt, 'src'), { recursive: true });
  await fsp.symlink('/etc/hostname', path.join(tgt, 'src', 'a.txt'));
  const rp = await engine.planRestore(profile, r.snapshot, tgt, {});
  assert.deepEqual(rp.blocked, ['src/a.txt']);
  assert.equal(rp.bytesToWrite, 5);
});

test('deep2: manifest file/directory conflicts and bad mode/mtime are refused', () => {
  const h = 'a'.repeat(64);
  const conflict = core.sanitizeManifest({
    files: [{ rel: 'a', size: 1, hash: h }, { rel: 'a/b', size: 1, hash: h }],
    directories: ['a'],
  });
  assert.equal(conflict.ok, false);
  assert.ok(conflict.errors.some(e => /both a file and a directory/.test(e)));
  assert.ok(conflict.errors.some(e => /under another file/.test(e)));
  assert.equal(core.sanitizeManifest({
    files: [{ rel: 'a', size: 1, hash: h, mode: 0o10000 }] }).ok, false);
  assert.equal(core.sanitizeManifest({
    files: [{ rel: 'a', size: 1, hash: h, mtimeMs: -5 }] }).ok, false);
  const good = core.sanitizeManifest({
    files: [{ rel: 'd/a', size: 1, hash: h, mode: 0o600, mtimeMs: 123 }],
    directories: ['d'], directoryModes: { d: 0o700 },
  });
  assert.equal(good.ok, true, good.errors.join(' '));
  assert.equal(good.files[0].mode, 0o600);
  assert.deepEqual(good.directoryModes, { d: 0o700 });
  assert.equal(core.sanitizeManifest({
    files: [], directories: ['d'], directoryModes: { other: 0o700 } }).ok, false);
});

test('deep2: cancel pressed during the verification gate is honored before rename', async () => {
  const { src, profile } = await setup();
  await fsp.writeFile(path.join(src, 'a.txt'), 'data');
  const plan = await engine.planBackup(profile, {});
  // checkCancel calls: after unchanged pool, per copied file, after copy
  // pool, then after the gate. Answering true only on the 4th simulates
  // pressing Cancel while the gate hashes.
  let calls = 0;
  await assert.rejects(
    engine.executeBackup(profile, plan, { isCancelled: () => ++calls >= 4 }),
    /cancelled/);
  assert.deepEqual(await engine.listSnapshots(profile), []);
});

test('deep2: bogus helper output cannot satisfy hash completeness; Node fallback fills in', async () => {
  const { root, src } = await setup();
  const f = path.join(src, 'a.txt');
  await fsp.writeFile(f, 'hello');
  const helper = path.join(root, 'bogus-hash');
  await fsp.writeFile(helper,
    `#!/bin/sh\ncat >/dev/null\nprintf '{"path":"/not/requested","hash":"${'b'.repeat(64)}"}\\n'\n`);
  await fsp.chmod(helper, 0o755);
  const { hashes, engine: eng } = await engine.hashFiles([f], { helperPath: helper });
  assert.equal(eng, 'rust+node-fallback');
  assert.match(hashes.get(f), /^[0-9a-f]{64}$/);
  assert.equal(hashes.has('/not/requested'), false);
});

test('deep2: leftover partial folders are listed; oversized manifest is refused unparsed', async () => {
  const { src, dest, profile } = await setup();
  await fsp.writeFile(path.join(src, 'a.txt'), 'data');
  const r = await engine.executeBackup(profile, await engine.planBackup(profile, {}), {});
  const partial = path.join(dest, `BackupForge-${profile.id}`, '.partial-2099-01-01_000000');
  await fsp.mkdir(partial);
  const partials = await engine.listPartials(profile);
  assert.deepEqual(partials.map(p => p.name), ['.partial-2099-01-01_000000']);
  // Sparse oversized manifest: listing flags it, readManifest refuses.
  const mf = path.join(r.path, engine.MANIFEST);
  const fh = await fsp.open(mf, 'w');
  await fh.truncate(engine.MAX_MANIFEST_BYTES + 1);
  await fh.close();
  const snaps = await engine.listSnapshots(profile);
  assert.equal(snaps[0].manifestOk, false);
  await assert.rejects(engine.readManifest(r.path), /safety cap/);
});

test('deep2: cross-process file lock blocks a second holder and reclaims stale locks', async () => {
  const { root } = await setup();
  const lockPath = path.join(root, 'job.lock');
  const a = new FileJobLock(lockPath);
  const release = a.acquireOrThrow('backup');
  const b = new FileJobLock(lockPath);
  assert.equal(b.acquire('restore'), false);
  assert.throws(() => b.acquireOrThrow('restore'), /already/);
  release();
  assert.equal(fs.existsSync(lockPath), false);
  // Stale lock owned by a dead PID is reclaimed.
  const { spawnSync } = require('node:child_process');
  const dead = spawnSync(process.execPath, ['-e', '']);
  await fsp.writeFile(lockPath, JSON.stringify({ pid: dead.pid, kind: 'backup' }));
  const c = new FileJobLock(lockPath);
  assert.equal(c.acquire('backup'), true);
  c.release();
  assert.equal(fs.existsSync(lockPath), false);
});

test('deep2: modal Escape/focus trap and file-list wrap are in place (static)', async () => {
  const app = await fsp.readFile(path.join(import.meta.dirname, '..', 'app.js'), 'utf8');
  const css = await fsp.readFile(path.join(import.meta.dirname, '..', 'style.css'), 'utf8');
  assert.match(app, /e\.key === 'Escape'.*done\(false\)/s);
  assert.match(app, /e\.key === 'Tab'/);
  assert.doesNotMatch(css, /\.filelist \.sz\{[^}]*nowrap/);
  const main = await fsp.readFile(path.join(import.meta.dirname, '..', 'main.js'), 'utf8');
  assert.match(main, /await flushStore\(\)/);
  assert.match(main, /acquireOrThrow\('scheduled backup'\)/);
});
