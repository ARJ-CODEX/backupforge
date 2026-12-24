import { test } from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const core = require('../core.js');
const engine = require('../engine.js');

async function setup(name = 'Deep3', srcName = 'src') {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'bf-deep3-'));
  const src = path.join(root, srcName), dest = path.join(root, 'dest');
  await fsp.mkdir(src, { recursive: true }); await fsp.mkdir(dest);
  const v = core.validateProfile(
    { name, sources: [src], destination: dest, excludes: [], verifyAfterBackup: true }, []);
  assert.equal(v.ok, true, v.errors.join(' '));
  return { root, src, dest, profile: v.profile };
}

test('deep3: unchanged source deleted/edited after preview refuses, never hardlinks stale success', async () => {
  const { src, profile } = await setup();
  await fsp.writeFile(path.join(src, 'a.txt'), 'hello');
  await engine.executeBackup(profile, await engine.planBackup(profile, {}), {});
  const plan = await engine.planBackup(profile, {});
  assert.equal(plan.unchanged.length, 1);
  await fsp.rm(path.join(src, 'a.txt'));
  await assert.rejects(engine.executeBackup(profile, plan, {}),
    /source changed since the preview/);
  assert.equal((await engine.listSnapshots(profile)).length, 1);
  // Empty directory removed after the preview is likewise refused.
  await fsp.writeFile(path.join(src, 'a.txt'), 'hello');
  await fsp.mkdir(path.join(src, 'empty'));
  const plan2 = await engine.planBackup(profile, {});
  await fsp.rmdir(path.join(src, 'empty'));
  await assert.rejects(engine.executeBackup(profile, plan2, {}),
    /source folder changed since the preview/);
});

test('deep3: source swapped for a symlink after preview is refused; root symlink source refused', async () => {
  const { root, src, profile } = await setup();
  const f = path.join(src, 'a.txt');
  await fsp.writeFile(f, 'hello');
  const st = await fsp.stat(f);
  const plan = await engine.planBackup(profile, {});
  const outside = path.join(root, 'outside.txt');
  await fsp.writeFile(outside, 'hello');
  await fsp.utimes(outside, st.atime, st.mtime);
  await fsp.rm(f); await fsp.symlink(outside, f);
  await assert.rejects(engine.executeBackup(profile, plan, {}),
    /source changed since the preview/);
  // A symlinked source root is never followed silently (guide promise).
  const real = path.join(root, 'real'); await fsp.mkdir(real);
  await fsp.writeFile(path.join(real, 'x.txt'), 'x');
  const link = path.join(root, 'linksrc'); await fsp.symlink(real, link);
  const v = core.validateProfile(
    { name: 'Link', sources: [link], destination: path.join(root, 'dest'), excludes: [] }, []);
  await assert.rejects(engine.planBackup(v.profile, {}), /symbolic link/);
});

test('deep3: restore overwrite refuses same-size-as-expected edit after preview', async () => {
  const { root, src, profile } = await setup();
  await fsp.writeFile(path.join(src, 'a.txt'), 'ORIGINAL');
  const r = await engine.executeBackup(profile, await engine.planBackup(profile, {}), {});
  const tgt = path.join(root, 'tgt');
  await fsp.mkdir(path.join(tgt, 'src'), { recursive: true });
  await fsp.writeFile(path.join(tgt, 'src', 'a.txt'), 'old');
  const rp = await engine.planRestore(profile, r.snapshot, tgt, {});
  assert.match(rp.overwrite[0].expectedHash, /^[0-9a-f]{64}$/);
  await fsp.writeFile(path.join(tgt, 'src', 'a.txt'), 'NEW');
  const rr = await engine.executeRestore(profile, rp, {});
  assert.equal(rr.written, 0);
  assert.ok(rr.failures.some(x => /changed since the preview/.test(x.error)));
  assert.equal(await fsp.readFile(path.join(tgt, 'src', 'a.txt'), 'utf8'), 'NEW');
});

test('deep3: identical restore file chmodded after preview is reported, not counted', async () => {
  const { root, src, profile } = await setup();
  await fsp.writeFile(path.join(src, 'a.txt'), 'data');
  await fsp.chmod(path.join(src, 'a.txt'), 0o600);
  const r = await engine.executeBackup(profile, await engine.planBackup(profile, {}), {});
  const tgt = path.join(root, 'tgt');
  await engine.executeRestore(profile, await engine.planRestore(profile, r.snapshot, tgt, {}), {});
  const rp = await engine.planRestore(profile, r.snapshot, tgt, {});
  assert.equal(rp.identical.length, 1);
  await fsp.chmod(path.join(tgt, 'src', 'a.txt'), 0o777);
  const rr = await engine.executeRestore(profile, rp, {});
  assert.equal(rr.identical, 0);
  assert.ok(rr.failures.some(x => /changed since/.test(x.error)));
});

test('deep3: source folder named like the manifest backs up and restores', async () => {
  const { root, src, profile } = await setup('ManifestName', 'backupforge-manifest.json');
  await fsp.writeFile(path.join(src, 'a.txt'), 'x');
  const r = await engine.executeBackup(profile, await engine.planBackup(profile, {}), {});
  assert.equal(r.fileCount, 1);
  const tgt = path.join(root, 'tgt');
  const rr = await engine.executeRestore(
    profile, await engine.planRestore(profile, r.snapshot, tgt, {}), {});
  assert.deepEqual(rr.failures, []);
  assert.equal(await fsp.readFile(
    path.join(tgt, 'backupforge-manifest.json-folder', 'a.txt'), 'utf8'), 'x');
});

test('deep3: ** glob crosses whole segments only, never partial names', () => {
  const c = core.compileExcludes(['**/foo', 'a/**/b', 'build/**']);
  assert.equal(core.isExcluded('foo', c), true);
  assert.equal(core.isExcluded('x/foo', c), true);
  assert.equal(core.isExcluded('xfoo', c), false);
  assert.equal(core.isExcluded('a/b', c), true);
  assert.equal(core.isExcluded('a/x/y/b', c), true);
  assert.equal(core.isExcluded('a/xb', c), false);
  assert.equal(core.isExcluded('build', c), true);
  assert.equal(core.isExcluded('build/x', c), true);
  assert.equal(core.isExcluded('buildx', c), false);
});

test('deep3: snapshot with a read-only directory can be pruned', async () => {
  const { src, profile } = await setup();
  await fsp.mkdir(path.join(src, 'locked'));
  await fsp.writeFile(path.join(src, 'locked', 'a.txt'), 'x');
  await fsp.chmod(path.join(src, 'locked'), 0o500);
  const r = await engine.executeBackup(profile, await engine.planBackup(profile, {}), {});
  const pruned = await engine.pruneSnapshots(profile, [r.snapshot]);
  assert.deepEqual(pruned.removed, [r.snapshot]);
  assert.deepEqual(pruned.refused, []);
});
