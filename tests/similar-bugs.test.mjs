import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const root = path.join(import.meta.dirname, '..');
const { runChild } = require('../run-child.js');

/* Similar-bugs audit 2026-12-17 (GameBoostForge MiniMax patterns). */

async function assertDead(pid) {
  for (let i = 0; i < 40; i++) {
    try { process.kill(pid, 0); } catch { return; }
    await new Promise(r => setTimeout(r, 50));
  }
  assert.fail(`grandchild ${pid} is still alive (orphaned)`);
}
const GRANDCHILD = `
  const { spawn } = require('child_process');
  const g = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { stdio: 'inherit' });
  console.log(g.pid);
`;

test('spawn: timeout kills the whole tree, grandchild holding pipes cannot hang the wrapper', async () => {
  const started = Date.now();
  const r = await runChild(process.execPath, ['-e', GRANDCHILD + 'setTimeout(() => {}, 10000);'],
    { timeoutMs: 3000 });
  assert.ok(Date.now() - started < 9000, 'wrapper settled promptly');
  assert.ok(Number(r.out.trim()) > 1, `grandchild pid reported: ${r.out}`);
  assert.equal(r.timedOut, true);
  assert.equal(r.code, -1);
  await assertDead(Number(r.out.trim()));
});

test('spawn: parent exit with grandchild holding stdout settles and kills the grandchild', async () => {
  const started = Date.now();
  const r = await runChild(process.execPath,
    ['-e', GRANDCHILD + 'g.unref();'], { timeoutMs: 15000 });
  assert.ok(Date.now() - started < 9000, 'did not wait for the grandchild pipe');
  assert.equal(r.code, 0);
  await assertDead(Number(r.out.trim()));
});

test('spawn: normal output and exit code are preserved', async () => {
  const r = await runChild(process.execPath, ['-e', 'console.log("hello"); process.exit(3);'],
    { timeoutMs: 5000 });
  assert.equal(r.code, 3);
  assert.equal(r.out, 'hello\n');
});

