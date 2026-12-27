'use strict';
/* BackupForge core logic by A.R.J. Pure functions only: no filesystem access,
   so every rule here is unit-testable and shared by UI, engine, and tests. */

const MAX_NAME = 80, MAX_SOURCES = 32, MAX_EXCLUDES = 200, MAX_PATTERN = 300;
const MAX_PROFILES = 200;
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
    if (ch === '*' && pat[i + 1] === '*') {
      // ** crosses whole segments only: **/foo must not match xfoo and
      // a/**/b must not match a/xb (over-excluding silently drops files
      // from the backup that the rule never named).
      if (pat[i + 2] === '/') { re += '(?:.*/)?'; i += 2; }
      else if (i > 0 && pat[i - 1] === '/' && i + 2 === pat.length) {
        re = re.slice(0, -1) + '(?:/.*)?'; i++;
      } else { re += '.*'; i++; }
    } else if (ch === '*') re += '[^/]*';
    else if (ch === '?') re += '[^/]';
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
    if (typeof e === 'string' && e.trim().length > MAX_PATTERN) {
      errors.push(`Exclude pattern is longer than ${MAX_PATTERN} characters; shorten it instead of truncating it silently.`);
      continue;
    }
    const pat = cleanText(e, MAX_PATTERN).replace(/^\/+|\/+$/g, '');
    if (!pat) continue;
    if (pat.includes('..')) { errors.push(`Exclude pattern may not contain "..": ${pat}`); continue; }
    if (!excludes.includes(pat)) excludes.push(pat);
  }
  const sched = (src.schedule && typeof src.schedule === 'object') ? src.schedule : {};
  // Provided-but-invalid schedule/keep values are errors, never silently
  // replaced with defaults the user did not choose (cap-honesty law).
  if (sched.frequency !== undefined && !['manual', 'daily', 'weekly'].includes(sched.frequency))
    errors.push('Schedule frequency must be manual, daily, or weekly.');
  if (sched.time !== undefined && !/^([01]\d|2[0-3]):[0-5]\d$/.test(sched.time || ''))
    errors.push('Schedule time must be HH:MM between 00:00 and 23:59.');
  if (sched.weekday !== undefined &&
      !(Number.isInteger(sched.weekday) && sched.weekday >= 0 && sched.weekday <= 6))
    errors.push('Schedule weekday must be a whole number from 0 (Sunday) to 6 (Saturday).');
  if (src.keepSnapshots !== undefined &&
      !(Number.isInteger(src.keepSnapshots) && src.keepSnapshots >= 1 && src.keepSnapshots <= 100))
    errors.push('Snapshots to keep must be a whole number from 1 to 100; it is not silently clamped.');
  const enc = (src.encryption && typeof src.encryption === 'object') ? src.encryption : {};
  if (src.encryption !== undefined && (typeof src.encryption !== 'object' || src.encryption === null || Array.isArray(src.encryption) ||
      (enc.enabled !== undefined && typeof enc.enabled !== 'boolean')))
    errors.push('Encryption setting must be an object with a true/false enabled flag.');
  const encryptionEnabled = enc.enabled === true;
  if (encryptionEnabled && sched.frequency !== undefined && sched.frequency !== 'manual')
    errors.push('Encrypted snapshots need a passphrase typed in the app, so an encrypted profile cannot run on a schedule. Choose Manual only, or turn encryption off. The passphrase is never stored.');
  const ret = (src.retention && typeof src.retention === 'object' && !Array.isArray(src.retention)) ? src.retention : {};
  if (src.retention !== undefined && (typeof src.retention !== 'object' || src.retention === null || Array.isArray(src.retention)))
    errors.push('Retention policy must be an object.');
  const retRanges = { keepLast: [1, 100], keepDaily: [0, 366], keepWeekly: [0, 104], keepMonthly: [0, 120] };
  for (const [k, [lo, hi]] of Object.entries(retRanges))
    if (ret[k] !== undefined && !(Number.isInteger(ret[k]) && ret[k] >= lo && ret[k] <= hi))
      errors.push(`Retention ${k} must be a whole number from ${lo} to ${hi}; it is not silently clamped.`);
  if (ret.autoApply !== undefined && typeof ret.autoApply !== 'boolean')
    errors.push('Retention auto-apply must be true or false.');
  const frequency = ['manual', 'daily', 'weekly'].includes(sched.frequency) ? sched.frequency : 'manual';
  const time = /^([01]\d|2[0-3]):[0-5]\d$/.test(sched.time || '') ? sched.time : '20:00';
  const weekday = Number.isInteger(sched.weekday) && sched.weekday >= 0 && sched.weekday <= 6 ? sched.weekday : 0;
  const keep = Number.isInteger(src.keepSnapshots) ? Math.min(100, Math.max(1, src.keepSnapshots)) : 10;
  const id = (typeof src.id === 'string' && ID_RE.test(src.id)) ? src.id : slugId(name || 'profile', takenIds);
  const profile = {
    id, name, sources, destination: destination || '', excludes,
    schedule: { frequency, time, weekday },
    keepSnapshots: keep,
    encryption: { enabled: encryptionEnabled },
    retention: {
      keepLast: Number.isInteger(ret.keepLast) ? ret.keepLast : keep,
      keepDaily: Number.isInteger(ret.keepDaily) ? ret.keepDaily : 7,
      keepWeekly: Number.isInteger(ret.keepWeekly) ? ret.keepWeekly : 4,
      keepMonthly: Number.isInteger(ret.keepMonthly) ? ret.keepMonthly : 6,
      autoApply: ret.autoApply === true,
    },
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

/* What must happen to the systemd timer when a profile is saved.
   Installing a timer is an explicit user action (Schedule view), so a
   save never creates one from nothing; but once a timer IS installed
   it must track the profile: a schedule edit reinstalls it with the
   new time, and switching to Manual only removes it (otherwise the
   old timer keeps firing headless backups the user turned off).
   Returns 'install' | 'remove' | null. Pure. */
function timerSyncAction(previousSchedule, newSchedule, timerInstalled) {
  if (!timerInstalled || !newSchedule) return null;
  if (newSchedule.frequency === 'manual') return 'remove';
  const prev = previousSchedule || {};
  const changed = prev.frequency !== newSchedule.frequency ||
    prev.time !== newSchedule.time ||
    (newSchedule.frequency === 'weekly' && prev.weekday !== newSchedule.weekday);
  return changed ? 'install' : null;
}

/* Store merging between the GUI process and a scheduled headless run.
   They share one JSON store but have separate memories: the headless run
   loads the store, backs up for minutes, and must never write its stale
   copy back over profile/settings edits the user made in the GUI
   meanwhile. A scheduled run owns only its profile's lastRunAt/
   lastSnapshot and its history entry; everything else in the fresh
   on-disk store wins. A profile deleted in the GUI during the run is
   not resurrected. Pure: inputs are not mutated. */
function mergeScheduledRun(diskStore, update) {
  const disk = diskStore && typeof diskStore === 'object' ? diskStore : {};
  const profiles = (Array.isArray(disk.profiles) ? disk.profiles : []).map(p =>
    p && update && p.id === update.profileId &&
      typeof update.lastRunAt === 'string'
      /* Only a completed run moves lastRunAt/lastSnapshot. A failed
         scheduled run merges just its history entry, so the profile
         stays overdue instead of looking backed up. */
      ? { ...p, lastRunAt: update.lastRunAt, lastSnapshot: update.lastSnapshot }
      : p);
  const history = update && update.historyEntry
    ? [update.historyEntry, ...(Array.isArray(disk.history) ? disk.history : [])].slice(0, 200)
    : (Array.isArray(disk.history) ? disk.history.slice(0, 200) : []);
  return {
    profiles, history,
    settings: disk.settings && typeof disk.settings === 'object' ? { ...disk.settings } : { reduceMotion: false },
    profileFound: profiles.some(p => p && update && p.id === update.profileId),
  };
}
/* The mirror image for GUI saves: the GUI owns profiles/settings, but a
   scheduled run that finished while the GUI was open owns the newer
   lastRunAt/lastSnapshot and its history entries. Adopt those from disk
   before writing, so a GUI save cannot erase the scheduled run's record.
   Disk-only profiles (deleted in the GUI) are never resurrected. */
function historyKey(e) {
  return e && typeof e === 'object'
    ? `${e.at || ''}|${e.kind || ''}|${e.profile || ''}|${e.detail || ''}` : String(e);
}
function adoptNewerRunState(memoryStore, diskStore) {
  const memory = memoryStore && typeof memoryStore === 'object' ? memoryStore : {};
  const disk = diskStore && typeof diskStore === 'object' ? diskStore : {};
  const diskById = new Map((Array.isArray(disk.profiles) ? disk.profiles : [])
    .filter(p => p && typeof p.id === 'string').map(p => [p.id, p]));
  const profiles = (Array.isArray(memory.profiles) ? memory.profiles : []).map(p => {
    const d = p && diskById.get(p.id);
    if (d && typeof d.lastRunAt === 'string' &&
        (typeof p.lastRunAt !== 'string' || d.lastRunAt > p.lastRunAt))
      return { ...p, lastRunAt: d.lastRunAt, lastSnapshot: d.lastSnapshot };
    return p;
  });
  const seen = new Set();
  const history = [];
  for (const e of [...(Array.isArray(memory.history) ? memory.history : []),
                   ...(Array.isArray(disk.history) ? disk.history : [])]) {
    const k = historyKey(e);
    if (seen.has(k)) continue;
    seen.add(k); history.push(e);
  }
  history.sort((a, b) => String((b && b.at) || '').localeCompare(String((a && a.at) || '')));
  return {
    profiles, history: history.slice(0, 200),
    settings: memory.settings && typeof memory.settings === 'object'
      ? { ...memory.settings } : { reduceMotion: false },
  };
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
    // A permission-only change (chmod) is a real change: hardlinking the
    // previous snapshot file would silently keep the old mode. Unknown
    // modes (older manifests) do not force a copy here; the engine checks
    // the previous file's actual mode before linking.
    if (same && Number.isInteger(f.mode) && Number.isInteger(p.mode) && f.mode !== p.mode)
      same = false;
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
function validMode(m) { return Number.isInteger(m) && m >= 0 && m <= 0o7777; }
function sanitizeManifest(raw, limit = MAX_MANIFEST_FILES) {
  const errors = [];
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.files))
    return { ok: false, errors: ['Manifest is missing its file list.'], files: [], directories: [], directoryModes: {}, truncated: false, totalFiles: 0 };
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
    if (f.mode !== undefined && !validMode(f.mode)) {
      errors.push(`Manifest entry has an invalid permission mode: ${rel}`); continue;
    }
    if (f.mtimeMs !== undefined &&
        !(Number.isFinite(f.mtimeMs) && f.mtimeMs >= 0 && f.mtimeMs <= 253402300799999)) {
      errors.push(`Manifest entry has an invalid modification time: ${rel}`); continue;
    }
    if (f.blob !== undefined && !(typeof f.blob === 'string' && /^data\/[0-9a-f]{64}\.bfenc$/.test(f.blob))) {
      errors.push(`Manifest entry has an unsafe encrypted-blob path: ${rel}`); continue;
    }
    files.push({ rel, size, hash, mtimeMs: Number.isFinite(f.mtimeMs) ? f.mtimeMs : 0,
      ...(f.mode !== undefined ? { mode: f.mode } : {}),
      ...(f.blob !== undefined ? { blob: f.blob } : {}) });
  }
  // Directories (incl. empty ones) are recorded so restore recreates the
  // folder structure, not only files. Older manifests have none.
  const directories = [], seenDirs = new Set();
  const rawDirs = Array.isArray(raw.directories) ? raw.directories : [];
  if (rawDirs.length > limit)
    errors.push(`Manifest lists ${rawDirs.length} directories, above the ${limit} safety cap; refusing to trust it.`);
  for (const d of rawDirs.slice(0, limit)) {
    const rel = safeRelPath(d);
    if (!rel) { errors.push(`Unsafe directory path in manifest rejected: ${cleanText(String(d), 120)}`); continue; }
    if (seenDirs.has(rel)) { errors.push(`Duplicate directory path in manifest rejected: ${rel}`); continue; }
    seenDirs.add(rel);
    directories.push(rel);
  }
  // Directory permission modes travel in a side map so the directories
  // list stays plain strings (older builds keep reading newer manifests).
  const directoryModes = {};
  if (raw.directoryModes !== undefined) {
    if (!raw.directoryModes || typeof raw.directoryModes !== 'object' || Array.isArray(raw.directoryModes))
      errors.push('Manifest directory modes are not an object.');
    else for (const [rel, mode] of Object.entries(raw.directoryModes)) {
      if (!seenDirs.has(rel) || !validMode(mode)) {
        errors.push(`Manifest has an invalid directory mode entry: ${cleanText(rel, 120)}`);
        continue;
      }
      directoryModes[rel] = mode;
    }
  }
  // A path cannot be both a file and a folder, and no file may live
  // under another file: such a manifest can never restore cleanly and
  // must be refused up front instead of failing halfway through.
  const fileSet = new Set(files.map(f => f.rel));
  const ancestorIsFile = rel => {
    const parts = rel.split('/');
    for (let i = 1; i < parts.length; i++)
      if (fileSet.has(parts.slice(0, i).join('/'))) return true;
    return false;
  };
  for (const f of files)
    if (ancestorIsFile(f.rel)) errors.push(`Manifest file lives under another file: ${f.rel}`);
  for (const d of directories) {
    if (fileSet.has(d)) errors.push(`Manifest path is both a file and a directory: ${d}`);
    else if (ancestorIsFile(d)) errors.push(`Manifest directory lives under a file: ${d}`);
  }
  return { ok: errors.length === 0, errors, files, directories, directoryModes, truncated, totalFiles: raw.files.length };
}

