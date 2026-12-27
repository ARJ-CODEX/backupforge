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
const MAX_ENTRIES = 2_000_000;
/* A manifest written by this app holds at most MAX_FILES entries
   (~75 MB of JSON). Anything far larger is corrupt or hostile and must
   not be parsed into memory on listing/verify/restore. */
const MAX_MANIFEST_BYTES = 256 * 1024 * 1024;
const children = new Set();
function killChildren() { for (const c of children) killChildTree(c, 'SIGKILL'); children.clear(); }

/* ---------- encrypted snapshots ----------
   AES-256-GCM per file and for the manifest itself, key derived with
   scrypt from a passphrase that is never stored anywhere. On disk an
   encrypted snapshot holds only data/<sha256-of-path>.bfenc blobs and an
   envelope manifest: file names, folder names, sizes per file, and
   hashes stay inside the encrypted manifest. The envelope exposes only
   the snapshot date, file count, and total plaintext bytes so the
   snapshot list can render without the passphrase; that is documented
   in the guide. Blob format: magic(7) + nonce(12) + ciphertext +
   GCM tag(16). A wrong passphrase or any tampering fails GCM
   authentication and is reported, never treated as success. */
const ENC_MAGIC = Buffer.from('BFENC1\n');
const SCRYPT = { N: 32768, r: 8, p: 1, maxmem: 128 * 1024 * 1024 };
function deriveKey(passphrase, saltB64) {
  return crypto.scryptSync(String(passphrase), Buffer.from(saltB64, 'base64'), 32, SCRYPT);
}
function checkPassphrase(passphrase, forBackup) {
  if (typeof passphrase !== 'string' || !passphrase)
    throw new Error('This snapshot is encrypted. Type its passphrase first; BackupForge never stores it, so it cannot be recovered if lost.');
  if (passphrase.length > 1024) throw new Error('Passphrase is too long (at most 1024 characters).');
  if (forBackup && passphrase.length < 12)
    throw new Error('Use a passphrase of at least 12 characters for encrypted snapshots. It is never stored and cannot be recovered if lost.');
}
function encryptBuffer(key, plain) {
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  return { nonce: nonce.toString('base64'), tag: cipher.getAuthTag().toString('base64'),
    data: body.toString('base64') };
}
function decryptBuffer(key, enc) {
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(enc.nonce, 'base64'));
  decipher.setAuthTag(Buffer.from(enc.tag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(enc.data, 'base64')), decipher.final()]);
}
async function encryptFileTo(src, dest, key) {
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.bf-tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
  try {
    const out = fs.createWriteStream(tmp, { flags: 'wx', mode: 0o600 });
    out.write(Buffer.concat([ENC_MAGIC, nonce]));
    await new Promise((resolve, reject) => {
      const inp = fs.createReadStream(src);
      inp.on('error', reject); out.on('error', reject); cipher.on('error', reject);
      cipher.on('end', () => { out.end(cipher.getAuthTag(), resolve); });
      inp.pipe(cipher).pipe(out, { end: false });
    });
    await fsp.rename(tmp, dest);
  } catch (e) { await fsp.rm(tmp, { force: true }).catch(() => {}); throw e; }
}
/* Stream-decrypt a blob. When dest is null the plaintext is only hashed
   (verification without writing plaintext to disk). Returns sha256 hex. */