test('CSP: style-src self stays strict and no inline style attributes remain', () => {
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  assert.match(html, /style-src 'self'/);
  assert.doesNotMatch(html, /unsafe-inline/);
  for (const f of ['app.js', 'guide.js', 'index.html']) {
    const text = fs.readFileSync(path.join(root, f), 'utf8');
    assert.doesNotMatch(text, /\sstyle="/, `${f} must not use inline style attributes (blocked by CSP)`);
  }
});

test('CSP bar: progress width is set through CSSOM (allowed), never inline style', () => {
  const app = fs.readFileSync(path.join(root, 'app.js'), 'utf8');
  assert.match(app, /bar\.style\.width =/);
});

import fsp from 'node:fs/promises';
import os from 'node:os';
import crypto from 'node:crypto';
const core = require('../core.js');
const engine = require('../engine.js');
async function tmpdir() { return fsp.mkdtemp(path.join(os.tmpdir(), 'bf-similar-')); }
function profileFor(src, dest) {
  const v = core.validateProfile({ name: 'Test Profile', sources: [src], destination: dest,
    excludes: core.DEFAULT_EXCLUDES }, []);
  assert.equal(v.ok, true, v.errors.join(' '));
  return v.profile;
}

test('path guard: /proc, /sys, /dev sources, destinations and restore targets are refused', async () => {
  for (const bad of ['/proc', '/proc/self', '/sys/kernel', '/dev/null', '/dev/../proc/x'])
    assert.equal(core.isForbiddenSystemPath(bad), true, bad);
  assert.equal(core.validateProfile({ name: 'x', sources: ['/proc/self'], destination: '/mnt/b' }, []).ok, false);
  assert.equal(core.validateProfile({ name: 'x', sources: ['/home/u/docs'], destination: '/sys/backup' }, []).ok, false);
  const rootDir = await tmpdir();
  const src = path.join(rootDir, 'Documents'), dest = path.join(rootDir, 'Disk');
  await fsp.mkdir(src, { recursive: true });
  await fsp.writeFile(path.join(src, 'a.txt'), 'alpha');
  const profile = profileFor(src, dest);
  const plan = await engine.planBackup(profile, {});
  const r = await engine.executeBackup(profile, plan, {});
  await assert.rejects(() => engine.planRestore(profile, r.snapshot, '/proc/evil', {}), /\/proc/);
  await assert.rejects(() => engine.planRestore(profile, r.snapshot, '/dev/null', {}), /\/dev/);
  await fsp.rm(rootDir, { recursive: true, force: true });
});

test('path guard: destination symlink into a source is refused after realpath', async () => {
  const rootDir = await tmpdir();
  const src = path.join(rootDir, 'Documents');
  await fsp.mkdir(path.join(src, 'inner'), { recursive: true });
  await fsp.writeFile(path.join(src, 'a.txt'), 'alpha');
  const destLink = path.join(rootDir, 'DestLink');
  await fsp.symlink(path.join(src, 'inner'), destLink);
  const profile = profileFor(src, destLink);
  await assert.rejects(() => engine.planBackup(profile, {}), /symbolic links/);
  await fsp.rm(rootDir, { recursive: true, force: true });
});

test('pending partial: concurrent backups claim distinct snapshots and never share a .partial', async () => {
  const rootDir = await tmpdir();
  const src = path.join(rootDir, 'Documents'), dest = path.join(rootDir, 'Disk');
  await fsp.mkdir(src, { recursive: true });
  for (let i = 0; i < 20; i++) await fsp.writeFile(path.join(src, `f${i}.txt`), 'x'.repeat(2000));
  const profile = profileFor(src, dest);
  const [p1, p2] = await Promise.all([engine.planBackup(profile, {}), engine.planBackup(profile, {})]);
  const [r1, r2] = await Promise.all([
    engine.executeBackup(profile, p1, {}), engine.executeBackup(profile, p2, {})]);
  assert.notEqual(r1.snapshot, r2.snapshot);
  assert.equal(r1.verify.ok, true); assert.equal(r2.verify.ok, true);
  const names = await fsp.readdir(engine.profileDir(profile));
  assert.equal(names.filter(n => n.startsWith('.partial-')).length, 0, names.join(','));
  await fsp.rm(rootDir, { recursive: true, force: true });
});

test('read-back verification checks all files and refuses symlink escape from a snapshot', async () => {
  const rootDir = await tmpdir();
  const snap = path.join(rootDir, 'snap'), outside = path.join(rootDir, 'outside');
  await fsp.mkdir(path.join(snap, 'Docs'), { recursive: true });
  await fsp.mkdir(outside, { recursive: true });
  const hash = s => crypto.createHash('sha256').update(s).digest('hex');
  await fsp.writeFile(path.join(snap, 'Docs', 'a.txt'), 'alpha');
  await fsp.writeFile(path.join(outside, 'b.txt'), 'beta');
  await fsp.symlink(outside, path.join(snap, 'Docs', 'linkdir'));
  const files = [
    { rel: 'Docs/a.txt', size: 5, hash: hash('alpha') },
    { rel: 'Docs/linkdir/b.txt', size: 4, hash: hash('beta') },
    { rel: 'Docs/missing.txt', size: 1, hash: hash('z') },
  ];
  const v = await engine.verifySnapshotDir(snap, files, {});
  assert.equal(v.checked, 3);
  assert.equal(v.ok, false);
  assert.ok(v.missing.includes('Docs/linkdir/b.txt'), JSON.stringify(v));
  assert.ok(v.missing.includes('Docs/missing.txt'));
  await fsp.rm(rootDir, { recursive: true, force: true });
});

test('timer/store: debounced save flushes on quit and never overwrites a newer record', () => {
  const main = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
  assert.match(main, /flushStoreSync\(\);/);
  assert.match(main, /gen !== saveGen/);
  assert.doesNotMatch(main, /clearTimeout\(saveTimer\);\s*\}\);/);
});
