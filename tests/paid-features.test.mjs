import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const core = require('../core.js');
const engine = require('../engine.js');
const PASS = 'correct horse battery staple';

async function fixture(extra = {}) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'bf-paid-'));
  const src = path.join(root, 'Docs'), dest = path.join(root, 'Disk');
  await fsp.mkdir(path.join(src, 'sub', 'deep'), { recursive: true });
  await fsp.mkdir(path.join(src, 'empty-dir'), { recursive: true });
  await fsp.mkdir(dest, { recursive: true });
  await fsp.writeFile(path.join(src, 'report.pdf'), 'PDF-CONTENT');
  await fsp.writeFile(path.join(src, 'notes.txt'), 'hello notes');
  await fsp.writeFile(path.join(src, 'empty.txt'), '');
  await fsp.writeFile(path.join(src, 'sub', 'photo.bin'), Buffer.from([0, 1, 2, 250, 255]));
  await fsp.writeFile(path.join(src, 'sub', 'deep', 'report-final.pdf'), 'FINAL');
  const v = core.validateProfile({ name: 'Paid', sources: [src], destination: dest, ...extra }, []);
  assert.equal(v.ok, true, v.errors.join(' '));
  return { root, src, dest, profile: v.profile };
}
async function backup(profile, opts = {}) {
  const plan = await engine.planBackup(profile, opts);
  return { plan, result: await engine.executeBackup(profile, plan, opts) };
}
async function walkNames(dir, base = dir, out = []) {
  for (const e of await fsp.readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    out.push(path.relative(base, full));
    if (e.isDirectory()) await walkNames(full, base, out);
  }
  return out;
}

/* ---------- core: validation honesty ---------- */
test('validation: encryption+schedule refused, retention caps not clamped', () => {
  const base = { name: 'x', sources: ['/a'], destination: '/b' };
  assert.equal(core.validateProfile({ ...base, encryption: { enabled: true }, schedule: { frequency: 'daily' } }, []).ok, false);
  assert.equal(core.validateProfile({ ...base, encryption: { enabled: 'yes' } }, []).ok, false);
  assert.equal(core.validateProfile({ ...base, retention: { keepLast: 0 } }, []).ok, false);
  assert.equal(core.validateProfile({ ...base, retention: { keepDaily: 9999 } }, []).ok, false);
  assert.equal(core.validateProfile({ ...base, retention: { keepWeekly: 1.5 } }, []).ok, false);
  assert.equal(core.validateProfile({ ...base, retention: { autoApply: 'yes' } }, []).ok, false);
  const ok = core.validateProfile({ ...base, encryption: { enabled: true } }, []);
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.profile.retention, { keepLast: 10, keepDaily: 7, keepWeekly: 4, keepMonthly: 6, autoApply: false });
  // Legacy profiles (no new fields) load with safe defaults.
  const legacy = core.validateProfile(base, []);
  assert.equal(legacy.profile.encryption.enabled, false);
  assert.equal(legacy.profile.retention.autoApply, false);
});

/* ---------- core: retention GFS ---------- */
test('retention: newest always kept, daily/weekly/monthly buckets, reasons', () => {
  const snaps = [
    '2026-12-27_100000', '2026-12-27_090000', '2026-12-26_100000',
    '2026-12-20_100000', '2026-12-01_100000', '2026-11-15_100000',
    '2026-10-15_100000', '2026-09-15_100000',
  ].map(name => ({ name }));
  const r = core.retentionPlan(snaps, { keepLast: 1, keepDaily: 2, keepWeekly: 2, keepMonthly: 3 });
  assert.equal(r.ok, true);
  const keep = r.keep.map(k => k.name);
  assert.ok(keep.includes('2026-12-27_100000'), 'newest');
  assert.ok(keep.includes('2026-12-26_100000'), 'daily');
  assert.ok(keep.includes('2026-11-15_100000'), 'monthly');
  assert.ok(r.prune.includes('2026-09-15_100000'));
  assert.ok(!r.prune.includes('2026-12-27_100000'));
  assert.ok(r.keep.every(k => k.reasons.length >= 1));
  assert.equal(keep.length + r.prune.length, snaps.length);
});
test('retention: zero buckets still keep newest; invalid policy errors; empty ok', () => {
  const snaps = [{ name: '2026-12-27_100000' }, { name: '2026-12-01_100000' }];
  const r = core.retentionPlan(snaps, { keepLast: 1, keepDaily: 0, keepWeekly: 0, keepMonthly: 0 });
  assert.deepEqual(r.keep.map(k => k.name), ['2026-12-27_100000']);
  assert.deepEqual(r.prune, ['2026-12-01_100000']);
  assert.equal(core.retentionPlan(snaps, { keepLast: 0, keepDaily: 0, keepWeekly: 0, keepMonthly: 0 }).ok, false);
  assert.deepEqual(core.retentionPlan([], { keepLast: 1, keepDaily: 1, keepWeekly: 1, keepMonthly: 1 }).prune, []);
  // Hostile names are ignored, never pruned by policy.
  const hostile = core.retentionPlan([{ name: '../etc' }, ...snaps],
    { keepLast: 1, keepDaily: 0, keepWeekly: 0, keepMonthly: 0 });
  assert.ok(!hostile.prune.includes('../etc'));
});

