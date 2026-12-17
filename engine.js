'use strict';
/* BackupForge engine by A.R.J. Filesystem work only; all decisions that can be
   pure live in core.js. Safety rules enforced here:
   - Dry-run plan first; execution requires a fresh plan token.
   - Snapshots are written to a .partial folder and renamed when complete.
   - Unchanged files are hardlinked from the previous snapshot when possible.
   - Nothing is ever deleted except (a) a .partial folder this run created,
     (b) snapshots the user explicitly confirmed for pruning, after path checks.
   - Symlinks are never followed, in sources, snapshots, or restore targets.
   - Manifest paths are treated as untrusted (core.sanitizeManifest). */
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const { runChild, killChildTree } = require('./run-child');
const core = require('./core');

const MANIFEST = 'backupforge-manifest.json';
const MAX_FILES = 500_000;
const children = new Set();
function killChildren() { for (const c of children) killChildTree(c, 'SIGKILL'); children.clear(); }

async function exists(p) { try { await fsp.lstat(p); return true; } catch { return false; } }
/* Resolve symlinks in the existing part of a path (the tail may not exist
   yet), so overlap/containment checks see where writes would really go. */
async function realpathLoose(p) {
  let cur = path.resolve(p);
  const tail = [];
  for (;;) {
    try { return path.join(await fsp.realpath(cur), ...tail.reverse()); }
    catch {
      const parent = path.dirname(cur);
      if (parent === cur) return path.resolve(p);
      tail.push(path.basename(cur)); cur = parent;
    }
  }
}
async function assertNoRealOverlap(a, b, message) {
  const [ra, rb] = await Promise.all([realpathLoose(a), realpathLoose(b)]);
  if (core.isInside(ra, rb) || core.isInside(rb, ra)) throw new Error(message);
}
async function freeBytes(dir) {
  try { const s = await fsp.statfs(dir); return Number(s.bavail) * Number(s.bsize); }
  catch { return null; }
}

/* Walk one source tree. rel paths are prefixed with the source folder name so
   multiple sources never collide: <basename>/<inner path>. Duplicate basenames
   get a numeric suffix decided by the caller via prefixMap. */
async function scanSource(source, prefix, compiledExcludes, out, skipped) {
  const stack = [{ abs: source, rel: prefix }];
  while (stack.length) {
    const { abs, rel } = stack.pop();
    let entries;
    try { entries = await fsp.readdir(abs, { withFileTypes: true }); }
    catch (e) { skipped.push({ rel, reason: `Unreadable folder: ${e.code || e.message}` }); continue; }
    for (const ent of entries) {
      const childAbs = path.join(abs, ent.name);
      const childRel = `${rel}/${ent.name}`;
      if (core.isExcluded(childRel.slice(prefix.length + 1), compiledExcludes) ||
          core.isExcluded(ent.name, compiledExcludes)) {
        skipped.push({ rel: childRel, reason: 'Excluded by rule' });
        continue;
      }
      if (ent.isSymbolicLink()) { skipped.push({ rel: childRel, reason: 'Symbolic link (never followed)' }); continue; }
      if (ent.isDirectory()) { stack.push({ abs: childAbs, rel: childRel }); continue; }
      if (!ent.isFile()) { skipped.push({ rel: childRel, reason: 'Special file (not backed up)' }); continue; }
      out.push({ rel: childRel, abs: childAbs });
      if (out.length > MAX_FILES) throw new Error(`More than ${MAX_FILES} files; narrow the sources or add exclude rules.`);
    }
  }
}
function sourcePrefixes(sources) {
  const used = new Map(), map = new Map();
  for (const s of sources) {
    let base = path.basename(s) || 'root';
    base = base.replace(/[^A-Za-z0-9._-]+/g, '_') || 'folder';
    let name = base, n = 2;
    while (used.has(name)) name = `${base}-${n++}`;
    used.set(name, s); map.set(s, name);
  }
  return map;
}

