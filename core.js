'use strict';
/* BackupForge core logic by A.R.J. Pure functions only: no filesystem access,
   so every rule here is unit-testable and shared by UI, engine, and tests. */

const MAX_NAME = 80, MAX_SOURCES = 32, MAX_EXCLUDES = 200, MAX_PATTERN = 300;
const MAX_MANIFEST_FILES = 2_000_000;
const ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const DEFAULT_EXCLUDES = ['.cache', 'node_modules', '.Trash', '*.tmp', '*.part', '.backupforge-partial*'];

function cleanText(v, max) {
  if (typeof v !== 'string') return '';
  return v.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
}
function slugId(name, taken) {
  let base = cleanText(name, MAX_NAME).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'profile';
  let id = base, n = 2;
  const set = new Set(taken || []);
  while (set.has(id)) id = `${base}-${n++}`;
  return id;
}
function isAbsPath(p) { return typeof p === 'string' && p.startsWith('/') && !p.includes('\0') && p.length <= 4096; }
function normPath(p) {
  if (!isAbsPath(p)) return null;
  const parts = [];
  for (const seg of p.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') { parts.pop(); continue; }
    parts.push(seg);
  }
  return '/' + parts.join('/');
}
/* Pseudo-filesystems and device trees are never valid backup sources,
   destinations, or restore targets, however the path is spelled. */
function isForbiddenSystemPath(p) {
  const n = normPath(p);
  if (!n) return true;
  return ['/proc', '/sys', '/dev'].some(r => n === r || n.startsWith(r + '/'));
}
function isInside(child, parent) {
  const c = normPath(child), p = normPath(parent);
  if (!c || !p) return false;
  return c === p || c.startsWith(p === '/' ? '/' : p + '/');
}

/* Glob: * = within segment, ** = across segments, ? = single char.
   A pattern without "/" matches any single path segment (file or folder name).
   A pattern with "/" matches against the whole relative path. */