/* ---------- core: select + search ---------- */
const FILES = [
  { rel: 'Docs/report.pdf', size: 3 }, { rel: 'Docs/sub/photo.bin', size: 5 },
  { rel: 'Docs/sub/deep/report-final.pdf', size: 5 }, { rel: 'Docs/notes.txt', size: 11 },
];
test('selectFiles: exact, folder prefix, glob, empty=all, traversal refused', () => {
  assert.equal(core.selectFiles(FILES, []).selected.length, 4);
  assert.deepEqual(core.selectFiles(FILES, ['Docs/report.pdf']).selected.map(f => f.rel), ['Docs/report.pdf']);
  assert.equal(core.selectFiles(FILES, ['Docs/sub']).selected.length, 2);
  assert.equal(core.selectFiles(FILES, ['*.pdf']).selected.length, 2);
  assert.equal(core.selectFiles(FILES, ['Docs/**/*.pdf']).selected.length, 2);
  assert.equal(core.selectFiles(FILES, ['../etc/passwd']).ok, false);
  assert.equal(core.selectFiles(FILES, ['/etc/passwd']).ok, false);
  assert.equal(core.selectFiles(FILES, Array(201).fill('x')).ok, false);
  assert.equal(core.selectFiles(FILES, ['nope-nothing']).selected.length, 0);
});
test('searchFiles: all tokens, case-insensitive, honest cap', () => {
  assert.equal(core.searchFiles(FILES, 'REPORT pdf').total, 2);
  assert.equal(core.searchFiles(FILES, 'report final').total, 1);
  assert.equal(core.searchFiles(FILES, '').ok, false);
  const many = Array.from({ length: 600 }, (_, i) => ({ rel: `Docs/f${i}.txt`, size: 1 }));
  const r = core.searchFiles(many, 'txt', 500);
  assert.equal(r.total, 600); assert.equal(r.results.length, 500); assert.equal(r.truncated, true);
});
test('sanitizeManifest: blob path traversal rejected', () => {
  const m = core.sanitizeManifest({ files: [
    { rel: 'a.txt', size: 1, hash: 'a'.repeat(64), blob: 'data/../../etc/passwd' },
    { rel: 'b.txt', size: 1, hash: 'b'.repeat(64), blob: `data/${'c'.repeat(64)}.bfenc` },
  ] });
  assert.equal(m.ok, false);
  assert.deepEqual(m.files.map(f => f.rel), ['b.txt']);
});