function profileDir(profile) { return path.join(profile.destination, `BackupForge-${profile.id}`); }
async function listSnapshots(profile) {
  const dir = profileDir(profile);
  let names = [];
  try { names = await fsp.readdir(dir); } catch { return []; }
  const snaps = [];
  for (const name of names.sort()) {
    if (!core.SNAPSHOT_RE.test(name)) continue;
    const full = path.join(dir, name);
    try {
      const st = await fsp.lstat(full);
      if (!st.isDirectory() || st.isSymbolicLink()) continue;
      let meta = null;
      try { meta = JSON.parse(await fsp.readFile(path.join(full, MANIFEST), 'utf8')); } catch {}
      const clean = meta ? core.sanitizeManifest(meta) : { ok: false, files: [] };
      snaps.push({
        name, path: full,
        createdAt: meta && typeof meta.createdAt === 'string' ? meta.createdAt : null,
        fileCount: clean.files.length,
        totalBytes: clean.files.reduce((a, f) => a + f.size, 0),
        manifestOk: clean.ok, manifestTruncated: !!clean.truncated,
        manifestTotalFiles: clean.totalFiles || clean.files.length,
        verifiedAt: meta && typeof meta.verifiedAt === 'string' ? meta.verifiedAt : null,
      });
    } catch {}
  }
  return snaps.reverse(); // newest first (names sort chronologically)
}
async function readManifest(snapshotPath) {
  const raw = JSON.parse(await fsp.readFile(path.join(snapshotPath, MANIFEST), 'utf8'));
  const clean = core.sanitizeManifest(raw);
  return { raw, ...clean };
}

/* Hash many files. Prefer the Rust helper (measured faster, docs/RUST_ASSESSMENT.md);
   fall back to Node crypto with bounded concurrency. Returns Map abs->hash and
   a list of per-file errors. Never throws for individual files. */
async function hashFiles(absPaths, opts = {}) {
  const hashes = new Map(), errors = [];
  if (!absPaths.length) return { hashes, errors, engine: 'none' };
  const helper = opts.helperPath;
  if (helper && fs.existsSync(helper)) {
    try {
      const out = await runHelper(helper, absPaths, opts.timeoutMs || 30 * 60 * 1000);
      for (const line of out.split('\n')) {
        if (!line.trim()) continue;
        let o; try { o = JSON.parse(line); } catch { continue; }
        if (o.hash && /^[0-9a-f]{64}$/.test(o.hash)) hashes.set(o.path, o.hash);
        else errors.push({ path: o.path, error: o.error || 'hash failed' });
      }
      if (hashes.size + errors.length >= absPaths.length) return { hashes, errors, engine: 'rust' };
      // Incomplete output: fall through to Node for the missing files.
      const missing = absPaths.filter(p => !hashes.has(p) && !errors.some(e => e.path === p));
      const fb = await hashFilesNode(missing);
      for (const [k, v] of fb.hashes) hashes.set(k, v);
      errors.push(...fb.errors);
      return { hashes, errors, engine: 'rust+node-fallback' };
    } catch { /* helper failed entirely: Node fallback below */ }
  }
  const fb = await hashFilesNode(absPaths);
  return { ...fb, engine: 'node' };
}
async function runHelper(helper, absPaths, timeoutMs) {
  const r = await runChild(helper, [], { timeoutMs, children,
    maxOut: 512 * 1024 * 1024, maxErr: 100_000,
    stdinData: Buffer.from(absPaths.join('\0') + '\0', 'utf8') });
  if (r.truncated)
    throw new Error('Hasher output exceeded the size cap and was truncated; falling back to Node hashing.');
  if (r.code !== 0)
    throw new Error(`Hasher exited with code ${r.code}: ${r.err.slice(0, 300)}${r.errTruncated ? ' (error output truncated)' : ''}`);
  return r.out;
}
async function hashFilesNode(absPaths, concurrency = 8) {
  const hashes = new Map(), errors = [];
  let i = 0;
  async function worker() {
    while (i < absPaths.length) {
      const p = absPaths[i++];
      try {
        const st = await fsp.lstat(p);
        if (st.isSymbolicLink() || !st.isFile()) { errors.push({ path: p, error: 'not a regular file' }); continue; }
        const h = crypto.createHash('sha256');
        for await (const chunk of fs.createReadStream(p)) h.update(chunk);
        hashes.set(p, h.digest('hex'));
      } catch (e) { errors.push({ path: p, error: e.code || e.message }); }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, absPaths.length || 1) }, worker));
  return { hashes, errors };
}

