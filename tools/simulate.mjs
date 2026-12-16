/* BackupForge realistic usage simulation by A.R.J.
   End-to-end user journeys against the real engine with large/binary/unicode
   fixtures: profile, dry-run, backup, modify/delete, incremental, verify,
   restore preview + restore, cancel, read-only destination, hostile paths.
   Prints timings/memory and a PASS/FAIL summary; exits non-zero on failure. */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execSync } from 'node:child_process';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const core = require('../core.js');
const engine = require('../engine.js');
const HELPER = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'bin', 'backupforge-hash');
const OPTS = { helperPath: HELPER };

const results = [];
function check(name, cond, detail = '') {
  results.push({ name, pass: !!cond, detail });
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
  if (!cond) process.exitCode = 1;
}
async function timed(label, fn) {
  const t = Date.now();
  const r = await fn();
  const ms = Date.now() - t;
  console.log(`      ${label}: ${ms} ms, rss ${Math.round(process.memoryUsage().rss / 1048576)} MB`);
  return { r, ms };
}
function zombies() {
  try {
    const out = execSync(`ps -o stat= --ppid ${process.pid} 2>/dev/null || true`, { encoding: 'utf8' });
    return out.split('\n').filter(s => s.includes('Z')).length;
  } catch { return 0; }
}

// /tmp may be a small tmpfs; the simulation needs real disk headroom.
const simBase = path.join(path.dirname(new URL(import.meta.url).pathname), '..', '.sim-tmp');
await fsp.mkdir(simBase, { recursive: true });
const root = await fsp.mkdtemp(path.join(simBase, 'bf-sim-'));
console.log(`Simulation root: ${root}`);
const home = path.join(root, 'home');
const docs = path.join(home, 'Documents');
const pics = path.join(home, 'Pictures');
const disk = path.join(root, 'ExternalDisk');

/* ---- Journey 1: build a realistic home ---- */
await timed('create fixture (2500 files, ~120 MB, unicode, binary)', async () => {
  for (let d = 0; d < 25; d++) {
    await fsp.mkdir(path.join(docs, `Project ${d}`, 'src'), { recursive: true });
    for (let i = 0; i < 80; i++)
      await fsp.writeFile(path.join(docs, `Project ${d}`, 'src', `module-${i}.js`),
        `// module ${d}/${i}\n` + 'export const x = 1;\n'.repeat(120));
    await fsp.writeFile(path.join(docs, `Project ${d}`, 'README-notes.md'), '# Notes\n'.repeat(400));
  }
  await fsp.mkdir(path.join(pics, '2026 — سفر'), { recursive: true });
  for (let i = 0; i < 120; i++)
    await fsp.writeFile(path.join(pics, '2026 — سفر', `IMG_${1000 + i}.jpg`), crypto.randomBytes(300_000));
  await fsp.writeFile(path.join(docs, 'big-video-export.mp4'), crypto.randomBytes(48 * 1024 * 1024));
  await fsp.mkdir(path.join(docs, 'node_modules', 'junk'), { recursive: true });
  await fsp.writeFile(path.join(docs, 'node_modules', 'junk', 'index.js'), 'junk');
  await fsp.mkdir(path.join(home, '.cache'), { recursive: true });
  await fsp.writeFile(path.join(home, '.cache', 'cache.bin'), crypto.randomBytes(2_000_000));
  await fsp.symlink('/etc/passwd', path.join(docs, 'passwd-link'));
  await fsp.symlink(path.join(docs, 'Project 0'), path.join(docs, 'project-link'));
  await fsp.writeFile(path.join(docs, 'empty.txt'), '');
  await fsp.writeFile(path.join(docs, 'name with spaces & (parens).txt'), 'spaces');
});

const v = core.validateProfile({
  name: 'Home Backup', sources: [docs, pics], destination: disk,
  excludes: core.DEFAULT_EXCLUDES,
  schedule: { frequency: 'daily', time: '20:00', weekday: 0 },
}, []);
check('profile validates', v.ok, v.errors.join(' '));
const profile = v.profile;

/* ---- Journey 2: dry-run, then backup ---- */
const { r: plan1 } = await timed('dry-run preview #1', () => engine.planBackup(profile, OPTS));
check('preview finds expected files', plan1.added.length === 25 * 81 + 120 + 3, `${plan1.added.length} added`);
check('preview skips symlinks and excludes', plan1.skipped.some(s => s.reason.includes('Symbolic')) &&
  plan1.skipped.some(s => s.reason.includes('Excluded')), `${plan1.skipped.length} skipped`);
check('preview writes nothing', !fs.existsSync(engine.profileDir(profile)));
const { r: run1 } = await timed('backup #1 (full)', () => engine.executeBackup(profile, plan1, OPTS));
check('backup #1 verified', run1.verify && run1.verify.ok, `${run1.fileCount} files, ${core.formatBytes(run1.bytesCopied)} copied`);
check('unicode file backed up', fs.existsSync(path.join(engine.profileDir(profile), run1.snapshot, 'Pictures', '2026 — سفر', 'IMG_1000.jpg')));
check('symlink target not copied', !fs.existsSync(path.join(engine.profileDir(profile), run1.snapshot, 'Documents', 'passwd-link')));

