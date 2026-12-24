// Defect-fix regressions by A.R.J (2026-12-17): silent caps, main-process
// job claims, setsid-escaped grandchildren. Real engine/spawn tests where
// exportable; main/renderer guards pinned statically (no Electron here).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const root = path.join(import.meta.dirname, '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');
const { runChild, killChildTree } = require('../run-child.js');
const { JobClaim } = require('../job-claim.js');
const core = require('../core.js');
const engine = require('../engine.js');

async function assertDead(pid) {
  for (let i = 0; i < 100; i++) {
    try { process.kill(pid, 0); } catch { return; }
    // A zombie reparented to PID 1 is dead even if not yet reaped.
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      if (stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/)[0] === 'Z') return;
    } catch { return; }
    await new Promise(r => setTimeout(r, 100));
  }
  assert.fail(`grandchild ${pid} is still alive (orphaned)`);
}
const SETSID_PIPE = "const {spawn}=require('child_process');" +
  "const g=spawn(process.execPath,['-e','setTimeout(()=>{},60000)'],{detached:true,stdio:'inherit'});" +
  "console.log('GPID '+g.pid);";
const SETSID_NOPIPES = "const {spawn}=require('child_process');" +
  "const g=spawn(process.execPath,['-e','setTimeout(()=>{},60000)'],{detached:true,stdio:'ignore'});" +
  "console.log('GPID '+g.pid); setTimeout(()=>{},60000);";

test('setsid escapee holding pipes: parent exit settles and pipe holder is killed', async () => {
  const started = Date.now();
  const r = await runChild(process.execPath, ['-e', SETSID_PIPE + 'g.unref();'],
    { timeoutMs: 60000 });
  assert.ok(Date.now() - started < 45000, 'did not hang on escaped grandchild pipes');
  assert.equal(r.code, 0, r.err);
  const m = r.out.match(/GPID (\d+)/);
  assert.ok(m, `grandchild pid reported: ${r.out}`);
  await assertDead(Number(m[1]));
});

test('setsid escapee without pipes: cancel kills tracked descendant, hard-settles', async () => {
  const children = new Set();
  const pending = runChild(process.execPath, ['-e', SETSID_NOPIPES],
    { timeoutMs: 60000, children });
  for (let i = 0; i < 500 && !children.size; i++)
    await new Promise(r => setTimeout(r, 20));
  assert.equal(children.size, 1);
  let seen = '';
  for (const child of children) child.stdout.on('data', d => { seen += d; });
  for (let i = 0; i < 1500 && !/GPID \d+/.test(seen); i++)
    await new Promise(r => setTimeout(r, 20));
  assert.match(seen, /GPID \d+/, 'setsid grandchild started');
  for (const child of children) killChildTree(child, 'SIGKILL');
  const r = await pending;
  const m = (r.out + seen).match(/GPID (\d+)/);
  assert.ok(m, r.out);
  await assertDead(Number(m[1]));
  assert.equal(children.size, 0, 'settled runner unregisters its child');
});

test('setsid escapee: timeout kills the tree and hard-settles', async () => {
  const started = Date.now();
  const r = await runChild(process.execPath, ['-e', SETSID_PIPE + 'setTimeout(()=>{},60000);'],
    { timeoutMs: 15000 });
  assert.ok(Date.now() - started < 40000, 'timeout settled promptly');
  assert.equal(r.timedOut, true);
  const m = r.out.match(/GPID (\d+)/);
  assert.ok(m, `grandchild pid reported before timeout: ${r.out}`);
  await assertDead(Number(m[1]));
});

test('cap honesty: stderr cap is reported via errTruncated, never silent', async () => {
  const r = await runChild(process.execPath,
    ['-e', 'process.stderr.write("e".repeat(50000))'],
    { timeoutMs: 30000, maxErr: 1000 });
  assert.equal(r.errTruncated, true);
  assert.equal(r.err.length, 1000);
  const small = await runChild(process.execPath, ['-e', 'console.error("ok")'],
    { timeoutMs: 30000, maxErr: 1000 });
  assert.equal(small.errTruncated, false);
});

test('job claim: single active job, owner-only release, freed on failure/cancel', async () => {
  const claim = new JobClaim();
  const first = claim.claim('backup');
  assert.ok(first);
  assert.equal(claim.claim('restore'), null, 'second claim refused while busy');
  assert.equal(claim.release({ kind: 'backup' }), false, 'foreign token cannot release');
  assert.equal(claim.busy, true);
  assert.equal(claim.cancelActive(), true);
  assert.equal(first.cancelled, true);
  assert.equal(claim.release(first), true);
  assert.equal(claim.busy, false);
  await assert.rejects(claim.run('verify', async () => { throw new Error('boom'); }), /boom/);
  assert.equal(claim.busy, false, 'claim released on failure');
  const running = claim.run('backup', () => new Promise(r => setTimeout(() => r(42), 50)));
  await assert.rejects(claim.run('prune', async () => 1),
    e => e.code === 'JOB_BUSY' && /already running/.test(e.message));
  assert.equal(await running, 42);
  assert.equal(claim.busy, false, 'claim released on completion');
});