/* Dry-run plan. Hashes source files whose size/mtime differ from the previous
   manifest (plus all files when there is no previous snapshot), so unchanged
   detection is hash-true, not mtime-only. */
async function planBackup(profile, opts = {}) {
  if (core.isForbiddenSystemPath(profile.destination))
    throw new Error('Destination cannot be inside /proc, /sys, or /dev.');
  for (const source of profile.sources) {
    if (core.isForbiddenSystemPath(source))
      throw new Error(`Source is a system pseudo-filesystem and cannot be backed up: ${source}`);
    // Lexical checks in validateProfile cannot see a destination that is
    // a symlink into a source (or the reverse); compare resolved paths.
    await assertNoRealOverlap(profile.destination, source,
      'Destination and source overlap after resolving symbolic links; choose separate folders.');
  }
  const compiled = core.compileExcludes(profile.excludes);
  const prefixes = sourcePrefixes(profile.sources);
  const scan = [], skipped = [];
  for (const source of profile.sources) {
    const st = await fsp.stat(source).catch(() => null);
    if (!st || !st.isDirectory()) throw new Error(`Source folder is not available: ${source}`);
    await scanSource(source, prefixes.get(source), compiled, scan, skipped);
  }
  // Stat all candidates with bounded concurrency (simulation showed the
  // sequential walk dominating preview time on thousands of files).
  const statted = [];
  await pool(scan, 32, async f => {
    try {
      const st = await fsp.stat(f.abs);
      statted.push({ ...f, size: st.size, mtimeMs: Math.round(st.mtimeMs) });
    } catch (e) { skipped.push({ rel: f.rel, reason: `Unreadable file: ${e.code || e.message}` }); }
  });
  scan.length = 0; scan.push(...statted);
  const snaps = await listSnapshots(profile);
  const prevSnap = snaps.find(s => s.manifestOk) || null;
  const prev = new Map();
  if (prevSnap) {
    const m = await readManifest(prevSnap.path);
    for (const f of m.files) prev.set(f.rel, f);
  }
  const needHash = scan.filter(f => {
    const p = prev.get(f.rel);
    return !p || p.size !== f.size || Math.round(p.mtimeMs) !== f.mtimeMs;
  });
  const { hashes, errors, engine } = await hashFiles(needHash.map(f => f.abs), opts);
  for (const f of needHash) if (hashes.has(f.abs)) f.hash = hashes.get(f.abs);
  for (const f of scan) {
    const p = prev.get(f.rel);
    if (!f.hash && p && p.size === f.size && Math.round(p.mtimeMs) === f.mtimeMs) f.hash = p.hash;
  }
  const hashErrors = errors.map(e => ({ rel: (scan.find(f => f.abs === e.path) || {}).rel || e.path, reason: `Could not hash: ${e.error}` }));
  const hashable = scan.filter(f => f.hash);
  const cls = core.classify(hashable, prev);
  const destFree = await freeBytes(profile.destination).catch(() => null);
  const warnings = [];
  if (compiled.truncated)
    warnings.push(`Exclude list truncated: ${compiled.total} patterns given, only the first ${core.MAX_EXCLUDES} were applied.`);
  if (destFree !== null && cls.bytesToCopy > destFree)
    warnings.push(`Not enough free space at the destination: need about ${core.formatBytes(cls.bytesToCopy)}, free ${core.formatBytes(destFree)}.`);
  const home = require('os').homedir();
  if (core.isInside(profile.destination, home) && profile.sources.some(s => core.isInside(s, home)))
    warnings.push('Destination appears to be on the same disk as your files. A backup on the same disk does not protect against disk failure; consider an external drive as well (3-2-1 rule).');
  return {
    profileId: profile.id, createdAt: new Date().toISOString(),
    previousSnapshot: prevSnap ? prevSnap.name : null,
    scan: hashable, skipped: [...skipped, ...hashErrors],
    added: cls.added, changed: cls.changed, unchanged: cls.unchanged,
    removedSinceLast: cls.removedSinceLast,
    bytesToCopy: cls.bytesToCopy, bytesTotal: cls.bytesTotal,
    destFreeBytes: destFree, warnings, hashEngine: engine,
  };
}