function globToRegExp(pattern) {
  const pat = cleanText(pattern, MAX_PATTERN);
  if (!pat) return null;
  let re = '';
  for (let i = 0; i < pat.length; i++) {
    const ch = pat[i];
    if (ch === '*') {
      if (pat[i + 1] === '*') { re += '.*'; i++; if (pat[i + 1] === '/') i++; }
      else re += '[^/]*';
    } else if (ch === '?') re += '[^/]';
    else re += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp('^' + re + '$');
}
function compileExcludes(patterns) {
  const out = [];
  // Cap is explicit: callers must surface truncated instead of silently
  // dropping exclude rules beyond the limit.
  out.truncated = Array.isArray(patterns) && patterns.length > MAX_EXCLUDES;
  out.total = Array.isArray(patterns) ? patterns.length : 0;
  for (const raw of (Array.isArray(patterns) ? patterns : []).slice(0, MAX_EXCLUDES)) {
    const pat = cleanText(raw, MAX_PATTERN).replace(/^\/+|\/+$/g, '');
    if (!pat || pat.includes('..')) continue;
    const re = globToRegExp(pat);
    if (re) out.push({ pat, re, segment: !pat.includes('/') });
  }
  return out;
}
function isExcluded(relPath, compiled) {
  const rel = String(relPath || '').replace(/^\/+/, '');
  if (!rel) return false;
  const segs = rel.split('/');
  for (const { re, segment } of compiled) {
    if (segment) { if (segs.some(s => re.test(s))) return true; }
    else if (re.test(rel)) return true;
  }
  return false;
}

function validateProfile(input, takenIds) {
  const errors = [];
  const src = (input && typeof input === 'object') ? input : {};
  const name = cleanText(src.name, MAX_NAME);
  if (!name) errors.push('Profile name is required.');
  if (typeof src.name === 'string' && src.name.trim().length > MAX_NAME)
    errors.push(`Profile name is longer than ${MAX_NAME} characters; shorten it instead of truncating it silently.`);
  if (Array.isArray(src.sources) && src.sources.length > MAX_SOURCES)
    errors.push(`Too many source folders: ${src.sources.length} given, at most ${MAX_SOURCES} allowed. Extra sources are not silently dropped.`);
  if (Array.isArray(src.excludes) && src.excludes.length > MAX_EXCLUDES)
    errors.push(`Too many exclude patterns: ${src.excludes.length} given, at most ${MAX_EXCLUDES} allowed. Extra patterns are not silently dropped.`);
  const sources = [];
  for (const s of (Array.isArray(src.sources) ? src.sources : []).slice(0, MAX_SOURCES)) {
    const n = normPath(typeof s === 'string' ? s.trim() : '');
    if (!n) { errors.push(`Source is not a valid absolute path: ${cleanText(String(s), 120)}`); continue; }
    if (n === '/') { errors.push('Backing up the whole filesystem root is not allowed. Choose specific folders.'); continue; }
    if (isForbiddenSystemPath(n)) { errors.push(`Source is a system pseudo-filesystem and cannot be backed up: ${n}`); continue; }
    if (!sources.includes(n)) sources.push(n);
  }
  if (!sources.length) errors.push('Add at least one source folder.');
  for (let i = 0; i < sources.length; i++)
    for (let j = 0; j < sources.length; j++)
      if (i !== j && isInside(sources[i], sources[j]) && sources[i] !== sources[j])
        errors.push(`Source ${sources[i]} is already inside ${sources[j]}; remove the duplicate.`);
  const destination = normPath(typeof src.destination === 'string' ? src.destination.trim() : '');
  if (!destination) errors.push('Destination must be a valid absolute path.');
  else if (destination === '/') errors.push('Destination cannot be the filesystem root.');
  else if (isForbiddenSystemPath(destination)) errors.push('Destination cannot be inside /proc, /sys, or /dev.');
  else {
    for (const s of sources) {
      if (isInside(destination, s)) errors.push(`Destination is inside source ${s}; backups would copy themselves.`);
      if (isInside(s, destination)) errors.push(`Source ${s} is inside the destination; choose a separate destination.`);
    }
  }
  const excludes = [];
  for (const e of (Array.isArray(src.excludes) ? src.excludes : []).slice(0, MAX_EXCLUDES)) {
    const pat = cleanText(e, MAX_PATTERN).replace(/^\/+|\/+$/g, '');
    if (!pat) continue;
    if (pat.includes('..')) { errors.push(`Exclude pattern may not contain "..": ${pat}`); continue; }
    if (!excludes.includes(pat)) excludes.push(pat);
  }
  const sched = (src.schedule && typeof src.schedule === 'object') ? src.schedule : {};
  const frequency = ['manual', 'daily', 'weekly'].includes(sched.frequency) ? sched.frequency : 'manual';
  const time = /^([01]\d|2[0-3]):[0-5]\d$/.test(sched.time || '') ? sched.time : '20:00';
  const weekday = Number.isInteger(sched.weekday) && sched.weekday >= 0 && sched.weekday <= 6 ? sched.weekday : 0;
  const keep = Number.isInteger(src.keepSnapshots) ? Math.min(100, Math.max(1, src.keepSnapshots)) : 10;
  const id = (typeof src.id === 'string' && ID_RE.test(src.id)) ? src.id : slugId(name || 'profile', takenIds);
  const profile = {
    id, name, sources, destination: destination || '', excludes,
    schedule: { frequency, time, weekday },
    keepSnapshots: keep,
    verifyAfterBackup: src.verifyAfterBackup !== false,
    createdAt: typeof src.createdAt === 'string' ? src.createdAt : new Date().toISOString(),
    lastRunAt: typeof src.lastRunAt === 'string' ? src.lastRunAt : null,
    lastSnapshot: typeof src.lastSnapshot === 'string' && /^[0-9A-Za-z._-]+$/.test(src.lastSnapshot) ? src.lastSnapshot : null,
  };
  return { ok: errors.length === 0, errors, profile };
}

/* Next scheduled time strictly after `from` (Date). Returns Date or null. */
function nextDue(schedule, from) {
  if (!schedule || schedule.frequency === 'manual') return null;
  const [h, m] = (schedule.time || '20:00').split(':').map(Number);
  const d = new Date(from); d.setSeconds(0, 0); d.setHours(h, m, 0, 0);
  if (schedule.frequency === 'daily') {
    if (d <= from) d.setDate(d.getDate() + 1);
    return d;
  }
  // weekly: weekday 0=Sunday
  let add = (schedule.weekday - d.getDay() + 7) % 7;
  d.setDate(d.getDate() + add);
  if (d <= from) d.setDate(d.getDate() + 7);
  return d;
}
function scheduleState(profile, now) {
  const due = nextDue(profile.schedule, now);
  if (!due) return { state: 'manual', nextDue: null, overdue: false };
  const last = profile.lastRunAt ? new Date(profile.lastRunAt) : null;
  // Overdue if a scheduled slot passed since the last run (or since creation).
  const anchor = last || new Date(profile.createdAt);
  const slotAfterAnchor = nextDue(profile.schedule, anchor);
  const overdue = !!(slotAfterAnchor && slotAfterAnchor <= now);
  return { state: overdue ? 'overdue' : 'scheduled', nextDue: due.toISOString(), overdue };
}

/* Classify scanned files against the previous snapshot manifest.
   scan: [{rel, size, mtimeMs, hash?}]  prev: Map rel -> {size, mtimeMs, hash}
   A file is unchanged only when size matches AND (hash matches, or hash is
   unknown on both sides and mtime matches). Hash always wins over mtime. */
function classify(scan, prev) {
  const out = { added: [], changed: [], unchanged: [], bytesToCopy: 0, bytesTotal: 0 };
  for (const f of scan) {
    out.bytesTotal += f.size || 0;
    const p = prev.get(f.rel);
    if (!p) { out.added.push(f); out.bytesToCopy += f.size || 0; continue; }
    let same;
    if (f.hash && p.hash) same = f.hash === p.hash && f.size === p.size;
    else same = f.size === p.size && Math.round(f.mtimeMs || 0) === Math.round(p.mtimeMs || 0);
    if (same) out.unchanged.push(f);
    else { out.changed.push(f); out.bytesToCopy += f.size || 0; }
  }
  const seen = new Set(scan.map(f => f.rel));
  out.removedSinceLast = [...prev.keys()].filter(rel => !seen.has(rel));
  return out;
}

/* Manifest safety: relative paths from a manifest are untrusted input.
   Reject absolute paths, traversal, NUL, empty segments, backslashes. */
function safeRelPath(rel) {
  if (typeof rel !== 'string' || !rel || rel.length > 4096 || rel.includes('\0') || rel.includes('\\')) return null;
  if (rel.startsWith('/')) return null;
  const parts = rel.split('/');
  for (const seg of parts) if (!seg || seg === '.' || seg === '..') return null;
  return parts.join('/');
}
function sanitizeManifest(raw, limit = MAX_MANIFEST_FILES) {
  const errors = [];
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.files))
    return { ok: false, errors: ['Manifest is missing its file list.'], files: [], truncated: false, totalFiles: 0 };
  const truncated = raw.files.length > limit;
  if (truncated)
    errors.push(`Manifest lists ${raw.files.length} files, above the ${limit}-file safety cap; refusing to trust a truncated file list.`);
  const files = [], seen = new Set();
  for (const f of raw.files.slice(0, limit)) {
    if (!f || typeof f !== 'object') { errors.push('Manifest contains a non-object entry.'); continue; }
    const rel = safeRelPath(f.rel);
    if (!rel) { errors.push(`Unsafe path in manifest rejected: ${cleanText(String(f.rel), 120)}`); continue; }
    if (seen.has(rel)) { errors.push(`Duplicate path in manifest rejected: ${rel}`); continue; }
    seen.add(rel);
    const size = Number.isSafeInteger(f.size) && f.size >= 0 ? f.size : null;
    const hash = typeof f.hash === 'string' && /^[0-9a-f]{64}$/.test(f.hash) ? f.hash : null;
    if (size === null || !hash) { errors.push(`Manifest entry lacks a valid size or SHA-256 hash: ${rel}`); continue; }
    files.push({ rel, size, hash, mtimeMs: Number.isFinite(f.mtimeMs) ? f.mtimeMs : 0 });
  }
  return { ok: errors.length === 0, errors, files, truncated, totalFiles: raw.files.length };
}