/* ---------- encrypted snapshots end to end ---------- */
test('encrypted backup hides names/content, verify+restore round-trip', async () => {
  const { root, profile } = await fixture({ encryption: { enabled: true } });
  const { plan, result } = await backup(profile, { passphrase: PASS });
  assert.equal(plan.encrypted, true);
  assert.equal(plan.bytesToCopy, plan.bytesTotal, 'honest full-write preview');
  assert.equal(result.encrypted, true);
  assert.equal(result.verify.ok, true);
  const snapDir = result.path;
  const names = await walkNames(snapDir);
  assert.ok(!names.some(n => n.includes('report') || n.includes('Docs') || n.includes('notes')),
    `names leaked: ${names.join(',')}`);
  const manifestText = await fsp.readFile(path.join(snapDir, 'backupforge-manifest.json'), 'utf8');
  assert.ok(!manifestText.includes('report.pdf') && !manifestText.includes(PASS));
  for (const n of names.filter(n => n.endsWith('.bfenc'))) {
    const body = await fsp.readFile(path.join(snapDir, n));
    assert.ok(!body.includes(Buffer.from('PDF-CONTENT')) && !body.includes(Buffer.from('hello notes')));
  }
  const listed = await engine.listSnapshots(profile);
  assert.equal(listed[0].encrypted, true);
  assert.equal(listed[0].fileCount, 5);
  assert.ok(listed[0].totalBytes > 0);
  const v = await engine.verifySnapshot(profile, result.snapshot, { passphrase: PASS });
  assert.equal(v.ok, true); assert.equal(v.checked, 5);
  const out = path.join(root, 'restored');
  const rp = await engine.planRestore(profile, result.snapshot, out, { passphrase: PASS });
  const rr = await engine.executeRestore(profile, rp, {});
  assert.equal(rr.written, 5); assert.equal(rr.failures.length, 0);
  assert.equal(await fsp.readFile(path.join(out, 'Docs', 'report.pdf'), 'utf8'), 'PDF-CONTENT');
  assert.deepEqual([...await fsp.readFile(path.join(out, 'Docs', 'sub', 'photo.bin'))], [0, 1, 2, 250, 255]);
  assert.equal(await fsp.readFile(path.join(out, 'Docs', 'empty.txt'), 'utf8'), '');
  assert.ok(fs.existsSync(path.join(out, 'Docs', 'empty-dir')), 'empty folder recreated');
});
test('encrypted: wrong/short/missing passphrase refused, never fake success', async () => {
  const { root, profile } = await fixture({ encryption: { enabled: true } });
  await assert.rejects(engine.planBackup(profile, { passphrase: 'short' }), /at least 12/);
  await assert.rejects(engine.planBackup(profile, {}), /passphrase/);
  const { result } = await backup(profile, { passphrase: PASS });
  await assert.rejects(engine.verifySnapshot(profile, result.snapshot, { passphrase: 'wrong wrong wrong' }), /Wrong passphrase/);
  await assert.rejects(engine.verifySnapshot(profile, result.snapshot, {}), /passphrase/);
  await assert.rejects(
    engine.planRestore(profile, result.snapshot, path.join(root, 'x'), { passphrase: 'wrong wrong wrong' }),
    /Wrong passphrase/);
  // Next backup preview with wrong passphrase refuses instead of misclassifying.
  await assert.rejects(engine.planBackup(profile, { passphrase: 'wrong wrong wrong' }), /Wrong passphrase/);
});
test('encrypted: tampered blob and tampered manifest are detected', async () => {
  const { profile } = await fixture({ encryption: { enabled: true } });
  const { result } = await backup(profile, { passphrase: PASS });
  const dataDir = path.join(result.path, 'data');
  const blob = (await fsp.readdir(dataDir))[0];
  const blobPath = path.join(dataDir, blob);
  const body = await fsp.readFile(blobPath);
  body[body.length - 20] ^= 0xff;
  await fsp.writeFile(blobPath, body);
  const v = await engine.verifySnapshot(profile, result.snapshot, { passphrase: PASS });
  assert.equal(v.ok, false);
  assert.equal(v.mismatches.length, 1);
  // Tamper with the encrypted manifest envelope.
  const { profile: p2 } = await fixture({ encryption: { enabled: true } });
  const b2 = await backup(p2, { passphrase: PASS });
  const mPath = path.join(b2.result.path, 'backupforge-manifest.json');
  const env = JSON.parse(await fsp.readFile(mPath, 'utf8'));
  env.manifestCipher.data = Buffer.from('tampered-ciphertext').toString('base64');
  await fsp.writeFile(mPath, JSON.stringify(env));
  await assert.rejects(engine.verifySnapshot(p2, b2.result.snapshot, { passphrase: PASS }), /Wrong passphrase|tampered/);
});
test('encrypted incremental classification still hash-true', async () => {
  const { src, profile } = await fixture({ encryption: { enabled: true } });
  await backup(profile, { passphrase: PASS });
  await fsp.writeFile(path.join(src, 'notes.txt'), 'changed notes');
  const plan = await engine.planBackup(profile, { passphrase: PASS });
  assert.equal(plan.changed.length, 1);
  assert.equal(plan.unchanged.length, 4);
  assert.equal(plan.bytesToCopy, plan.bytesTotal);
});
test('encrypted cancel leaves no snapshot and no partial', async () => {
  const { dest, profile } = await fixture({ encryption: { enabled: true } });
  const plan = await engine.planBackup(profile, { passphrase: PASS });
  await assert.rejects(
    engine.executeBackup(profile, plan, { isCancelled: () => true }), /cancelled/i);
  assert.deepEqual(await engine.listSnapshots(profile), []);
  assert.deepEqual(await engine.listPartials(profile), []);
  assert.ok(fs.existsSync(dest));
});

