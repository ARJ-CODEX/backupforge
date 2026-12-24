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

async function tmpdir() { return fsp.mkdtemp(path.join(os.tmpdir(), 'bf-predump-')); }
function profileFor(src, dest, extra = {}) {
  const v = core.validateProfile(
    { name: 'Predump', sources: [src], destination: dest, excludes: [], verifyAfterBackup: false, ...extra }, []);
  assert.equal(v.ok, true, v.errors.join(' '));
  return v.profile;
}
async function setup() {
  const root = await tmpdir();
  const src = path.join(root, 'src'), dest = path.join(root, 'dest');
  await fsp.mkdir(src); await fsp.mkdir(dest);
  return { root, src, dest, profile: profileFor(src, dest) };
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

test('predump: edit preserving size+mtime is detected by preview hashing', async () => {
  const { src, profile } = await setup();
  const f = path.join(src, 'a.txt');
  await fsp.writeFile(f, 'AAAA');
  await engine.executeBackup(profile, await engine.planBackup(profile, {}), {});
  const st = await fsp.stat(f);
  await fsp.writeFile(f, 'BBBB');
  await fsp.utimes(f, st.atime, st.mtime);
  const plan = await engine.planBackup(profile, {});
  assert.equal(plan.changed.length, 1);
  assert.equal(plan.unchanged.length, 0);
  const res = await engine.executeBackup(profile, plan, {});
  assert.equal(await fsp.readFile(path.join(res.path, 'src', 'a.txt'), 'utf8'), 'BBBB');
  assert.equal((await engine.verifySnapshot(profile, res.snapshot, {})).ok, true);
});

test('predump: source changed between preview and run refuses, no snapshot kept', async () => {
  const { src, profile } = await setup();
  const f = path.join(src, 'a.txt');
  await fsp.writeFile(f, 'AAAA');
  const plan = await engine.planBackup(profile, {});
  await fsp.writeFile(f, 'BBBBBBBB');
  await assert.rejects(engine.executeBackup(profile, plan, {}), /changed since the preview/);
  assert.deepEqual(await engine.listSnapshots(profile), []);
  const base = engine.profileDir(profile);
  assert.deepEqual(await fsp.readdir(base).catch(() => []), []);
});

test('predump: tampered previous snapshot file is not hardlinked; self-heals from source', async () => {
  const { src, profile } = await setup();
  await fsp.writeFile(path.join(src, 'a.txt'), 'GOOD');
  const r1 = await engine.executeBackup(profile, await engine.planBackup(profile, {}), {});
  await fsp.writeFile(path.join(r1.path, 'src', 'a.txt'), 'EVIL');
  await sleep(1100);
  const r2 = await engine.executeBackup(profile, await engine.planBackup(profile, {}), {});
  assert.equal(await fsp.readFile(path.join(r2.path, 'src', 'a.txt'), 'utf8'), 'GOOD');
  assert.equal(r2.copied, 1);
  assert.equal((await engine.verifySnapshot(profile, r2.snapshot, {})).ok, true);
});

test('predump: empty directories and file mtime survive backup and restore', async () => {
  const { root, src, profile } = await setup();
  await fsp.mkdir(path.join(src, 'empty', 'nested'), { recursive: true });
  const f = path.join(src, 'run.sh');
  await fsp.writeFile(f, '#!/bin/sh\n');
  await fsp.chmod(f, 0o751);
  const old = new Date('2020-01-02T03:04:05Z');
  await fsp.utimes(f, old, old);
  const res = await engine.executeBackup(profile, await engine.planBackup(profile, {}), {});
  assert.equal(fs.existsSync(path.join(res.path, 'src', 'empty', 'nested')), true);
  assert.equal((await fsp.stat(path.join(res.path, 'src', 'run.sh'))).mtime.toISOString(), old.toISOString());
  const tgt = path.join(root, 'tgt');
  const rp = await engine.planRestore(profile, res.snapshot, tgt, {});
  const rr = await engine.executeRestore(profile, rp, {});
  assert.deepEqual(rr.failures, []);
  assert.equal(fs.existsSync(path.join(tgt, 'src', 'empty', 'nested')), true);
  assert.equal((await fsp.stat(path.join(tgt, 'src', 'run.sh'))).mode & 0o777, 0o751);
  assert.equal((await fsp.stat(path.join(tgt, 'src', 'run.sh'))).mtime.toISOString(), old.toISOString());
});

test('predump: restore refuses destination that appeared/changed since preview', async () => {
  const { root, src, profile } = await setup();
  await fsp.writeFile(path.join(src, 'a.txt'), 'SNAP');
  await fsp.writeFile(path.join(src, 'b.txt'), 'SNAPB');
  const res = await engine.executeBackup(profile, await engine.planBackup(profile, {}), {});
  const tgt = path.join(root, 'tgt');
  await fsp.mkdir(path.join(tgt, 'src'), { recursive: true });
  await fsp.writeFile(path.join(tgt, 'src', 'b.txt'), 'OLD');
  const rp = await engine.planRestore(profile, res.snapshot, tgt, {});
  assert.equal(rp.create.length, 1);
  assert.equal(rp.overwrite.length, 1);
  // Interim edits after the preview must not be silently overwritten.
  await fsp.writeFile(path.join(tgt, 'src', 'a.txt'), 'USER-NEW');
  await fsp.writeFile(path.join(tgt, 'src', 'b.txt'), 'USER-EDITED-LONGER');
  const rr = await engine.executeRestore(profile, rp, {});
  assert.equal(rr.written, 0);
  assert.equal(rr.failures.length, 2);
  assert.equal(await fsp.readFile(path.join(tgt, 'src', 'a.txt'), 'utf8'), 'USER-NEW');
  assert.equal(await fsp.readFile(path.join(tgt, 'src', 'b.txt'), 'utf8'), 'USER-EDITED-LONGER');
});

test('predump: corrupt snapshot file never overwrites a good target file', async () => {
  const { root, src, profile } = await setup();
  await fsp.writeFile(path.join(src, 'a.txt'), 'GOOD');
  const res = await engine.executeBackup(profile, await engine.planBackup(profile, {}), {});
  await fsp.writeFile(path.join(res.path, 'src', 'a.txt'), 'EVIL');
  const tgt = path.join(root, 'tgt');
  await fsp.mkdir(path.join(tgt, 'src'), { recursive: true });
  await fsp.writeFile(path.join(tgt, 'src', 'a.txt'), 'LIVE');
  const rp = await engine.planRestore(profile, res.snapshot, tgt, {});
  const rr = await engine.executeRestore(profile, rp, {});
  assert.equal(rr.written, 0);
  assert.equal(rr.failures.length, 1);
  assert.match(rr.failures[0].error, /does not match its manifest hash/);
  assert.equal(await fsp.readFile(path.join(tgt, 'src', 'a.txt'), 'utf8'), 'LIVE');
});

test('predump: manifest directories are validated like file paths', () => {
  const good = core.sanitizeManifest({ files: [], directories: ['src', 'src/empty'] });
  assert.equal(good.ok, true);
  assert.deepEqual(good.directories, ['src', 'src/empty']);
  for (const bad of [['../evil'], ['/abs'], ['src', 'src'], ['a//b'], ['a\\b']]) {
    const m = core.sanitizeManifest({ files: [], directories: bad });
    assert.equal(m.ok, false, JSON.stringify(bad));
  }
  // Older manifests without directories stay readable.
  assert.deepEqual(core.sanitizeManifest({ files: [] }).directories, []);
});

test('predump: invalid keep/schedule/pattern values are errors, not silent defaults', () => {
  const base = { name: 'x', sources: ['/home/u/docs'], destination: '/mnt/b' };
  assert.equal(core.validateProfile({ ...base, keepSnapshots: 9999 }, []).ok, false);
  assert.equal(core.validateProfile({ ...base, keepSnapshots: 0 }, []).ok, false);
  assert.equal(core.validateProfile({ ...base, keepSnapshots: 2.5 }, []).ok, false);
  assert.equal(core.validateProfile({ ...base, schedule: { frequency: 'hourly' } }, []).ok, false);
  assert.equal(core.validateProfile({ ...base, schedule: { frequency: 'daily', time: '99:99' } }, []).ok, false);
  assert.equal(core.validateProfile({ ...base, schedule: { frequency: 'weekly', weekday: 9 } }, []).ok, false);
  assert.equal(core.validateProfile({ ...base, excludes: ['x'.repeat(301)] }, []).ok, false);
  assert.equal(core.validateProfile({ ...base, keepSnapshots: 10, schedule: { frequency: 'daily', time: '20:00', weekday: 0 } }, []).ok, true);
});

test('predump: cancelled restore settles in-flight copies before reporting', async () => {
  const { root, src, profile } = await setup();
  for (let i = 0; i < 40; i++)
    await fsp.writeFile(path.join(src, `f${i}.bin`), Buffer.alloc(300000, i));
  const res = await engine.executeBackup(profile, await engine.planBackup(profile, {}), {});
  const tgt = path.join(root, 'tgt');
  const rp = await engine.planRestore(profile, res.snapshot, tgt, {});
  let cancelled = false;
  setTimeout(() => { cancelled = true; }, 10);
  await assert.rejects(
    engine.executeRestore(profile, rp, { isCancelled: () => cancelled }),
    /cancelled/);
  // After the rejection, no copy may still be writing: file set is stable
  // and no temp files remain.
  const list = async () => (await fsp.readdir(path.join(tgt, 'src')).catch(() => [])).sort();
  const first = await list();
  await sleep(250);
  assert.deepEqual(await list(), first);
  assert.equal(first.some(n => n.includes('.bf-tmp-')), false);
});

test('predump (static): main invalidates previews on profile edit and reports timer removal honestly', () => {
  const main = fs.readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'main.js'), 'utf8');
  assert.match(main, /entry\.profileId === v\.profile\.id\) plans\.delete/);
  assert.match(main, /entry\.profileId === p\.id\) plans\.delete/);
  assert.match(main, /Schedule timer removal incomplete/);
  assert.match(main, /seenIds\.has\(p\.id\)/);
  const app = fs.readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'app.js'), 'utf8');
  assert.match(app, /result\.failures\.length === 0/);
  assert.match(app, /finished with problems/);
});