/* ---- Journey 3: modify/delete/add, incremental ---- */
await new Promise(r => setTimeout(r, 1100)); // distinct snapshot second
for (let i = 0; i < 50; i++)
  await fsp.appendFile(path.join(docs, `Project ${i % 25}`, 'src', `module-${i}.js`), '// edited\n');
for (let i = 0; i < 20; i++) await fsp.rm(path.join(pics, '2026 — سفر', `IMG_${1000 + i}.jpg`));
await fsp.writeFile(path.join(docs, 'new-contract.pdf'), crypto.randomBytes(1_500_000));
const { r: plan2 } = await timed('dry-run preview #2 (incremental)', () => engine.planBackup(profile, OPTS));
check('incremental classification', plan2.changed.length === 50 && plan2.added.length === 1 &&
  plan2.removedSinceLast.length === 20,
  `changed ${plan2.changed.length}, added ${plan2.added.length}, removed ${plan2.removedSinceLast.length}, unchanged ${plan2.unchanged.length}`);
check('incremental copies little', plan2.bytesToCopy < plan2.bytesTotal * 0.1,
  `${core.formatBytes(plan2.bytesToCopy)} of ${core.formatBytes(plan2.bytesTotal)}`);
const { r: run2 } = await timed('backup #2 (incremental, hardlinks)', () => engine.executeBackup(profile, plan2, OPTS));
check('unchanged files hardlinked', run2.linked > 2000, `${run2.linked} linked, ${run2.copied} copied`);
check('deleted photo still in snapshot #1',
  fs.existsSync(path.join(engine.profileDir(profile), run1.snapshot, 'Pictures', '2026 — سفر', 'IMG_1000.jpg')));

/* ---- Journey 4: verify + tamper ---- */
const { r: ver } = await timed('verify snapshot #2', () => engine.verifySnapshot(profile, run2.snapshot, OPTS));
check('verify passes', ver.ok, `${ver.checked} files, engine ${ver.hashEngine}`);
const tamper = path.join(engine.profileDir(profile), run2.snapshot, 'Documents', 'new-contract.pdf');
const orig = await fsp.readFile(tamper);
const corrupted = Buffer.from(orig); corrupted[10] ^= 0xff;
// Break the hardlink situation first: this file is unique to snapshot 2.
await fsp.writeFile(tamper, corrupted);
const ver2 = await engine.verifySnapshot(profile, run2.snapshot, OPTS);
check('tamper detected by hash', !ver2.ok && ver2.mismatches.includes('Documents/new-contract.pdf'));
await fsp.writeFile(tamper, orig);

/* ---- Journey 5: restore preview + restore after "disaster" ---- */
const disaster = path.join(root, 'RecoveredHome');
await fsp.mkdir(path.join(disaster, 'Documents'), { recursive: true });
await fsp.writeFile(path.join(disaster, 'Documents', 'new-contract.pdf'), 'wrong version');
await fsp.writeFile(path.join(disaster, 'do-not-delete.txt'), 'precious');
const { r: rp } = await timed('restore preview', () => engine.planRestore(profile, run2.snapshot, disaster, OPTS));
check('restore preview classification', rp.overwrite.length === 1 && rp.create.length === run2.fileCount - 1,
  `create ${rp.create.length}, overwrite ${rp.overwrite.length}, identical ${rp.identical.length}`);
const { r: rr } = await timed('restore execute', () => engine.executeRestore(profile, rp, OPTS));
check('restore written + verified', rr.written === rp.create.length + 1 && rr.mismatches.length === 0);
check('target extra file kept', (await fsp.readFile(path.join(disaster, 'do-not-delete.txt'), 'utf8')) === 'precious');
const restoredHash = crypto.createHash('sha256')
  .update(await fsp.readFile(path.join(disaster, 'Documents', 'big-video-export.mp4'))).digest('hex');
const sourceHash = crypto.createHash('sha256')
  .update(await fsp.readFile(path.join(docs, 'big-video-export.mp4'))).digest('hex');
check('48 MB binary restored byte-identical', restoredHash === sourceHash);

/* ---- Journey 6: cancel mid-backup ---- */
await new Promise(r => setTimeout(r, 1100));
for (let i = 0; i < 300; i++)
  await fsp.writeFile(path.join(docs, `bulk-${i}.bin`), crypto.randomBytes(200_000));
const plan3 = await engine.planBackup(profile, OPTS);
let progressCalls = 0;
let cancelled = false;
try {
  await engine.executeBackup(profile, plan3, {
    ...OPTS, onProgress: () => progressCalls++, isCancelled: () => progressCalls > 40,
  });
} catch (e) { cancelled = !!e.cancelled; }
check('cancel mid-backup reported', cancelled, `after ${progressCalls} files`);
const entries = await fsp.readdir(engine.profileDir(profile));
check('no partial snapshot left', !entries.some(e => e.startsWith('.partial-')), entries.join(', '));
check('previous snapshots untouched', entries.filter(e => core.SNAPSHOT_RE.test(e)).length === 2);