/* Restore preview classification. existing: Map rel -> {size, hash?} */
function classifyRestore(manifestFiles, existing) {
  const out = { create: [], overwrite: [], identical: [], bytesToWrite: 0 };
  for (const f of manifestFiles) {
    const e = existing.get(f.rel);
    if (!e) { out.create.push(f); out.bytesToWrite += f.size; }
    else if (e.hash && e.hash === f.hash && e.size === f.size &&
             !(Number.isInteger(f.mode) && Number.isInteger(e.mode) && f.mode !== e.mode))
      out.identical.push(f);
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

/* Retention (grandfather-father-son): keep the newest snapshot always,
   the newest keepLast snapshots, and the newest snapshot of each of the
   most recent keepDaily days / keepWeekly ISO weeks / keepMonthly months
   that have snapshots. Everything else is listed for pruning; this pure
   function deletes nothing. Invalid policy values are errors, never
   silently clamped. Snapshot dates come from createdAt, else the name. */
function snapshotDate(snap) {
  if (snap && typeof snap.createdAt === 'string') {
    const d = new Date(snap.createdAt);
    if (Number.isFinite(d.getTime())) return d;
  }
  const m = /^(\d{4})-(\d{2})-(\d{2})_(\d{2})(\d{2})(\d{2})/.exec((snap && snap.name) || '');
  return m ? new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) : null;
}
function retentionPlan(snapshots, policy) {
  const pol = policy && typeof policy === 'object' ? policy : {};
  const ranges = { keepLast: [1, 100], keepDaily: [0, 366], keepWeekly: [0, 104], keepMonthly: [0, 120] };
  const errors = [];
  for (const [k, [lo, hi]] of Object.entries(ranges))
    if (!(Number.isInteger(pol[k]) && pol[k] >= lo && pol[k] <= hi))
      errors.push(`Retention ${k} must be a whole number from ${lo} to ${hi}.`);
  if (errors.length) return { ok: false, errors, keep: [], prune: [] };
  const dated = (Array.isArray(snapshots) ? snapshots : [])
    .filter(s => s && typeof s.name === 'string' && SNAPSHOT_RE.test(s.name))
    .map(s => ({ name: s.name, date: snapshotDate(s) }))
    .filter(s => s.date)
    .sort((a, b) => b.date - a.date || b.name.localeCompare(a.name));
  const reasons = new Map();
  const keep = (name, why) => {
    if (!reasons.has(name)) reasons.set(name, []);
    if (!reasons.get(name).includes(why)) reasons.get(name).push(why);
  };
  if (dated.length) keep(dated[0].name, 'newest snapshot (always kept)');
  dated.slice(0, pol.keepLast).forEach(s => keep(s.name, `among newest ${pol.keepLast}`));
  const bucket = (keyFn, limit, label) => {
    const seen = new Set(); let used = 0;
    for (const s of dated) {
      const k = keyFn(s.date);
      if (seen.has(k)) continue;
      seen.add(k);
      if (used++ < limit) keep(s.name, label);
    }
  };
  const pad = n => String(n).padStart(2, '0');
  bucket(d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`,
    pol.keepDaily, 'daily retention');
  bucket(d => { // ISO week key
    const t = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
    const day = (t.getUTCDay() + 6) % 7;
    t.setUTCDate(t.getUTCDate() - day + 3);
    const firstThu = new Date(Date.UTC(t.getUTCFullYear(), 0, 4));
    const week = 1 + Math.round(((t - firstThu) / 86400000 - 3 +
      ((firstThu.getUTCDay() + 6) % 7)) / 7);
    return `${t.getUTCFullYear()}-W${pad(week)}`;
  }, pol.keepWeekly, 'weekly retention');
  bucket(d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}`,
    pol.keepMonthly, 'monthly retention');
  return {
    ok: true, errors: [],
    keep: dated.filter(s => reasons.has(s.name))
      .map(s => ({ name: s.name, reasons: reasons.get(s.name) })),
    prune: dated.filter(s => !reasons.has(s.name)).map(s => s.name),
  };
}

/* Selective restore selection: each pattern is an exact relative path,
   a folder prefix (matches everything under it), or a glob with the same
   rules as exclude patterns. Absolute/traversal patterns are errors. */
function selectFiles(files, patterns) {
  const pats = Array.isArray(patterns) ? patterns : [];
  const errors = [];
  if (pats.length > 200) errors.push('At most 200 selection patterns are allowed; extra patterns are not silently dropped.');
  const clean = [];
  for (const raw of pats.slice(0, 200)) {
    const pat = typeof raw === 'string' ? raw.trim().replace(/\/+$/, '') : '';
    if (!pat) continue;
    if (pat.length > 4096 || pat.startsWith('/') || pat.includes('\\') || pat.includes('\0') ||
        pat.split('/').some(seg => seg === '..' || seg === '.'))
      { errors.push(`Unsafe selection pattern rejected: ${cleanText(String(raw), 120)}`); continue; }
    clean.push(pat);
  }
  if (errors.length) return { ok: false, errors, selected: [], patterns: clean };
  if (!clean.length) return { ok: true, errors: [], selected: [...files], patterns: [] };
  const compiled = compileExcludes(clean);
  const selected = files.filter(f =>
    clean.some(pat => f.rel === pat || f.rel.startsWith(pat + '/')) ||
    isExcluded(f.rel, compiled));
  return { ok: true, errors: [], selected, patterns: clean };
}

/* Snapshot file search over manifest entries: every whitespace-separated
   token must appear in the relative path (case-insensitive). Results are
   capped explicitly with a truncated flag, never silently. */
function searchFiles(files, query, limit = 500) {
  const cap = Number.isInteger(limit) && limit >= 1 && limit <= 1000 ? limit : 500;
  const tokens = String(query || '').toLowerCase().split(/\s+/).filter(Boolean);
  if (!tokens.length) return { ok: false, errors: ['Type something to search for.'], results: [], total: 0, truncated: false };
  if (tokens.length > 20) return { ok: false, errors: ['Search with at most 20 words.'], results: [], total: 0, truncated: false };
  const matches = (Array.isArray(files) ? files : []).filter(f => {
    const rel = String(f.rel || '').toLowerCase();
    return tokens.every(t => rel.includes(t));
  });
  return { ok: true, errors: [], results: matches.slice(0, cap),
    total: matches.length, truncated: matches.length > cap };
}

/* Encrypted snapshots, retention policies, selective restore, and
   snapshot search are free. Entitlements are data only; no Pro checkout
   is configured. Support uses the official donate-page icon. */
const ENTITLEMENTS = {
  free: ['profiles', 'incremental-backup', 'hash-verify', 'restore-preview', 'exclude-rules', 'schedule-info',
    'encrypted-snapshots', 'retention-policies', 'selective-restore', 'snapshot-search'],
  pro: ['remote-destinations', 'priority-support'],
};
function hasEntitlement(plan, feature) {
  if (plan === 'pro') return ENTITLEMENTS.free.includes(feature) || ENTITLEMENTS.pro.includes(feature);
  return ENTITLEMENTS.free.includes(feature);
}

module.exports = {
  MAX_NAME, MAX_SOURCES, MAX_EXCLUDES, MAX_PROFILES, MAX_MANIFEST_FILES, DEFAULT_EXCLUDES, ID_RE, SNAPSHOT_RE, ENTITLEMENTS,
  cleanText, slugId, normPath, isInside, isForbiddenSystemPath, globToRegExp, compileExcludes, isExcluded,
  validateProfile, nextDue, scheduleState, classify, safeRelPath, sanitizeManifest, validMode,
  classifyRestore, formatBytes, snapshotName, hasEntitlement,
  mergeScheduledRun, adoptNewerRunState, timerSyncAction, retentionPlan, selectFiles, searchFiles, snapshotDate,
};