/* ---------- selective restore + search over engine ---------- */
test('selective restore plain: folder, glob, no-match refused', async () => {
  const { root, profile } = await fixture();
  const { result } = await backup(profile);
  const out = path.join(root, 'sel');
  const rp = await engine.planRestore(profile, result.snapshot, out, { select: ['Docs/sub'] });
  assert.equal(rp.selectedCount, 2); assert.equal(rp.totalFiles, 5);
  const rr = await engine.executeRestore(profile, rp, {});
  assert.equal(rr.written, 2);
  assert.ok(fs.existsSync(path.join(out, 'Docs', 'sub', 'photo.bin')));
  assert.ok(!fs.existsSync(path.join(out, 'Docs', 'report.pdf')), 'unselected file not restored');
  const out2 = path.join(root, 'sel2');
  const rp2 = await engine.planRestore(profile, result.snapshot, out2, { select: ['*.pdf'] });
  assert.equal(rp2.selectedCount, 2);
  await assert.rejects(
    engine.planRestore(profile, result.snapshot, path.join(root, 'sel3'), { select: ['nothing-here'] }),
    /matches no file/);
  await assert.rejects(
    engine.planRestore(profile, result.snapshot, path.join(root, 'sel4'), { select: ['../evil'] }),
    /Unsafe selection/);
});
test('selective restore encrypted single file', async () => {
  const { root, profile } = await fixture({ encryption: { enabled: true } });
  const { result } = await backup(profile, { passphrase: PASS });
  const out = path.join(root, 'one');
  const rp = await engine.planRestore(profile, result.snapshot, out,
    { passphrase: PASS, select: ['Docs/notes.txt'] });
  assert.equal(rp.selectedCount, 1);
  const rr = await engine.executeRestore(profile, rp, {});
  assert.equal(rr.written, 1);
  assert.equal(await fsp.readFile(path.join(out, 'Docs', 'notes.txt'), 'utf8'), 'hello notes');
  assert.ok(!fs.existsSync(path.join(out, 'Docs', 'report.pdf')));
});
test('search across snapshots: plain, locked encrypted, corrupt counted', async () => {
  const { src, profile } = await fixture();
  await backup(profile);
  await fsp.writeFile(path.join(src, 'report-2027.pdf'), 'next');
  const second = await backup(profile);
  let r = await engine.searchSnapshots(profile, 'report pdf');
  assert.equal(r.totalMatches, 5);
  assert.equal(r.searchedSnapshots, 2);
  assert.equal(r.lockedSnapshots, 0);
  // Corrupt one manifest: counted, not silently zero.
  await fsp.writeFile(path.join(second.result.path, 'backupforge-manifest.json'), '{broken');
  r = await engine.searchSnapshots(profile, 'report');
  assert.equal(r.corruptSnapshots, 1);
  assert.ok(r.totalMatches >= 2);
  await assert.rejects(engine.searchSnapshots(profile, '  '), /search/i);

  const enc = await fixture({ encryption: { enabled: true } });
  await backup(enc.profile, { passphrase: PASS });
  r = await engine.searchSnapshots(enc.profile, 'report');
  assert.equal(r.lockedSnapshots, 1);
  assert.equal(r.totalMatches, 0);
  assert.equal(r.searchedSnapshots, 0);
  r = await engine.searchSnapshots(enc.profile, 'report', { passphrase: 'wrong wrong wrong' });
  assert.equal(r.lockedSnapshots, 1);
  r = await engine.searchSnapshots(enc.profile, 'report pdf', { passphrase: PASS });
  assert.equal(r.totalMatches, 2);
  assert.equal(r.results[0].encrypted, true);
});