async function copyFileAtomic(src, dest) {
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  // Unique temp name per copy: concurrent operations can never overwrite
  // each other's pending file.
  const tmp = `${dest}.bf-tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  try {
    await fsp.copyFile(src, tmp, fs.constants.COPYFILE_EXCL);
    await fsp.rename(tmp, dest);
  } catch (e) { await fsp.rm(tmp, { force: true }).catch(() => {}); throw e; }
}

async function pool(items, concurrency, worker) {
  let i = 0;
  async function run() { while (i < items.length) await worker(items[i++]); }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length || 1) }, run));
}

/* Execute a plan produced by planBackup. Caller (main) enforces plan freshness
   and user confirmation. onProgress(done, total, rel) is optional. */
async function executeBackup(profile, plan, opts = {}) {
  const base = profileDir(profile);
  await fsp.mkdir(base, { recursive: true });
  for (const source of profile.sources)
    await assertNoRealOverlap(base, source,
      'Destination and source overlap after resolving symbolic links; backup refused.');
  // Claim a brand-new .partial folder. A .partial left by a crashed or
  // concurrent run is a pending recovery record: never reuse, overwrite,
  // or delete it; pick the next free snapshot name instead.
  let name = null, partial = null, finalDir = null;
  for (let n = 1; n < 1000 && !partial; n++) {
    const candidate = n === 1 ? core.snapshotName(new Date())
      : `${core.snapshotName(new Date())}-${n}`;
    if (await exists(path.join(base, candidate))) continue;
    try {
      await fsp.mkdir(path.join(base, `.partial-${candidate}`)); // exclusive
      name = candidate;
      partial = path.join(base, `.partial-${candidate}`);
      finalDir = path.join(base, candidate);
    } catch (e) { if (e.code !== 'EEXIST') throw e; }
  }
  if (!partial) throw new Error('Could not claim a fresh snapshot folder; too many pending partial snapshots.');
  const prevDir = plan.previousSnapshot ? path.join(base, plan.previousSnapshot) : null;
  const toCopy = [...plan.added, ...plan.changed];
  const total = plan.scan.length;
  let done = 0, linked = 0, copied = 0;
  const failures = [];
  try {
    const checkCancel = () => {
      if (opts.isCancelled && opts.isCancelled())
        throw Object.assign(new Error('Backup cancelled by user.'), { cancelled: true });
    };
    await pool(plan.unchanged, 8, async f => {
      checkCancel();
      const dest = path.join(partial, f.rel);
      await fsp.mkdir(path.dirname(dest), { recursive: true });
      let ok = false;
      if (prevDir) {
        try { await fsp.link(path.join(prevDir, f.rel), dest); ok = true; linked++; } catch {}
      }
      if (!ok) {
        try { await copyFileAtomic(f.abs, dest); copied++; }
        catch (e) { failures.push({ rel: f.rel, error: e.code || e.message }); }
      }
      if (opts.onProgress) opts.onProgress(++done, total, f.rel);
    });
    checkCancel();
    await pool(toCopy, 4, async f => {
      checkCancel();
      try { await copyFileAtomic(f.abs, path.join(partial, f.rel)); copied++; }
      catch (e) { failures.push({ rel: f.rel, error: e.code || e.message }); }
      if (opts.onProgress) opts.onProgress(++done, total, f.rel);
    });
    checkCancel();
    // A snapshot must be complete or absent: per-file copy failures (for
    // example disk-full) fail the whole backup instead of producing a
    // snapshot that silently misses files. Found by simulation.
    if (failures.length) {
      throw new Error(`Backup incomplete: ${failures.length} file(s) could not be copied ` +
        `(first: ${failures[0].rel}: ${failures[0].error}). No snapshot was kept; ` +
        'the previous snapshot is untouched. Free space or fix the destination and run again.');
    }
    const failedRels = new Set(failures.map(f => f.rel));
    const manifest = {
      app: 'BackupForge', version: 1, profileId: profile.id, profileName: profile.name,
      createdAt: new Date().toISOString(), previousSnapshot: plan.previousSnapshot,
      sources: profile.sources, excludes: profile.excludes,
      files: plan.scan.filter(f => !failedRels.has(f.rel))
        .map(f => ({ rel: f.rel, size: f.size, mtimeMs: f.mtimeMs, hash: f.hash }))
        .sort((a, b) => a.rel.localeCompare(b.rel)),
      skipped: plan.skipped.slice(0, 5000),
      skippedTotal: plan.skipped.length,
      skippedTruncated: plan.skipped.length > 5000,
      failures,
    };
    await fsp.writeFile(path.join(partial, MANIFEST), JSON.stringify(manifest, null, 1), 'utf8');
    let verify = null;
    if (profile.verifyAfterBackup) {
      verify = await verifySnapshotDir(partial, manifest.files, opts);
      if (!verify.ok) {
        throw new Error(`Post-backup verification failed for ${verify.mismatches.length + verify.missing.length} file(s). The incomplete snapshot was not kept.`);
      }
      manifest.verifiedAt = new Date().toISOString();
      await fsp.writeFile(path.join(partial, MANIFEST), JSON.stringify(manifest, null, 1), 'utf8');
    }
    await fsp.rename(partial, finalDir);
    return { snapshot: name, path: finalDir, copied, linked, failures, verify, fileCount: manifest.files.length, bytesTotal: plan.bytesTotal, bytesCopied: plan.bytesToCopy,
      skippedTotal: plan.skipped.length, skippedTruncated: plan.skipped.length > 5000 };
  } catch (e) {
    // Only ever remove the .partial folder this run created, after a path check.
    if (path.dirname(partial) === base && path.basename(partial).startsWith('.partial-')) {
      await fsp.rm(partial, { recursive: true, force: true }).catch(() => {});
    }
    throw e;
  }
}

async function verifySnapshotDir(dir, manifestFiles, opts = {}) {
  // Every manifest file is checked. A file whose real path escapes the
  // snapshot through a symlinked folder counts as missing, never hashed
  // from outside the snapshot.
  const realDir = await fsp.realpath(dir).catch(() => path.resolve(dir));
  const safe = [], missing = [];
  for (const f of manifestFiles) {
    const abs = path.join(dir, f.rel);
    const real = await fsp.realpath(abs).catch(() => null);
    if (!real || !core.isInside(real, realDir)) missing.push(f.rel);
    else safe.push(f);
  }
  const { hashes, errors, engine } = await hashFiles(safe.map(f => path.join(dir, f.rel)), opts);
  const mismatches = [];
  for (const f of safe) {
    const h = hashes.get(path.join(dir, f.rel));
    if (!h) missing.push(f.rel);
    else if (h !== f.hash) mismatches.push(f.rel);
  }
  return { ok: mismatches.length === 0 && missing.length === 0, checked: manifestFiles.length, mismatches, missing, errors: errors.length, hashEngine: engine };
}
async function verifySnapshot(profile, snapshotName, opts = {}) {
  if (!core.SNAPSHOT_RE.test(snapshotName || '')) throw new Error('Invalid snapshot name.');
  const dir = path.join(profileDir(profile), snapshotName);
  const dirStat = await fsp.lstat(dir).catch(() => null);
  if (!dirStat || !dirStat.isDirectory() || dirStat.isSymbolicLink())
    throw new Error('Snapshot folder is missing or is a symbolic link; refused.');
  const m = await readManifest(dir);
  if (!m.ok) return { ok: false, checked: 0, mismatches: [], missing: [], manifestErrors: m.errors };
  const r = await verifySnapshotDir(dir, m.files, opts);
  return { ...r, manifestErrors: [] };
}

/* Restore preview: classify against the target folder without writing. */
async function planRestore(profile, snapshotName, targetDir, opts = {}) {
  if (!core.SNAPSHOT_RE.test(snapshotName || '')) throw new Error('Invalid snapshot name.');
  const target = core.normPath(targetDir || '');
  if (!target || target === '/') throw new Error('Choose a valid restore target folder.');
  if (core.isForbiddenSystemPath(target))
    throw new Error('Restore target cannot be inside /proc, /sys, or /dev.');
  const snapDir = path.join(profileDir(profile), snapshotName);
  const snapStat = await fsp.lstat(snapDir).catch(() => null);
  if (!snapStat || !snapStat.isDirectory() || snapStat.isSymbolicLink())
    throw new Error('Snapshot folder is missing or is a symbolic link; refused.');
  if (core.isInside(target, snapDir) || core.isInside(snapDir, target))
    throw new Error('Restore target must not be inside the snapshot, and the snapshot must not be inside the target.');
  await assertNoRealOverlap(target, snapDir,
    'Restore target and snapshot overlap after resolving symbolic links; refused.');
  const m = await readManifest(snapDir);
  if (!m.ok) throw new Error(`Snapshot manifest is not trustworthy: ${m.errors.slice(0, 3).join(' ')}`);
  const existing = new Map();
  const toHash = [];
  for (const f of m.files) {
    const abs = path.join(target, f.rel);
    try {
      const st = await fsp.lstat(abs);
      if (st.isSymbolicLink()) { existing.set(f.rel, { size: -1, hash: null, symlink: true }); continue; }
      if (!st.isFile()) { existing.set(f.rel, { size: -1, hash: null, blocked: true }); continue; }
      existing.set(f.rel, { size: st.size, hash: null });
      if (st.size === f.size) toHash.push(abs);
    } catch { /* does not exist: will be created */ }
  }
  const { hashes } = await hashFiles(toHash, opts);
  for (const [rel, e] of existing) {
    const abs = path.join(target, rel);
    if (hashes.has(abs)) e.hash = hashes.get(abs);
  }
  const cls = core.classifyRestore(m.files, existing);
  const blocked = [...existing.entries()].filter(([, e]) => e.symlink || e.blocked).map(([rel]) => rel);
  return {
    snapshot: snapshotName, target, files: m.files,
    create: cls.create, overwrite: cls.overwrite.filter(f => !blocked.includes(f.rel)),
    identical: cls.identical, blocked, bytesToWrite: cls.bytesToWrite,
  };
}

/* Execute restore. Overwrites only files listed in the preview plan; never
   deletes anything in the target. Verifies hashes after writing. */
async function executeRestore(profile, plan, opts = {}) {
  const snapDir = path.join(profileDir(profile), plan.snapshot);
  const realSnap = await fsp.realpath(snapDir).catch(() => null);
  if (!realSnap) throw new Error('Snapshot folder is not available.');
  const write = [...plan.create, ...plan.overwrite];
  const failures = [];
  let done = 0;
  await fsp.mkdir(plan.target, { recursive: true });
  const realTarget = await fsp.realpath(plan.target).catch(() => plan.target);
  await pool(write, 4, async f => {
    if (opts.isCancelled && opts.isCancelled())
      throw Object.assign(new Error('Restore cancelled by user. Files already restored were kept.'), { cancelled: true });
    const dest = path.join(plan.target, f.rel);
    try {
      // Refuse symlinked ancestors BEFORE creating anything: mkdir through a
      // symlink would create folders outside the target (found in simulation).
      const parent = path.dirname(dest);
      let cursor = plan.target;
      for (const seg of path.relative(plan.target, parent).split(path.sep).filter(Boolean)) {
        cursor = path.join(cursor, seg);
        const lst = await fsp.lstat(cursor).catch(() => null);
        if (lst && lst.isSymbolicLink()) throw new Error('Target path escapes through a symbolic link; refused.');
        if (lst && !lst.isDirectory()) throw new Error('A file blocks the restore folder path; refused.');
        if (!lst) break;
      }
      await fsp.mkdir(parent, { recursive: true });
      const realParent = await fsp.realpath(parent);
      if (!core.isInside(realParent, realTarget)) throw new Error('Target path escapes through a symbolic link; refused.');
      const lst = await fsp.lstat(dest).catch(() => null);
      if (lst && lst.isSymbolicLink()) throw new Error('Destination is a symbolic link; refused.');
      const realSrc = await fsp.realpath(path.join(snapDir, f.rel)).catch(() => null);
      if (!realSrc || !core.isInside(realSrc, realSnap))
        throw new Error('Snapshot file resolves outside the snapshot; refused.');
      await copyFileAtomic(path.join(snapDir, f.rel), dest);
    } catch (e) {
      if (e.cancelled) throw e;
      failures.push({ rel: f.rel, error: e.code || e.message });
    }
    if (opts.onProgress) opts.onProgress(++done, write.length, f.rel);
  });
  const failedRels = new Set(failures.map(f => f.rel));
  const check = write.filter(f => !failedRels.has(f.rel));
  const { hashes } = await hashFiles(check.map(f => path.join(plan.target, f.rel)), opts);
  const mismatches = check.filter(f => hashes.get(path.join(plan.target, f.rel)) !== f.hash).map(f => f.rel);
  return { written: check.length - mismatches.length, failures, mismatches, identical: plan.identical.length, blocked: plan.blocked };
}

/* Prune: delete ONLY named snapshots inside this profile's folder.
   Caller must have obtained explicit user confirmation listing them. */
async function pruneSnapshots(profile, names) {
  const base = profileDir(profile);
  const realBase = await fsp.realpath(base).catch(() => null);
  const removed = [], refused = [];
  for (const name of names) {
    if (!core.SNAPSHOT_RE.test(name || '') || !realBase) { refused.push(name); continue; }
    const full = path.join(base, name);
    if (path.dirname(full) !== base) { refused.push(name); continue; }
    const st = await fsp.lstat(full).catch(() => null);
    if (!st || !st.isDirectory() || st.isSymbolicLink()) { refused.push(name); continue; }
    // The snapshot's real parent must be this profile's real folder, so a
    // swapped symlink component cannot redirect deletion elsewhere.
    const realFull = await fsp.realpath(full).catch(() => null);
    if (!realFull || path.dirname(realFull) !== realBase) { refused.push(name); continue; }
    await fsp.rm(full, { recursive: true, force: false });
    removed.push(name);
  }
  return { removed, refused };
}

module.exports = {
  MANIFEST, profileDir, listSnapshots, readManifest, hashFiles, hashFilesNode,
  planBackup, executeBackup, verifySnapshot, verifySnapshotDir, planRestore, executeRestore,
  pruneSnapshots, freeBytes, killChildren, sourcePrefixes, realpathLoose,
};