test('cap honesty: profile source/exclude/name caps are errors, not silent drops', () => {
  const many = Array.from({ length: core.MAX_SOURCES + 1 }, (_, i) => `/home/u/src${i}`);
  const v = core.validateProfile({ name: 'x', sources: many, destination: '/mnt/b', excludes: [] }, []);
  assert.equal(v.ok, false);
  assert.match(v.errors.join(' '), /Too many source folders/);
  const v2 = core.validateProfile({ name: 'x', sources: ['/home/u/docs'], destination: '/mnt/b',
    excludes: Array.from({ length: core.MAX_EXCLUDES + 1 }, (_, i) => `pat${i}`) }, []);
  assert.equal(v2.ok, false);
  assert.match(v2.errors.join(' '), /Too many exclude patterns/);
  const v3 = core.validateProfile({ name: 'n'.repeat(core.MAX_NAME + 1),
    sources: ['/home/u/docs'], destination: '/mnt/b', excludes: [] }, []);
  assert.equal(v3.ok, false);
  const compiled = core.compileExcludes(
    Array.from({ length: core.MAX_EXCLUDES + 5 }, (_, i) => `pat${i}`));
  assert.equal(compiled.truncated, true);
  assert.equal(compiled.total, core.MAX_EXCLUDES + 5);
});

test('cap honesty: manifest above the file cap is flagged truncated and refused', () => {
  const files = Array.from({ length: 5 }, (_, i) => ({
    rel: `f${i}.txt`, size: 1, hash: 'a'.repeat(64), mtimeMs: 0 }));
  const m = core.sanitizeManifest({ files }, 3);
  assert.equal(m.truncated, true);
  assert.equal(m.totalFiles, 5);
  assert.equal(m.ok, false, 'a truncated manifest is never trusted');
  const ok = core.sanitizeManifest({ files }, 10);
  assert.equal(ok.truncated, false);
  assert.equal(ok.ok, true);
});

test('cap honesty: manifest skipped list above 5000 is flagged in result and on disk', async () => {
  const rootDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'bf-caps-'));
  try {
    const src = path.join(rootDir, 'Documents'), dest = path.join(rootDir, 'Disk');
    await fsp.mkdir(src, { recursive: true });
    await fsp.writeFile(path.join(src, 'a.txt'), 'alpha');
    const v = core.validateProfile({ name: 'Caps', sources: [src], destination: dest,
      excludes: core.DEFAULT_EXCLUDES }, []);
    assert.equal(v.ok, true, v.errors.join(' '));
    const plan = await engine.planBackup(v.profile, {});
    plan.skipped = Array.from({ length: 5001 }, (_, i) => ({ rel: `skip${i}`, reason: 'test' }));
    const result = await engine.executeBackup(v.profile, plan, {});
    assert.equal(result.skippedTruncated, true);
    assert.equal(result.skippedTotal, 5001);
    const manifest = JSON.parse(await fsp.readFile(
      path.join(result.path, 'backupforge-manifest.json'), 'utf8'));
    assert.equal(manifest.skipped.length, 5000);
    assert.equal(manifest.skippedTruncated, true);
    assert.equal(manifest.skippedTotal, 5001);
  } finally { await fsp.rm(rootDir, { recursive: true, force: true }); }
});

test('job claims + cap flags (static): main claims before consuming plan tokens', () => {
  const main = read('main.js'), app = read('app.js');
  for (const handler of ['bf:run-backup', 'bf:run-restore']) {
    const body = main.slice(main.indexOf(`handle('${handler}'`));
    assert.ok(body.indexOf('jobClaim.claimOrThrow') < body.indexOf('takePlan('),
      `${handler}: busy refusal cannot consume the preview token`);
    assert.match(body.slice(0, 3000), /finally \{ jobs\.delete\(jobId\); releaseLock\(\); jobClaim\.release\(claim\); \}/,
      `${handler}: claim and cross-process lock released on completion/failure/cancel`);
  }
  for (const kind of ['profile save', 'profile delete', 'backup preview', 'verification',
    'restore preview', 'snapshot prune'])
    assert.ok(main.includes(`jobClaim.run('${kind}'`), `${kind} refused while a job runs`);
  for (const flag of ['addedTruncated', 'changedTruncated', 'removedTruncated',
    'skippedTruncated', 'blockedTruncated', 'createTruncated', 'overwriteTruncated',
    'historyTruncated'])
    assert.match(main, new RegExp(flag), `main returns ${flag}`);
  assert.match(app, /list capped at/, 'UI shows truncation notices');
  assert.match(app, /and \$\{r\.mismatches\.length \+ r\.missing\.length - 8\} more \(list truncated\)/);
  const pkg = JSON.parse(read('package.json'));
  assert.ok(pkg.build.files.includes('job-claim.js'), 'job-claim.js is packaged');
});

test('quit cleanup (static): back-law tree kill reaches setsid escapees', () => {
  assert.match(read('run-child.js'), /child\._arjKillTree = signal => killChildTree\(child, signal\)/);
  assert.match(read('back-law.js'), /child\._arjKillTree\(signal\)/);
  assert.match(read('engine.js'), /r\.truncated/, 'hasher truncation falls back, never silent');
});