async function decryptBlob(blobPath, key, dest) {
  const st = await fsp.lstat(blobPath);
  if (!st.isFile() || st.isSymbolicLink()) throw new Error('encrypted blob is not a regular file');
  const headLen = ENC_MAGIC.length + 12;
  if (st.size < headLen + 16) throw new Error('encrypted blob is truncated or corrupt');
  const fh = await fsp.open(blobPath, 'r');
  let nonce, tag;
  try {
    const head = Buffer.alloc(headLen);
    await fh.read(head, 0, headLen, 0);
    if (!head.subarray(0, ENC_MAGIC.length).equals(ENC_MAGIC))
      throw new Error('encrypted blob has a bad header; it is corrupt or not a BackupForge blob');
    nonce = head.subarray(ENC_MAGIC.length);
    tag = Buffer.alloc(16);
    await fh.read(tag, 0, 16, st.size - 16);
  } finally { await fh.close(); }
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, nonce);
  decipher.setAuthTag(tag);
  const hash = crypto.createHash('sha256');
  let out = null, tmp = null;
  if (dest) {
    await fsp.mkdir(path.dirname(dest), { recursive: true });
    tmp = `${dest}.bf-tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
    out = fs.createWriteStream(tmp, { flags: 'wx', mode: 0o600 });
  }
  try {
    await new Promise((resolve, reject) => {
      decipher.on('error', reject);
      if (out) out.on('error', reject);
      decipher.on('data', chunk => { hash.update(chunk); if (out) out.write(chunk); });
      decipher.on('end', () => { if (out) out.end(resolve); else resolve(); });
      if (st.size === headLen + 16) decipher.end(); // empty file: no ciphertext bytes
      else {
        const inp = fs.createReadStream(blobPath, { start: headLen, end: st.size - 17 });
        inp.on('error', reject);
        inp.pipe(decipher);
      }
    });
    if (dest) await fsp.rename(tmp, dest);
  } catch (e) {
    if (out) out.destroy();
    if (tmp) await fsp.rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
  return hash.digest('hex');
}
function blobRelFor(rel) {
  return `data/${crypto.createHash('sha256').update(rel).digest('hex')}.bfenc`;
}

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
async function scanSource(source, prefix, compiledExcludes, out, skipped, dirsOut) {
  const stack = [{ abs: source, rel: prefix }];
  while (stack.length) {
    const { abs, rel } = stack.pop();
    let entries;
    try { entries = await fsp.readdir(abs, { withFileTypes: true }); }
    catch (e) {
      // Error skip, not a by-design skip: files under here would be
      // silently missing from the snapshot, so the backup must refuse
      // (see executeBackup) instead of reporting success.
      skipped.push({ rel, reason: `Unreadable folder: ${e.code || e.message}`, error: true });
      continue;
    }
    for (const ent of entries) {
      if (out.length + skipped.length + (dirsOut ? dirsOut.length : 0) > MAX_ENTRIES)
        throw new Error(`More than ${MAX_ENTRIES} entries in the sources; narrow the sources or add exclude rules.`);
      const childAbs = path.join(abs, ent.name);
      const childRel = `${rel}/${ent.name}`;
      if (core.isExcluded(childRel.slice(prefix.length + 1), compiledExcludes) ||
          core.isExcluded(ent.name, compiledExcludes)) {
        skipped.push({ rel: childRel, reason: 'Excluded by rule' });
        continue;
      }
      if (ent.isSymbolicLink()) { skipped.push({ rel: childRel, reason: 'Symbolic link (never followed)' }); continue; }
      if (ent.isDirectory()) {
        // Record every directory (empty ones included) so snapshots and
        // restores recreate the folder structure, not only files. The
        // absolute path rides along so the caller can stat its mode.
        if (dirsOut) dirsOut.push({ rel: childRel, abs: childAbs });
        stack.push({ abs: childAbs, rel: childRel }); continue;
      }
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
    // A source folder named like the manifest would collide with the
    // manifest file at the snapshot root and fail every backup (EISDIR).
    if (base === MANIFEST) base = `${base}-folder`;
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
      try {
        const mst = await fsp.stat(path.join(full, MANIFEST));
        if (mst.size <= MAX_MANIFEST_BYTES)
          meta = JSON.parse(await fsp.readFile(path.join(full, MANIFEST), 'utf8'));
      } catch {}
      const encrypted = !!(meta && meta.encrypted === true);
      const clean = meta && !encrypted ? core.sanitizeManifest(meta) : { ok: false, files: [], directories: [] };
      snaps.push({
        name, path: full, encrypted,
        createdAt: meta && typeof meta.createdAt === 'string' ? meta.createdAt : null,
        fileCount: encrypted && Number.isSafeInteger(meta.fileCount) ? meta.fileCount : clean.files.length,
        totalBytes: encrypted && Number.isSafeInteger(meta.totalBytes) ? meta.totalBytes
          : clean.files.reduce((a, f) => a + f.size, 0),
        dirCount: (clean.directories || []).length,
        // An encrypted manifest cannot be judged without the passphrase;
        // manifestOk stays false so nothing treats it as plain-readable.
        manifestOk: clean.ok, manifestTruncated: !!clean.truncated,
        manifestTotalFiles: clean.totalFiles || clean.files.length,
        verifiedAt: meta && typeof meta.verifiedAt === 'string' ? meta.verifiedAt : null,
      });
    } catch {}
  }
  return snaps.reverse(); // newest first (names sort chronologically)
}
async function readManifest(snapshotPath, opts = {}) {
  const mst = await fsp.stat(path.join(snapshotPath, MANIFEST));
  if (mst.size > MAX_MANIFEST_BYTES)
    throw new Error(`Snapshot manifest is ${core.formatBytes(mst.size)}, above the ${core.formatBytes(MAX_MANIFEST_BYTES)} safety cap; refusing to parse it.`);
  const raw = JSON.parse(await fsp.readFile(path.join(snapshotPath, MANIFEST), 'utf8'));
  if (raw && raw.encrypted === true) {
    checkPassphrase(opts.passphrase, false);
    const kdf = raw.kdf || {};
    if (kdf.name !== 'scrypt' || typeof kdf.salt !== 'string' ||
        !raw.manifestCipher || typeof raw.manifestCipher.data !== 'string')
      throw new Error('Encrypted snapshot manifest is corrupt: missing key-derivation or cipher data.');
    let inner;
    try {
      const key = deriveKey(opts.passphrase, kdf.salt);
      inner = JSON.parse(decryptBuffer(key, raw.manifestCipher).toString('utf8'));
      const clean = core.sanitizeManifest(inner);
      return { raw: inner, envelope: raw, encrypted: true, key, salt: kdf.salt, ...clean };
    } catch (e) {
      if (e instanceof SyntaxError) throw new Error('Encrypted snapshot manifest decrypted to invalid data; it is corrupt.');
      throw new Error('Wrong passphrase, or the encrypted snapshot manifest was tampered with. Nothing was read or written.');
    }
  }
  const clean = core.sanitizeManifest(raw);
  return { raw, encrypted: false, ...clean };
}
/* Leftover .partial folders from interrupted runs are recovery records:
   never reused or deleted automatically, but they must be visible so
   they do not silently eat disk space forever. */
async function listPartials(profile) {
  const dir = profileDir(profile);
  let names = [];
  try { names = await fsp.readdir(dir); } catch { return []; }
  const out = [];
  for (const name of names.sort()) {
    if (!name.startsWith('.partial-')) continue;
    const full = path.join(dir, name);
    const st = await fsp.lstat(full).catch(() => null);
    if (st && st.isDirectory() && !st.isSymbolicLink())
      out.push({ name, path: full, modifiedAt: st.mtime.toISOString() });
  }
  return out;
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
      const requested = new Set(absPaths);
      const errorPaths = new Set();
      for (const line of out.split('\n')) {
        if (!line.trim()) continue;
        let o; try { o = JSON.parse(line); } catch { continue; }
        // Only answers for requested paths count: bogus or duplicate
        // lines must not satisfy the completeness check below while a
        // requested file was never hashed.
        if (!requested.has(o.path) || hashes.has(o.path) || errorPaths.has(o.path)) continue;
        if (o.hash && /^[0-9a-f]{64}$/.test(o.hash)) hashes.set(o.path, o.hash);
        else { errorPaths.add(o.path); errors.push({ path: o.path, error: o.error || 'hash failed' }); }
      }
      if (absPaths.every(p => hashes.has(p) || errorPaths.has(p)))
        return { hashes, errors, engine: 'rust' };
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

/* Dry-run plan. Every scanned source file is hashed: reusing the previous
   hash when size+mtime match would silently miss an edit that preserves
   both (touch -r, some editors/sync tools), and the new snapshot would
   claim the old content. Unchanged detection is therefore hash-true. */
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
  const scan = [], skipped = [], dirEntries = [];
  for (const source of profile.sources) {
    const st = await fsp.lstat(source).catch(() => null);
    if (st && st.isSymbolicLink())
      throw new Error(`Source folder is a symbolic link and links are never followed: ${source}. Choose the real folder instead.`);
    if (!st || !st.isDirectory()) throw new Error(`Source folder is not available: ${source}`);
    dirEntries.push({ rel: prefixes.get(source), abs: source });
    await scanSource(source, prefixes.get(source), compiled, scan, skipped, dirEntries);
  }
  // Directory modes are part of the backup: a private folder (0700)
  // must not come back world-readable (0755) after restore.
  const directories = [];
  await pool(dirEntries, 32, async d => {
    const st = await fsp.stat(d.abs).catch(() => null);
    directories.push(st && st.isDirectory()
      ? { rel: d.rel, abs: d.abs, mode: st.mode & 0o7777 } : { rel: d.rel, abs: d.abs });
  });
  // Stat all candidates with bounded concurrency (simulation showed the
  // sequential walk dominating preview time on thousands of files).
  const statted = [];
  await pool(scan, 32, async f => {
    try {
      const st = await fsp.stat(f.abs);
      statted.push({ ...f, size: st.size, mtimeMs: Math.round(st.mtimeMs), mode: st.mode & 0o7777 });
    } catch (e) { skipped.push({ rel: f.rel, reason: `Unreadable file: ${e.code || e.message}`, error: true }); }
  });
  scan.length = 0; scan.push(...statted);
  const encrypting = !!(profile.encryption && profile.encryption.enabled);
  if (encrypting) checkPassphrase(opts.passphrase, true);
  const snaps = await listSnapshots(profile);
  const prevSnap = snaps.find(s => s.manifestOk || s.encrypted) || null;
  const prev = new Map();
  if (prevSnap) {
    // An encrypted previous snapshot is read with the typed passphrase;
    // a missing/wrong one refuses the preview instead of silently
    // treating every file as new or, worse, as unchanged.
    const m = await readManifest(prevSnap.path, { passphrase: opts.passphrase });
    if (!m.ok) throw new Error(`Previous snapshot manifest is not trustworthy: ${m.errors.slice(0, 3).join(' ')}`);
    for (const f of m.files) prev.set(f.rel, f);
  }
  const { hashes, errors, engine } = await hashFiles(scan.map(f => f.abs), opts);
  for (const f of scan) if (hashes.has(f.abs)) f.hash = hashes.get(f.abs);
  const hashErrors = errors.map(e => ({ rel: (scan.find(f => f.abs === e.path) || {}).rel || e.path, reason: `Could not hash: ${e.error}`, error: true }));
  const hashable = scan.filter(f => f.hash);
  const cls = core.classify(hashable, prev);
  const destFree = await freeBytes(profile.destination).catch(() => null);
  const warnings = [];
  const errorSkips = [...skipped, ...hashErrors].filter(s => s.error);
  if (errorSkips.length)
    warnings.push(`${errorSkips.length} item(s) could not be read (${errorSkips.slice(0, 3).map(s => s.rel).join(', ')}${errorSkips.length > 3 ? ', …' : ''}). ` +
      'The backup will refuse to run rather than keep a snapshot that silently misses them. ' +
      'Fix the permissions, or add an exclude rule for items you do not want backed up.');
  if (compiled.truncated)
    warnings.push(`Exclude list truncated: ${compiled.total} patterns given, only the first ${core.MAX_EXCLUDES} were applied.`);
  if (encrypting) {
    // Each encrypted snapshot has its own salt/key, so unchanged files
    // cannot be hardlinked from the previous snapshot; every file is
    // encrypted and written again. The preview says so honestly.
    cls.bytesToCopy = cls.bytesTotal;
    warnings.push('Encrypted snapshot: every file is encrypted and written in full (hardlink sharing is not possible between encrypted snapshots). File and folder names are hidden; the snapshot date, file count, and total size stay visible in the snapshot list. If you lose the passphrase, the snapshot cannot be recovered.');
  }
  if (destFree !== null && cls.bytesToCopy > destFree)
    warnings.push(`Not enough free space at the destination: need about ${core.formatBytes(cls.bytesToCopy)}, free ${core.formatBytes(destFree)}.`);
  const home = require('os').homedir();
  if (core.isInside(profile.destination, home) && profile.sources.some(s => core.isInside(s, home)))
    warnings.push('Destination appears to be on the same disk as your files. A backup on the same disk does not protect against disk failure; consider an external drive as well (3-2-1 rule).');
  return {
    profileId: profile.id, createdAt: new Date().toISOString(),
    previousSnapshot: prevSnap ? prevSnap.name : null,
    scan: hashable, directories, skipped: [...skipped, ...hashErrors],
    added: cls.added, changed: cls.changed, unchanged: cls.unchanged,
    removedSinceLast: cls.removedSinceLast,
    bytesToCopy: cls.bytesToCopy, bytesTotal: cls.bytesTotal,
    destFreeBytes: destFree, warnings, hashEngine: engine,
    encrypted: encrypting,
    // Memory only, for the 15-minute preview token in the main process.
    // Never written to disk, history, or logs.
    passphrase: encrypting ? opts.passphrase : undefined,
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
  // Settle every worker before rejecting: Promise.all would report
  // cancel/failure while sibling copies still write into the snapshot or
  // restore target, letting the caller release the job claim (or exit)
  // mid-write. The first error is rethrown after all workers stop.
  const results = await Promise.allSettled(
    Array.from({ length: Math.min(concurrency, items.length || 1) }, run));
  const failed = results.find(r => r.status === 'rejected');
  if (failed) throw failed.reason;
}

/* Preview contract for one source file: it must still be the same
   regular file (never a symlink swapped in after the preview) with the
   size/mtime/mode the preview hashed. Applies to unchanged files too:
   hardlinking the previous snapshot must not silently succeed after the
   source was deleted or edited since the preview. */
async function assertSourceUnchanged(f) {
  const st = await fsp.lstat(f.abs).catch(() => null);
  if (!st || st.isSymbolicLink() || !st.isFile() ||
      st.size !== f.size || Math.round(st.mtimeMs) !== f.mtimeMs ||
      (Number.isInteger(f.mode) && (st.mode & 0o7777) !== f.mode))
    throw new Error(`source changed since the preview (${f.rel}); run the preview again`);
}

/* Execute a plan produced by planBackup. Caller (main) enforces plan freshness
   and user confirmation. onProgress(done, total, rel) is optional. */
async function executeBackup(profile, plan, opts = {}) {
  // Complete or absent: an unreadable folder/file would make the
  // snapshot silently miss data while reporting success (worst case an
  // unreadable source root producing an empty "successful" snapshot,
  // which a scheduled run would report with exit code 0). By-design
  // skips (exclude rules, symlinks, special files) do not block.
  const errorSkips = (plan.skipped || []).filter(s => s && s.error);
  if (errorSkips.length)
    throw new Error(`Backup refused: ${errorSkips.length} item(s) could not be read ` +
      `(first: ${errorSkips[0].rel}: ${errorSkips[0].reason}). No snapshot was kept; ` +
      'the previous snapshot is untouched. Fix the permissions or add an exclude rule, then preview again.');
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
    const planDirs = (plan.directories || []).map(d =>
      typeof d === 'string' ? { rel: d } : d);
    if (plan.encrypted || (profile.encryption && profile.encryption.enabled)) {
      const passphrase = opts.passphrase || plan.passphrase;
      checkPassphrase(passphrase, true);
      const salt = crypto.randomBytes(16).toString('base64');
      const key = deriveKey(passphrase, salt);
      for (const d of planDirs) if (d.abs) {
        const dst = await fsp.lstat(d.abs).catch(() => null);
        if (!dst || dst.isSymbolicLink() || !dst.isDirectory() ||
            (Number.isInteger(d.mode) && (dst.mode & 0o7777) !== d.mode))
          throw new Error(`source folder changed since the preview (${d.rel}); run the preview again`);
      }
      await pool(plan.scan, 4, async f => {
        checkCancel();
        try {
          await assertSourceUnchanged(f);
          await encryptFileTo(f.abs, path.join(partial, blobRelFor(f.rel)), key);
          copied++;
        } catch (e) {
          if (/changed since the preview/.test(e.message || '')) throw e;
          failures.push({ rel: f.rel, error: e.code || e.message });
        }
        if (opts.onProgress) opts.onProgress(++done, total, f.rel);
      });
      checkCancel();
      if (failures.length)
        throw new Error(`Backup incomplete: ${failures.length} file(s) could not be encrypted ` +
          `(first: ${failures[0].rel}: ${failures[0].error}). No snapshot was kept; ` +
          'the previous snapshot is untouched. Free space or fix the destination and run again.');
      const inner = {
        app: 'BackupForge', version: 2, encrypted: true,
        profileId: profile.id, profileName: profile.name,
        createdAt: new Date().toISOString(), previousSnapshot: plan.previousSnapshot,
        sources: profile.sources, excludes: profile.excludes,
        files: plan.scan.map(f => ({ rel: f.rel, size: f.size, mtimeMs: f.mtimeMs, hash: f.hash,
          blob: blobRelFor(f.rel),
          ...(Number.isInteger(f.mode) ? { mode: f.mode } : {}) }))
          .sort((a, b) => a.rel.localeCompare(b.rel)),
        directories: planDirs.map(d => d.rel).sort(),
        directoryModes: Object.fromEntries(planDirs
          .filter(d => Number.isInteger(d.mode)).map(d => [d.rel, d.mode])),
        skipped: plan.skipped.slice(0, 5000),
        skippedTotal: plan.skipped.length,
        skippedTruncated: plan.skipped.length > 5000,
        failures,
      };
      const gate = await verifySnapshotDir(partial, inner.files, { ...opts, encryptionKey: key });
      if (!gate.ok)
        throw new Error(`Post-backup verification failed for ${gate.mismatches.length + gate.missing.length} file(s). The incomplete snapshot was not kept.`);
      checkCancel();
      const envelope = {
        app: 'BackupForge', version: 2, encrypted: true,
        profileId: profile.id, createdAt: inner.createdAt,
        fileCount: inner.files.length,
        totalBytes: inner.files.reduce((a, f) => a + f.size, 0),
        kdf: { name: 'scrypt', N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, salt },
        manifestCipher: encryptBuffer(key, Buffer.from(JSON.stringify(inner), 'utf8')),
        ...(profile.verifyAfterBackup ? { verifiedAt: new Date().toISOString() } : {}),
      };
      await fsp.writeFile(path.join(partial, MANIFEST), JSON.stringify(envelope, null, 1), 'utf8');
      await fsp.rename(partial, finalDir);
      return { snapshot: name, path: finalDir, copied, linked: 0, failures,
        verify: profile.verifyAfterBackup ? gate : null, encrypted: true,
        fileCount: inner.files.length, bytesTotal: plan.bytesTotal,
        bytesCopied: plan.bytesToCopy,
        skippedTotal: plan.skipped.length, skippedTruncated: plan.skipped.length > 5000 };
    }
    for (const d of planDirs) {
      if (d.abs) {
        const dst = await fsp.lstat(d.abs).catch(() => null);
        if (!dst || dst.isSymbolicLink() || !dst.isDirectory() ||
            (Number.isInteger(d.mode) && (dst.mode & 0o7777) !== d.mode))
          throw new Error(`source folder changed since the preview (${d.rel}); run the preview again`);
      }
      await fsp.mkdir(path.join(partial, d.rel), { recursive: true });
    }
    await pool(plan.unchanged, 8, async f => {
      checkCancel();
      await assertSourceUnchanged(f);
      const dest = path.join(partial, f.rel);
      await fsp.mkdir(path.dirname(dest), { recursive: true });
      let ok = false;
      if (prevDir) {
        try {
          const prevFile = path.join(prevDir, f.rel);
          const pst = await fsp.lstat(prevFile);
          if (!pst.isFile() || pst.isSymbolicLink() || pst.size !== f.size)
            throw new Error('previous snapshot file is not a regular file of the expected size');
          // Never hardlink when the mode differs: the link shares the
          // previous snapshot's inode, so chmod-ing it would rewrite
          // history, and leaving it would lose a chmod-only change.
          if (Number.isInteger(f.mode) && (pst.mode & 0o7777) !== f.mode)
            throw new Error('previous snapshot file has a different permission mode');
          await fsp.link(prevFile, dest);
          // A tampered/corrupt previous file must not be hardlinked into
          // the new snapshot under a manifest hash it does not match.
          // Verify the linked content; on mismatch, self-heal by copying
          // the (freshly hashed) source file instead.
          const { hashes } = await hashFilesNode([dest]);
          if (hashes.get(dest) === f.hash) { ok = true; linked++; }
          else await fsp.rm(dest, { force: true });
        } catch { await fsp.rm(dest, { force: true }).catch(() => {}); }
      }
      if (!ok) {
        try {
          await copyFileAtomic(f.abs, dest); copied++;
          if (Number.isInteger(f.mode)) await fsp.chmod(dest, f.mode);
          await fsp.utimes(dest, new Date(f.mtimeMs), new Date(f.mtimeMs)).catch(() => {});
        }
        catch (e) { failures.push({ rel: f.rel, error: e.code || e.message }); }
      }
      if (opts.onProgress) opts.onProgress(++done, total, f.rel);
    });
    checkCancel();
    await pool(toCopy, 4, async f => {
      checkCancel();
      try {
        // Preview contract: if the source changed after the preview, the
        // manifest would describe different bytes than the snapshot holds.
        // Refuse (whole backup fails, partial removed) and re-preview.
        await assertSourceUnchanged(f);
        const dest = path.join(partial, f.rel);
        await copyFileAtomic(f.abs, dest); copied++;
        if (Number.isInteger(f.mode)) await fsp.chmod(dest, f.mode);
        await fsp.utimes(dest, new Date(f.mtimeMs), new Date(f.mtimeMs)).catch(() => {});
      }
      catch (e) {
        if (/changed since the preview/.test(e.message || '')) throw e;
        failures.push({ rel: f.rel, error: e.code || e.message });
      }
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
        .map(f => ({ rel: f.rel, size: f.size, mtimeMs: f.mtimeMs, hash: f.hash,
          ...(Number.isInteger(f.mode) ? { mode: f.mode } : {}) }))
        .sort((a, b) => a.rel.localeCompare(b.rel)),
      directories: planDirs.map(d => d.rel).sort(),
      directoryModes: Object.fromEntries(planDirs
        .filter(d => Number.isInteger(d.mode)).map(d => [d.rel, d.mode])),
      skipped: plan.skipped.slice(0, 5000),
      skippedTotal: plan.skipped.length,
      skippedTruncated: plan.skipped.length > 5000,
      failures,
    };
    await fsp.writeFile(path.join(partial, MANIFEST), JSON.stringify(manifest, null, 1), 'utf8');
    // Integrity gate (always): a snapshot is accepted only if every file
    // in it hash-matches the manifest, even when the optional recorded
    // verification stamp is off. Otherwise an interim source change or a
    // corrupt hardlink would produce a complete-looking snapshot whose
    // manifest lies. verifyAfterBackup controls the recorded stamp.
    const gate = await verifySnapshotDir(partial, manifest.files, opts);
    if (!gate.ok) {
      throw new Error(`Post-backup verification failed for ${gate.mismatches.length + gate.missing.length} file(s). The incomplete snapshot was not kept.`);
    }
    // The gate can run for a long time on large snapshots; a cancel
    // pressed during it must still be honored before the rename.
    checkCancel();
    // Directory modes last (deepest first): a read-only folder must not
    // block copying, manifest writing, or the verification gate.
    for (const d of [...planDirs].sort((a, b) => b.rel.length - a.rel.length))
      if (Number.isInteger(d.mode)) await fsp.chmod(path.join(partial, d.rel), d.mode);
    let verify = null;
    if (profile.verifyAfterBackup) {
      verify = gate;
      manifest.verifiedAt = new Date().toISOString();
      await fsp.writeFile(path.join(partial, MANIFEST), JSON.stringify(manifest, null, 1), 'utf8');
    }
    await fsp.rename(partial, finalDir);
    return { snapshot: name, path: finalDir, copied, linked, failures, verify, fileCount: manifest.files.length, bytesTotal: plan.bytesTotal, bytesCopied: plan.bytesToCopy,
      skippedTotal: plan.skipped.length, skippedTruncated: plan.skipped.length > 5000 };
  } catch (e) {
    // Only ever remove the .partial folder this run created, after a path check.
    if (path.dirname(partial) === base && path.basename(partial).startsWith('.partial-')) {
      await makeRemovable(partial);
      await fsp.rm(partial, { recursive: true, force: true }).catch(() => {});
      if (await exists(partial))
        e.message = `${e.message} The incomplete partial folder could not be removed and was kept at ${partial}; delete it manually when you are sure no backup is running.`;
    }
    throw e;
  }
}

async function verifySnapshotDir(dir, manifestFiles, opts = {}) {
  if (opts.encryptionKey) {
    const mismatches = [], missing = [];
    await pool(manifestFiles, 4, async f => {
      if (!f.blob) { missing.push(f.rel); return; }
      const abs = path.join(dir, f.blob);
      const real = await fsp.realpath(abs).catch(() => null);
      const realDir = await fsp.realpath(dir).catch(() => path.resolve(dir));
      if (!real || !core.isInside(real, realDir)) { missing.push(f.rel); return; }
      try {
        const h = await decryptBlob(abs, opts.encryptionKey, null);
        if (h !== f.hash) mismatches.push(f.rel);
      } catch { mismatches.push(f.rel); }
    });
    return { ok: mismatches.length === 0 && missing.length === 0,
      checked: manifestFiles.length, mismatches, missing, errors: 0, hashEngine: 'aes-256-gcm+sha256' };
  }
  // Every manifest file is checked. A file whose real path escapes the
  // snapshot through a symlinked folder counts as missing, never hashed
  // from outside the snapshot.
  const realDir = await fsp.realpath(dir).catch(() => path.resolve(dir));
  const safe = [], missing = [];
  await pool(manifestFiles, 32, async f => {
    const abs = path.join(dir, f.rel);
    const real = await fsp.realpath(abs).catch(() => null);
    if (!real || !core.isInside(real, realDir)) missing.push(f.rel);
    else safe.push(f);
  });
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
  const m = await readManifest(dir, opts);
  if (!m.ok) return { ok: false, checked: 0, mismatches: [], missing: [], manifestErrors: m.errors };
  const r = await verifySnapshotDir(dir, m.files,
    m.encrypted ? { ...opts, encryptionKey: m.key } : opts);
  return { ...r, encrypted: !!m.encrypted, manifestErrors: [] };
}

/* chmod/utimes under the restore root without ever following a link.
   lstat() on the final path still resolves intermediate components, so
   a pre-existing intermediate symlink (target/Documents -> a real
   populated folder elsewhere) would let a path-based chmod apply the
   recorded mode outside the approved destination. Two layers:
   (1) ancestor-walk: every segment below the root is lstat-ed and must
       be a real directory (final segment: directory or regular file),
       and the destination's realpath must stay inside the real target;
   (2) fd chain: each segment is then opened relative to the previous
       directory fd (/proc/self/fd/<fd>/<seg>, the openat equivalent)
       with O_NOFOLLOW, and fchmod/futimes act on that fd, so swapping
       a segment for a link after the walk cannot redirect the change.
   Only if a directory cannot be opened for reading at all (execute-only
   pre-existing folder) does it fall back to a path chmod, after
   repeating layer (1). Returns false when the destination is missing. */
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
async function walkRestorePath(root, rel, wantDirectory) {
  const segs = String(rel).split('/').filter(Boolean);
  if (segs.some(s => s === '.' || s === '..'))
    throw new Error('restore path escapes through a symbolic link; refused');
  let cursor = root;
  for (let i = 0; i < segs.length; i++) {
    cursor = path.join(cursor, segs[i]);
    const lst = await fsp.lstat(cursor).catch(() => null);
    if (!lst) return null;
    const last = i === segs.length - 1;
    if (lst.isSymbolicLink() || (last && !wantDirectory ? !lst.isFile() : !lst.isDirectory()))
      throw new Error('restore path escapes through a symbolic link; refused');
  }
  return segs;
}
async function openUnderRoot(root, segs, wantDirectory) {
  let handle = await fsp.open(root,
    fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | O_NOFOLLOW);
  try {
    for (let i = 0; i < segs.length; i++) {
      const last = i === segs.length - 1;
      const flags = fs.constants.O_RDONLY | O_NOFOLLOW |
        (wantDirectory || !last ? fs.constants.O_DIRECTORY : 0);
      const next = await fsp.open(`/proc/self/fd/${handle.fd}/${segs[i]}`, flags);
      await handle.close();
      handle = next;
    }
    return handle;
  } catch (e) { await handle.close().catch(() => {}); throw e; }
}
async function chmodUnderRoot(root, realRoot, rel, mode, mtimeMs, wantDirectory) {
  const dest = path.join(root, rel);
  const check = async () => {
    const segs = await walkRestorePath(root, rel, wantDirectory);
    if (!segs) return null;
    const real = await fsp.realpath(dest).catch(() => null);
    if (!real || !core.isInside(real, realRoot))
      throw new Error('restore path escapes through a symbolic link; refused');
    return segs;
  };
  const segs = await check();
  if (!segs) return false;
  let handle;
  try { handle = await openUnderRoot(root, segs, wantDirectory); }
  catch (e) {
    if (e.code !== 'EACCES') throw e;
    // Execute-only folder/file: cannot hold an fd. Re-verify containment
    // and use the path; the residual swap race needs write access to a
    // parent the user already controls.
    if (!(await check())) return false;
    if (Number.isInteger(mode)) await fsp.chmod(dest, mode);
    if (mtimeMs) await fsp.utimes(dest, new Date(mtimeMs), new Date(mtimeMs)).catch(() => {});
    return true;
  }
  try {
    if (Number.isInteger(mode)) await handle.chmod(mode);
    if (mtimeMs) await handle.utimes(new Date(mtimeMs), new Date(mtimeMs)).catch(() => {});
  } finally { await handle.close().catch(() => {}); }
  return true;
}

/* The restore destination root itself must never be a symbolic link:
   checking only the segments below the root would happily write through
   a root link into a folder the user never picked (guide promise:
   links are never followed in restore targets). Returns the resolved
   real target, which the preview records so execution can refuse if an
   ancestor is swapped for a link after the preview. The path must be
   normalized first: lstat('link/') follows the link on Linux. */
async function assertRestoreRoot(target) {
  const st = await fsp.lstat(target).catch(() => null);
  if (st && st.isSymbolicLink())
    throw new Error(`Restore target folder is a symbolic link and links are never followed: ${target}. Choose the real folder instead.`);
  if (st && !st.isDirectory())
    throw new Error('Restore target exists and is not a folder. Choose a folder instead.');
  return realpathLoose(target);
}

/* Restore preview: classify against the target folder without writing. */
async function planRestore(profile, snapshotName, targetDir, opts = {}) {
  if (!core.SNAPSHOT_RE.test(snapshotName || '')) throw new Error('Invalid snapshot name.');
  const target = core.normPath(targetDir || '');
  if (!target || target === '/') throw new Error('Choose a valid restore target folder.');
  if (core.isForbiddenSystemPath(target))
    throw new Error('Restore target cannot be inside /proc, /sys, or /dev.');
  const realTarget = await assertRestoreRoot(target);
  const snapDir = path.join(profileDir(profile), snapshotName);
  const snapStat = await fsp.lstat(snapDir).catch(() => null);
  if (!snapStat || !snapStat.isDirectory() || snapStat.isSymbolicLink())
    throw new Error('Snapshot folder is missing or is a symbolic link; refused.');
  if (core.isInside(target, snapDir) || core.isInside(snapDir, target))
    throw new Error('Restore target must not be inside the snapshot, and the snapshot must not be inside the target.');
  await assertNoRealOverlap(target, snapDir,
    'Restore target and snapshot overlap after resolving symbolic links; refused.');
  const m = await readManifest(snapDir, opts);
  if (!m.ok) throw new Error(`Snapshot manifest is not trustworthy: ${m.errors.slice(0, 3).join(' ')}`);
  // Selective restore: only the selected files (and their ancestor
  // folders) enter the preview. A selection matching nothing is an
  // explicit error, never an empty "successful" restore.
  const sel = core.selectFiles(m.files, opts.select || []);
  if (!sel.ok) throw new Error(sel.errors.join(' '));
  if ((opts.select || []).filter(x => String(x).trim()).length && !sel.selected.length)
    throw new Error('The selection matches no file in this snapshot. Check the paths or patterns; nothing was restored.');
  const selectedFiles = sel.selected;
  const selectedDirs = (m.directories || []).filter(d =>
    !sel.patterns.length || selectedFiles.some(f => f.rel === d || f.rel.startsWith(d + '/')));
  const existing = new Map();
  const toHash = [];
  /* An ancestor folder below the target that is a symbolic link (or a
     plain file) blocks every file under it: lstat/hash of the final
     path would follow the link and could classify an outside file as
     "identical", reporting a successful restore that wrote nothing
     inside the approved target. Verdicts are cached per folder. */
  const ancestorCache = new Map();
  const ancestorBlocked = rel => {
    const dir = path.posix.dirname(rel);
    if (dir === '.') return Promise.resolve(false);
    if (!ancestorCache.has(dir)) {
      ancestorCache.set(dir, (async () => {
        let cursor = target;
        for (const seg of dir.split('/')) {
          cursor = path.join(cursor, seg);
          const lst = await fsp.lstat(cursor).catch(() => null);
          if (!lst) return false; // missing tail: will be created
          if (lst.isSymbolicLink() || !lst.isDirectory()) return true;
        }
        return false;
      })());
    }
    return ancestorCache.get(dir);
  };
  await pool(selectedFiles, 32, async f => {
    const abs = path.join(target, f.rel);
    if (await ancestorBlocked(f.rel)) {
      existing.set(f.rel, { size: -1, hash: null, blocked: true });
      return;
    }
    try {
      const st = await fsp.lstat(abs);
      if (st.isSymbolicLink()) { existing.set(f.rel, { size: -1, hash: null, symlink: true }); return; }
      if (!st.isFile()) { existing.set(f.rel, { size: -1, hash: null, blocked: true }); return; }
      existing.set(f.rel, { size: st.size, hash: null, mode: st.mode & 0o7777 });
      // Hash every existing file, not only same-size ones: execution
      // compares expectedHash to refuse overwriting a file edited after
      // the preview, and a different-size file edited to another
      // same-size-as-before content would otherwise slip through.
      toHash.push(abs);
    } catch { /* does not exist: will be created */ }
  });
  const { hashes } = await hashFiles(toHash, opts);
  for (const [rel, e] of existing) {
    const abs = path.join(target, rel);
    if (hashes.has(abs)) e.hash = hashes.get(abs);
    else if (e.size >= 0 && !e.symlink && !e.blocked) {
      /* Existing file could not be hashed (unreadable): without an
         expectedHash, execution could not tell a post-preview edit
         from the previewed content and would overwrite it on size/
         mode alone. Block it in the preview instead of silently
         weakening the preview contract. */
      e.blocked = true;
    }
  }
  const cls = core.classifyRestore(selectedFiles, existing);
  const blocked = [...existing.entries()].filter(([, e]) => e.symlink || e.blocked).map(([rel]) => rel);
  // Record what the preview saw at each overwrite destination, so execution
  // can refuse if the target changed after the preview instead of silently
  // overwriting newer edits the user never confirmed losing.
  const overwrite = cls.overwrite.filter(f => !blocked.includes(f.rel))
    .map(f => ({ ...f, expectedSize: existing.get(f.rel).size,
      expectedHash: existing.get(f.rel).hash || null,
      expectedMode: existing.get(f.rel).mode }));
  return {
    snapshot: snapshotName, target, realTarget, files: selectedFiles,
    totalFiles: m.files.length, selectedCount: selectedFiles.length,
    selection: sel.patterns, encrypted: !!m.encrypted,
    passphrase: m.encrypted ? opts.passphrase : undefined,
    directories: selectedDirs,
    directoryModes: Object.fromEntries(Object.entries(m.directoryModes || {})
      .filter(([d]) => selectedDirs.includes(d))),
    create: cls.create, overwrite,
    identical: cls.identical, blocked,
    // Blocked destinations are never written; do not count their bytes.
    bytesToWrite: [...cls.create, ...overwrite].reduce((a, f) => a + f.size, 0),
  };
}

/* Execute restore. Overwrites only files listed in the preview plan; never
   deletes anything in the target. Verifies hashes after writing. */
async function executeRestore(profile, plan, opts = {}) {
  if (!core.SNAPSHOT_RE.test(plan.snapshot || '')) throw new Error('Invalid snapshot name.');
  const target = core.normPath(plan.target || '');
  if (!target || target === '/' || core.isForbiddenSystemPath(target))
    throw new Error('Choose a valid restore target folder.');
  plan = { ...plan, target };
  const snapDir = path.join(profileDir(profile), plan.snapshot);
  await assertNoRealOverlap(plan.target, snapDir,
    'Restore target and snapshot overlap after resolving symbolic links; refused.');
  const realSnap = await fsp.realpath(snapDir).catch(() => null);
  if (!realSnap) throw new Error('Snapshot folder is not available.');
  const createRels = new Set(plan.create.map(f => f.rel));
  const write = [...plan.create, ...plan.overwrite];
  const failures = [];
  let done = 0;
  // Refuse a symlinked destination root, and refuse if the root or any
  // ancestor now resolves somewhere other than where the preview saw it
  // (swapped for a link after the preview): writing there would escape
  // the folder the user confirmed. Checked before mkdir and again after,
  // so a swap racing the mkdir is caught before any file is written.
  const expectedReal = typeof plan.realTarget === 'string' && plan.realTarget
    ? plan.realTarget : await assertRestoreRoot(plan.target);
  if (await assertRestoreRoot(plan.target) !== expectedReal)
    throw new Error('Restore target changed since the preview; run the preview again.');
  await fsp.mkdir(plan.target, { recursive: true });
  const realTarget = await assertRestoreRoot(plan.target);
  if (realTarget !== expectedReal)
    throw new Error('Restore target changed since the preview; run the preview again.');
  // Pre-verify snapshot content BEFORE overwriting anything: a corrupt or
  // tampered snapshot file must never replace a good target file and only
  // be reported afterwards by the read-back check.
  let encryptionKey = null;
  if (plan.encrypted) {
    checkPassphrase(plan.passphrase || opts.passphrase, false);
    const m = await readManifest(snapDir, { passphrase: plan.passphrase || opts.passphrase });
    if (!m.ok) throw new Error(`Snapshot manifest is not trustworthy: ${m.errors.slice(0, 3).join(' ')}`);
    encryptionKey = m.key;
  }
  const snapCheck = await verifySnapshotDir(snapDir, write,
    encryptionKey ? { ...opts, encryptionKey } : opts);
  const snapBad = new Set([...snapCheck.mismatches, ...snapCheck.missing]);
  for (const rel of snapBad)
    failures.push({ rel, error: 'snapshot file does not match its manifest hash; not restored' });
  const writeOk = write.filter(f => !snapBad.has(f.rel));
  // "Already identical" was true at preview time. Re-hash those files:
  // one edited since the preview must be reported, not silently counted
  // as restored while the target keeps different bytes.
  let identicalVerified = 0;
  if (plan.identical.length) {
    const { hashes: idHashes } = await hashFiles(
      plan.identical.map(f => path.join(plan.target, f.rel)), opts);
    for (const f of plan.identical) {
      const dest = path.join(plan.target, f.rel);
      const lst = await fsp.lstat(dest).catch(() => null);
      /* Containment re-check: an ancestor swapped for a symbolic link
         after the preview would make the hash read an outside file
         and count it identical while the target itself holds nothing. */
      let contained = !!lst && lst.isFile() && !lst.isSymbolicLink();
      if (contained) {
        let cursor = plan.target;
        for (const seg of path.posix.dirname(f.rel).split('/').filter(s => s && s !== '.')) {
          cursor = path.join(cursor, seg);
          const ast = await fsp.lstat(cursor).catch(() => null);
          if (!ast || ast.isSymbolicLink() || !ast.isDirectory()) { contained = false; break; }
        }
      }
      const modeOk = !Number.isInteger(f.mode) ||
        (lst && lst.isFile() && !lst.isSymbolicLink() && (lst.mode & 0o7777) === f.mode);
      if (contained && idHashes.get(dest) === f.hash && modeOk) identicalVerified++;
      else failures.push({ rel: f.rel,
        error: 'file was identical at preview but changed since; not overwritten, run the preview again' });
    }
  }
  // Recreate recorded directories (empty ones included), refusing
  // symlinked ancestors exactly like file restore does.
  for (const rel of plan.directories || []) {
    if (opts.isCancelled && opts.isCancelled())
      throw Object.assign(new Error('Restore cancelled by user. Files already restored were kept.'), { cancelled: true });
    const rootStat = await fsp.lstat(plan.target).catch(() => null);
    if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory())
      throw new Error('Restore target changed since the preview; run the preview again.');
    const dest = path.join(plan.target, rel);
    let cursor = plan.target, bad = false;
    for (const seg of rel.split('/').filter(Boolean)) {
      cursor = path.join(cursor, seg);
      const lst = await fsp.lstat(cursor).catch(() => null);
      if (lst && (lst.isSymbolicLink() || !lst.isDirectory())) { bad = true; break; }
      if (!lst) break;
    }
    if (bad) { failures.push({ rel, error: 'directory path blocked by a file or symbolic link; refused' }); continue; }
    await fsp.mkdir(dest, { recursive: true }).catch(e =>
      failures.push({ rel, error: e.code || e.message }));
  }
  await pool(writeOk, 4, async f => {
    if (opts.isCancelled && opts.isCancelled())
      throw Object.assign(new Error('Restore cancelled by user. Files already restored were kept.'), { cancelled: true });
    const dest = path.join(plan.target, f.rel);
    try {
      // Refuse symlinked ancestors BEFORE creating anything: mkdir through a
      // symlink would create folders outside the target (found in simulation).
      // The root itself is re-checked too: it may have been swapped for a
      // link after the pre-flight check above.
      const rootStat = await fsp.lstat(plan.target).catch(() => null);
      if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory())
        throw new Error('Restore target changed since the preview; run the preview again.');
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
      if (createRels.has(f.rel) && lst)
        throw new Error('file appeared at the destination since the preview; run the preview again');
      if (!createRels.has(f.rel) && f.expectedSize !== undefined) {
        if (!lst) throw new Error('destination file disappeared since the preview; run the preview again');
        if (lst.size !== f.expectedSize)
          throw new Error('destination changed since the preview; run the preview again');
        if (Number.isInteger(f.expectedMode) && (lst.mode & 0o7777) !== f.expectedMode)
          throw new Error('destination changed since the preview; run the preview again');
        if (f.expectedHash) {
          const { hashes: cur } = await hashFilesNode([dest]);
          if (cur.get(dest) !== f.expectedHash)
            throw new Error('destination changed since the preview; run the preview again');
        }
      }
      const srcRel = encryptionKey ? f.blob : f.rel;
      if (!srcRel) throw new Error('Encrypted snapshot entry has no blob; refused.');
      const realSrc = await fsp.realpath(path.join(snapDir, srcRel)).catch(() => null);
      if (!realSrc || !core.isInside(realSrc, realSnap))
        throw new Error('Snapshot file resolves outside the snapshot; refused.');
      if (encryptionKey) {
        const h = await decryptBlob(path.join(snapDir, srcRel), encryptionKey, dest);
        if (h !== f.hash) {
          await fsp.rm(dest, { force: true }).catch(() => {});
          throw new Error('decrypted file does not match its manifest hash; not restored');
        }
      } else await copyFileAtomic(path.join(snapDir, f.rel), dest);
      // Mode/mtime through the fd chain, never a bare path: a segment
      // swapped for a link after the checks above must not redirect
      // chmod/utimes outside the approved target.
      await chmodUnderRoot(plan.target, realTarget, f.rel,
        Number.isInteger(f.mode) ? f.mode : null, f.mtimeMs || null, false);
    } catch (e) {
      if (e.cancelled) throw e;
      failures.push({ rel: f.rel, error: e.code || e.message });
    }
    if (opts.onProgress) opts.onProgress(++done, writeOk.length, f.rel);
  });
  if (opts.isCancelled && opts.isCancelled())
    throw Object.assign(new Error('Restore cancelled by user. Files already restored were kept.'), { cancelled: true });
  // Directory modes after all writes (deepest first), so a read-only or
  // private folder cannot block the restore itself. Only recorded
  // directories are touched, and never through a symbolic link.
  const dirModes = plan.directoryModes || {};
  for (const rel of [...(plan.directories || [])].sort((a, b) => b.length - a.length)) {
    if (!Number.isInteger(dirModes[rel])) continue;
    // Ancestor-walk + realpath containment + fd chain (chmodUnderRoot):
    // lstat on the final path alone resolves intermediate components,
    // so a pre-existing intermediate symlink would chmod a folder
    // outside the approved destination. A refused/missing folder is
    // reported, never silently chmod-ed through the link.
    try {
      await chmodUnderRoot(plan.target, realTarget, rel, dirModes[rel], null, true);
    } catch (e) {
      if (!failures.some(f => f.rel === rel))
        failures.push({ rel, error: `could not restore folder permissions: ${e.code || e.message}` });
    }
  }
  const failedRels = new Set(failures.map(f => f.rel));
  const check = writeOk.filter(f => !failedRels.has(f.rel));
  const { hashes } = await hashFiles(check.map(f => path.join(plan.target, f.rel)), opts);
  const mismatches = check.filter(f => hashes.get(path.join(plan.target, f.rel)) !== f.hash).map(f => f.rel);
  return { written: check.length - mismatches.length, failures, mismatches, identical: identicalVerified, blocked: plan.blocked };
}

/* Search file paths across every snapshot of a profile. Encrypted
   snapshots without a (correct) passphrase are counted as locked, and
   corrupt manifests as corrupt: neither is silently reported as
   "no matches". Results are capped with an honest truncated flag. */
async function searchSnapshots(profile, query, opts = {}) {
  const probe = core.searchFiles([], query, 1);
  if (!probe.ok) throw new Error(probe.errors.join(' '));
  const limit = Number.isInteger(opts.limit) && opts.limit >= 1 && opts.limit <= 1000
    ? opts.limit : 500;
  const snaps = await listSnapshots(profile);
  const results = [];
  let total = 0, locked = 0, corrupt = 0, searched = 0;
  for (const snap of snaps) {
    let m;
    try { m = await readManifest(snap.path, opts); }
    catch (e) {
      if (snap.encrypted) { locked++; continue; }
      corrupt++; continue;
    }
    if (!m.ok) { corrupt++; continue; }
    searched++;
    const r = core.searchFiles(m.files, query, 1000);
    total += r.total;
    for (const f of r.results)
      if (results.length < limit)
        results.push({ snapshot: snap.name, rel: f.rel, size: f.size,
          mtimeMs: f.mtimeMs, encrypted: !!snap.encrypted });
  }
  return { results, totalMatches: total, truncated: total > results.length,
    limit, searchedSnapshots: searched, lockedSnapshots: locked,
    corruptSnapshots: corrupt, totalSnapshots: snaps.length };
}

/* Retention preview: which snapshots the profile policy keeps and which
   it would prune, with reasons. Deletes nothing; pruning still needs
   the confirmed prune call (or the profile's explicit auto-apply). */
async function retentionPreview(profile) {
  const snaps = await listSnapshots(profile);
  const policy = profile.retention || { keepLast: profile.keepSnapshots || 10,
    keepDaily: 7, keepWeekly: 4, keepMonthly: 6, autoApply: false };
  const plan = core.retentionPlan(snaps, policy);
  if (!plan.ok) throw new Error(plan.errors.join(' '));
  return { policy, keep: plan.keep, prune: plan.prune,
    totalSnapshots: snaps.length };
}

/* Snapshots preserve directory modes, so a read-only folder (0500) would
   make its own snapshot undeletable for a normal user. Before a confirmed
   deletion (or partial cleanup), make directories writable again without
   ever following a symbolic link. */
async function makeRemovable(root) {
  const stack = [root];
  while (stack.length) {
    const cur = stack.pop();
    const st = await fsp.lstat(cur).catch(() => null);
    if (!st || st.isSymbolicLink() || !st.isDirectory()) continue;
    await fsp.chmod(cur, 0o700).catch(() => {});
    for (const name of await fsp.readdir(cur).catch(() => []))
      stack.push(path.join(cur, name));
  }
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
    try {
      await makeRemovable(full);
      await fsp.rm(full, { recursive: true, force: false });
      removed.push(name);
    } catch { refused.push(name); }
  }
  return { removed, refused };
}

module.exports = {
  MANIFEST, MAX_MANIFEST_BYTES, profileDir, listSnapshots, listPartials, readManifest, hashFiles, hashFilesNode,
  planBackup, executeBackup, verifySnapshot, verifySnapshotDir, planRestore, executeRestore,
  pruneSnapshots, freeBytes, killChildren, sourcePrefixes, realpathLoose, searchSnapshots, retentionPreview,
};