/* Restore preview classification. existing: Map rel -> {size, hash?} */
function classifyRestore(manifestFiles, existing) {
  const out = { create: [], overwrite: [], identical: [], bytesToWrite: 0 };
  for (const f of manifestFiles) {
    const e = existing.get(f.rel);
    if (!e) { out.create.push(f); out.bytesToWrite += f.size; }
    else if (e.hash && e.hash === f.hash && e.size === f.size) out.identical.push(f);
    else { out.overwrite.push(f); out.bytesToWrite += f.size; }
  }
  return out;
}

function formatBytes(n) {
  if (!Number.isFinite(n) || n < 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let v = n, i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v >= 100 || i === 0 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}
function snapshotName(date) {
  const d = date instanceof Date ? date : new Date(date);
  const p = (x, l = 2) => String(x).padStart(l, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}
const SNAPSHOT_RE = /^\d{4}-\d{2}-\d{2}_\d{6}(-\d+)?$/;

/* Pro / sponsor architecture placeholder. Entitlements are data only;
   there is no checkout, wallet, or payment code in this build. */
const ENTITLEMENTS = {
  free: ['profiles', 'incremental-backup', 'hash-verify', 'restore-preview', 'exclude-rules', 'schedule-info'],
  pro: ['encrypted-snapshots', 'remote-destinations', 'retention-policies', 'priority-support'],
};
function hasEntitlement(plan, feature) {
  if (plan === 'pro') return ENTITLEMENTS.free.includes(feature) || ENTITLEMENTS.pro.includes(feature);
  return ENTITLEMENTS.free.includes(feature);
}

module.exports = {
  MAX_NAME, MAX_SOURCES, MAX_EXCLUDES, MAX_MANIFEST_FILES, DEFAULT_EXCLUDES, ID_RE, SNAPSHOT_RE, ENTITLEMENTS,
  cleanText, slugId, normPath, isInside, isForbiddenSystemPath, globToRegExp, compileExcludes, isExcluded,
  validateProfile, nextDue, scheduleState, classify, safeRelPath, sanitizeManifest,
  classifyRestore, formatBytes, snapshotName, hasEntitlement,
};