/* ---- Journey 7: unwritable + disk-full destinations ---- */
// Note: this simulation may run as root, where chmod read-only does not
// block writes, so unwritable is simulated with a file as a path component.
const blocker = path.join(root, 'blocker-file');
await fsp.writeFile(blocker, 'x');
const roProfile = core.validateProfile(
  { name: 'RO', sources: [pics], destination: path.join(blocker, 'disk'), excludes: [] }, []).profile;
let roFailed = false, roMessage = '';
try {
  const p = await engine.planBackup(roProfile, OPTS);
  await engine.executeBackup(roProfile, p, OPTS);
} catch (e) { roFailed = true; roMessage = e.message; }
check('unwritable destination fails cleanly', roFailed, roMessage.slice(0, 90));

// Real disk-full: 6 MB tmpfs destination, ~36 MB of photos to copy.
const tiny = path.join(root, 'TinyDisk');
await fsp.mkdir(tiny, { recursive: true });
let mounted = false;
try { execSync(`mount -t tmpfs -o size=6M tmpfs ${tiny}`); mounted = true; } catch {}
if (mounted) {
  const tinyProfile = core.validateProfile(
    { name: 'Tiny', sources: [pics], destination: tiny, excludes: [] }, []).profile;
  const tinyPlan = await engine.planBackup(tinyProfile, OPTS);
  check('disk-full warned in preview', tinyPlan.warnings.some(w => w.includes('free space')),
    tinyPlan.warnings.join(' ').slice(0, 110));
  let fullFailed = false, fullMessage = '';
  try { await engine.executeBackup(tinyProfile, tinyPlan, OPTS); }
  catch (e) { fullFailed = true; fullMessage = e.message; }
  const tinyEntries = await fsp.readdir(engine.profileDir(tinyProfile)).catch(() => []);
  check('disk-full backup fails without fake snapshot', fullFailed &&
    !tinyEntries.some(e => core.SNAPSHOT_RE.test(e)) &&
    !tinyEntries.some(e => e.startsWith('.partial-')),
    fullMessage.slice(0, 90));
  execSync(`umount ${tiny}`);
} else {
  console.log('SKIP  disk-full tmpfs journey (mount unavailable)');
}

/* ---- Journey 8: hostile inputs ---- */
const hostile = core.validateProfile(
  { name: '<img src=x onerror=alert(1)>', sources: ['/etc'], destination: '/etc/backup' }, []);
check('hostile layout refused (dest inside source)', !hostile.ok);
const snapDir = path.join(engine.profileDir(profile), run2.snapshot);
const mPath = path.join(snapDir, engine.MANIFEST);
const manifest = JSON.parse(await fsp.readFile(mPath, 'utf8'));
manifest.files.push({ rel: '../../evil.sh', size: 3, hash: 'a'.repeat(64) });
manifest.files.push({ rel: '/tmp/evil.sh', size: 3, hash: 'b'.repeat(64) });
await fsp.writeFile(mPath, JSON.stringify(manifest));
let restoreRefused = false;
try { await engine.planRestore(profile, run2.snapshot, path.join(root, 'T2'), OPTS); }
catch { restoreRefused = true; }
check('hostile manifest restore refused', restoreRefused && !fs.existsSync(path.join(root, 'evil.sh')));
manifest.files = manifest.files.filter(f => !f.rel.includes('evil'));
await fsp.writeFile(mPath, JSON.stringify(manifest));
const prune = await engine.pruneSnapshots(profile, ['../../home', run1.snapshot]);
check('prune refuses traversal, deletes only named snapshot',
  prune.refused.length === 1 && prune.removed.length === 1 && fs.existsSync(docs));

/* ---- Journey 9: symlink escape on restore ---- */
const escTarget = path.join(root, 'EscapeTarget');
await fsp.mkdir(escTarget, { recursive: true });
await fsp.symlink(path.join(root, 'outside'), path.join(escTarget, 'Documents'));
await fsp.mkdir(path.join(root, 'outside'), { recursive: true });
const rp2 = await engine.planRestore(profile, run2.snapshot, escTarget, OPTS);
const rr2 = await engine.executeRestore(profile, rp2, OPTS);
check('restore through symlinked folder refused',
  rr2.failures.length > 0 && (await fsp.readdir(path.join(root, 'outside'))).length === 0,
  `${rr2.failures.length} refused writes, outside folder empty`);

/* ---- Wrap up ---- */
await new Promise(r => setTimeout(r, 300));
check('no zombie child processes', zombies() === 0, `${zombies()} zombies`);
const passed = results.filter(r => r.pass).length;
console.log(`\nSimulation: ${passed}/${results.length} checks passed. Peak rss ${Math.round(process.memoryUsage().rss / 1048576)} MB.`);
await fsp.rm(root, { recursive: true, force: true });