/* ---------- retention over engine ---------- */
test('retention preview + confirmed prune keeps newest, deletes listed only', async () => {
  const { profile } = await fixture({
    retention: { keepLast: 1, keepDaily: 0, keepWeekly: 0, keepMonthly: 0, autoApply: false },
  });
  const names = [];
  for (let i = 0; i < 3; i++) {
    const { result } = await backup(profile);
    names.push(result.snapshot);
  }
  const preview = await engine.retentionPreview(profile);
  assert.equal(preview.totalSnapshots, 3);
  assert.deepEqual(preview.keep.map(k => k.name), [names[2]]);
  assert.deepEqual([...preview.prune].sort(), [names[0], names[1]].sort());
  // Preview alone deletes nothing.
  assert.equal((await engine.listSnapshots(profile)).length, 3);
  const pruned = await engine.pruneSnapshots(profile, preview.prune);
  assert.equal(pruned.removed.length, 2);
  const left = await engine.listSnapshots(profile);
  assert.deepEqual(left.map(s => s.name), [names[2]]);
  const v = await engine.verifySnapshot(profile, names[2]);
  assert.equal(v.ok, true);
});

/* ---------- source-level guards ---------- */
test('UI/docs: features wired, no placeholders, icons preserved, zero By label', async () => {
  const read = f => fs.readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname), '..', f), 'utf8');
  const app = read('app.js'), main = read('main.js'), preload = read('preload.js');
  const guide = read('GUIDE.md') + read('guide.js'), readme = read('README.md');
  for (const needle of ['pfEncrypt', 'pfRetLast', 'searchBtn', 'retentionBtn', 'restoreSelect', 'backupPass', 'snapPass'])
    assert.ok(app.includes(needle), `app.js missing ${needle}`);
  for (const needle of ['bf:search-snapshots', 'bf:retention-preview', 'applyRetentionAuto'])
    assert.ok(main.includes(needle), `main.js missing ${needle}`);
  assert.ok(preload.includes('searchSnapshots') && preload.includes('retentionPreview'));
  assert.ok(!app.includes('Encrypted snapshots with a passphrase you control</li>'),
    'encryption must not be listed as planned Pro');
  assert.ok(guide.includes('Encrypted snapshots are free'));
  assert.ok(guide.includes('Selective restore'));
  assert.ok(readme.includes('Version 1.0.6'));
  const index = read('index.html');
  assert.ok(index.includes('arj-links') && index.includes('© A.R.J'), 'A.R.J icons/copyright preserved');
  for (const f of ['app.js', 'main.js', 'core.js', 'engine.js', 'index.html', 'GUIDE.md', 'README.md'])
    assert.ok(!read(f).includes('By A.R.J'), `${f} contains By label`);
  // Passphrase never written by main/engine persistence paths.
  assert.ok(!main.includes('logHistory') || !/logHistory\([^)]*passphrase/.test(main));
});

test('transition encrypted -> plain and plain -> encrypted both work', async () => {
  const { root, profile } = await fixture({ encryption: { enabled: true } });
  await backup(profile, { passphrase: PASS });
  const plain = { ...profile, encryption: { enabled: false } };
  // Previous encrypted snapshot needs the passphrase even for a plain backup.
  await assert.rejects(engine.planBackup(plain, {}), /passphrase/);
  const b = await backup(plain, { passphrase: PASS });
  assert.equal(b.result.encrypted, undefined);
  const v = await engine.verifySnapshot(plain, b.result.snapshot);
  assert.equal(v.ok, true);
  const out = path.join(root, 'plain-out');
  const rp = await engine.planRestore(plain, b.result.snapshot, out, {});
  assert.equal((await engine.executeRestore(plain, rp, {})).written, 5);
  // And back to encrypted from a plain previous snapshot.
  const b2 = await backup(profile, { passphrase: PASS });
  assert.equal(b2.result.encrypted, true);
  assert.equal((await engine.verifySnapshot(profile, b2.result.snapshot, { passphrase: PASS })).ok, true);
});
test('search token cap is explicit, not silent', () => {
  assert.equal(core.searchFiles(FILES, Array(21).fill('x').join(' ')).ok, false);
});
