'use strict';
/* BackupForge main process by A.R.J. Least-privilege IPC: the renderer can
   only call the named operations below, every payload is validated, plans are
   server-side tokens with expiry, and deletion requires an explicit
   confirmation flag that the UI sets only after a confirmation dialog. */
const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');
const { installBackLaw, killChildrenAndWait, waitUntil } = require('./back-law');
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { runChild, killChildTree } = require('./run-child');
const { JobClaim, FileJobLock, acquireFileLockWait } = require('./job-claim');
const core = require('./core');
const { DiskStoreWatcher } = require('./store-sync');
const engine = require('./engine');

const HOME = os.homedir();
let win = null;
const plans = new Map(); // token -> {kind, profileId, plan, expiresAt}
const jobs = new Map();  // jobId -> {cancelled:boolean, claim}
 /* Main-process single-active-job claim: backup/restore/prune/verify/
   plan/profile changes are refused while a job runs, before any plan
   token is consumed. Renderer button disabling is not the guard. */
const jobClaim = new JobClaim();
const children = new Set();

function helperPath() {
  const packaged = process.resourcesPath && path.join(process.resourcesPath, 'backupforge-hash');
  if (packaged && fs.existsSync(packaged)) return packaged;
  const local = path.join(__dirname, 'bin', 'backupforge-hash');
  return fs.existsSync(local) ? local : null;
}
const engineOpts = () => ({ helperPath: helperPath() });

/* ---------- persistent store (atomic JSON in userData) ---------- */
function storePath() { return path.join(app.getPath('userData'), 'backupforge-store.json'); }
function storeLockPath() { return path.join(app.getPath('userData'), 'backupforge-store.lock'); }
let store = { profiles: [], history: [], settings: { reduceMotion: false } };
/* Parse + sanitize a raw store record, or null when it is not a store.
   A corrupt/hand-edited store must not create duplicate profile ids
   (they would share a snapshot folder and timer unit) or unbounded
   profile counts. First occurrence wins. */
function parseStore(raw) {
  if (!raw || !Array.isArray(raw.profiles)) return null;
  const seenIds = new Set();
  return {
    profiles: raw.profiles
      .map(p => core.validateProfile(p, []).profile)
      .filter(p => p.name && p.sources.length && p.destination)
      .filter(p => !seenIds.has(p.id) && seenIds.add(p.id))
      .slice(0, core.MAX_PROFILES),
    history: Array.isArray(raw.history) ? raw.history.slice(0, 200) : [],
    settings: { reduceMotion: !!(raw.settings && typeof raw.settings === 'object' &&
      raw.settings.reduceMotion === true) },
  };
}
let storeWatcher = null;
function watcher() {
  if (!storeWatcher) storeWatcher = new DiskStoreWatcher(storePath(), parseStore);
  return storeWatcher;
}
async function loadStore() {
  // Stamp before reading, so a scheduled run finishing during startup
  // still differs from the recorded stamp and is adopted on the first
  // state read instead of being missed.
  const stamp = await DiskStoreWatcher.stampOfFile(storePath());
  try {
    const parsed = parseStore(JSON.parse(await fsp.readFile(storePath(), 'utf8')));
    if (parsed) store = parsed;
  } catch { /* first run or unreadable store: start clean, never crash */ }
  await watcher().noteCurrent(stamp);
}
/* Fresh on-disk store, or null when missing/unreadable/not a store.
   Used before every save so this process never overwrites a record the
   other process (GUI vs scheduled headless) wrote in the meantime. */
async function readDiskStore() {
  try { return parseStore(JSON.parse(await fsp.readFile(storePath(), 'utf8'))); }
  catch { return null; }
}
function readDiskStoreSync() {
  try { return parseStore(JSON.parse(fs.readFileSync(storePath(), 'utf8'))); }
  catch { return null; }
}
async function writeStoreFile(record) {
  await fsp.mkdir(path.dirname(storePath()), { recursive: true });
  const tmp = `${storePath()}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  try {
    await fsp.writeFile(tmp, JSON.stringify(record, null, 1), { encoding: 'utf8', flag: 'wx' });
    const stamp = await DiskStoreWatcher.stampOfFile(tmp);
    await fsp.rename(tmp, storePath());
    return stamp; // stamp of exactly the record this process wrote
  } catch (e) { await fsp.rm(tmp, { force: true }).catch(() => {}); throw e; }
}
let saveTimer = null, saveGen = 0, storeDirty = false;
let saveChain = Promise.resolve();
async function writeStore(gen) {
  // A newer save supersedes this one; never let an older pending write
  // land after (and overwrite) a newer record.
  if (gen !== saveGen) return;
  // Serialize the read-merge-write against the other process (a
  // scheduled headless run finishing at the same moment): adopt its
  // newer last-run/history from disk instead of overwriting them with
  // this process's older memory. The lock is held only for this save.
  const release = await acquireFileLockWait(storeLockPath(), 'store save');
  try {
    if (gen !== saveGen) return;
    const disk = await readDiskStore();
    if (disk) store = core.adoptNewerRunState(store, disk);
    const stamp = await writeStoreFile({ profiles: store.profiles, history: store.history, settings: store.settings });
    await watcher().noteCurrent(stamp);
    if (gen === saveGen) storeDirty = false;
  } finally { release(); }
}
function saveStore() {
  storeDirty = true;
  const gen = ++saveGen;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveChain = saveChain.catch(() => {}).then(() => writeStore(gen)).catch(() => {});
  }, 150);
}
/* Durable save for user-confirmed changes (profile save/delete,
   settings): the UI must not report "saved" while the only copy is a
   debounced write that a full disk would silently swallow. Rejects on
   failure so the caller surfaces it; storeDirty stays set for the
   quit-time flush retry. */
async function flushStore() {
  clearTimeout(saveTimer);
  storeDirty = true;
  const gen = ++saveGen;
  // Recover from an earlier failed save: chaining onto a rejected
  // promise would skip every later flush and rethrow the stale error.
  saveChain = saveChain.catch(() => {}).then(() => writeStore(gen));
  await saveChain;
}
function fileLock() {
  return new FileJobLock(path.join(app.getPath('userData'), 'backupforge-job.lock'));
}
/* The debounced save must not silently no-op on quit: flush synchronously
   (unique temp + rename) and invalidate any older in-flight write. */
function flushStoreSync() {
  clearTimeout(saveTimer);
  if (!storeDirty) return;
  saveGen++;
  // Best-effort store lock (held only milliseconds by the other
  // process); if it cannot be taken, still flush rather than lose the
  // record on quit, after adopting any newer scheduled-run state.
  const lock = new FileJobLock(storeLockPath());
  let locked = false;
  try { locked = lock.acquire('store save'); } catch {}
  try {
    const disk = readDiskStoreSync();
    if (disk) store = core.adoptNewerRunState(store, disk);
    fs.mkdirSync(path.dirname(storePath()), { recursive: true });
    const tmp = `${storePath()}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
    fs.writeFileSync(tmp, JSON.stringify(
      { profiles: store.profiles, history: store.history, settings: store.settings }, null, 1),
      { encoding: 'utf8', flag: 'wx' });
    const stamp = DiskStoreWatcher.stampOfFileSync(tmp);
    fs.renameSync(tmp, storePath());
    watcher().noteCurrentSync(stamp);
    storeDirty = false;
  } catch { /* last-resort flush; nothing safe left to do during quit */ }
  finally { if (locked) lock.release(); }
}
function logHistory(entry) {
  store.history.unshift({ at: new Date().toISOString(), ...entry });
  store.history = store.history.slice(0, 200);
  saveStore();
}
function getProfile(id) {
  if (typeof id !== 'string' || !core.ID_RE.test(id)) return null;
  return store.profiles.find(p => p.id === id) || null;
}
function publicProfile(p) {
  return { ...p, scheduleInfo: core.scheduleState(p, new Date()) };
}
function makePlanToken(kind, profileId, plan) {
  const token = crypto.randomBytes(16).toString('hex');
  plans.set(token, { kind, profileId, plan, expiresAt: Date.now() + 15 * 60 * 1000 });
  for (const [k, v] of plans) if (v.expiresAt < Date.now()) plans.delete(k);
  return token;
}
function takePlan(token, kind, profileId) {
  const entry = typeof token === 'string' ? plans.get(token) : null;
  if (!entry || entry.kind !== kind || entry.profileId !== profileId || entry.expiresAt < Date.now())
    throw new Error('This preview has expired. Run the preview again so you confirm exactly what will happen.');
  plans.delete(token);
  return entry.plan;
}
function sendProgress(jobId, done, total, rel) {
  if (win && !win.isDestroyed()) win.webContents.send('bf:progress', { jobId, done, total, rel: String(rel).slice(0, 300) });
}
const SUMMARY_LIMIT = 200;
function summarizePlan(plan) {
  const sample = arr => arr.slice(0, SUMMARY_LIMIT).map(f => ({ rel: f.rel, size: f.size }));
  return {
    previousSnapshot: plan.previousSnapshot,
    addedCount: plan.added.length, changedCount: plan.changed.length,
    unchangedCount: plan.unchanged.length, skippedCount: plan.skipped.length,
    removedCount: plan.removedSinceLast.length,
    bytesToCopy: plan.bytesToCopy, bytesTotal: plan.bytesTotal,
    destFreeBytes: plan.destFreeBytes, warnings: plan.warnings, hashEngine: plan.hashEngine, encrypted: !!plan.encrypted,
    sampleLimit: SUMMARY_LIMIT,
    added: sample(plan.added), addedTruncated: plan.added.length > SUMMARY_LIMIT,
    changed: sample(plan.changed), changedTruncated: plan.changed.length > SUMMARY_LIMIT,
    removed: plan.removedSinceLast.slice(0, SUMMARY_LIMIT),
    removedTruncated: plan.removedSinceLast.length > SUMMARY_LIMIT,
    skipped: plan.skipped.slice(0, SUMMARY_LIMIT),
    skippedTruncated: plan.skipped.length > SUMMARY_LIMIT,
  };
}

/* Passphrases and selections from the renderer are validated here and
   never logged or stored. A passphrase lives only in the in-memory
   preview plan (15 minutes) and the running job. */
function cleanPassphrase(v) {
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v !== 'string' || v.length > 1024)
    throw new Error('Passphrase must be text of at most 1024 characters.');
  return v;
}
function cleanSelection(v) {
  if (v === undefined || v === null) return [];
  const lines = Array.isArray(v) ? v : String(v).split('\n');
  if (lines.length > 200) throw new Error('At most 200 selection patterns are allowed.');
  return lines.map(x => String(x).slice(0, 4096)).filter(x => x.trim());
}
/* Explicit opt-in retention auto-apply, run only after a successful
   backup and never deleting the snapshot just created. Failures are
   reported to the caller/history, never hidden behind backup success. */
async function applyRetentionAuto(profile, protectSnapshot) {
  if (!profile.retention || profile.retention.autoApply !== true) return null;
  const preview = await engine.retentionPreview(profile);
  const targets = preview.prune.filter(n => n !== protectSnapshot);
  if (!targets.length) return { removed: [], refused: [] };
  const r = await engine.pruneSnapshots(profile, targets);
  logHistory({ kind: 'retention', profile: profile.name,
    detail: `Retention policy auto-applied after backup. Deleted: ${r.removed.join(', ') || 'none'}. Refused: ${r.refused.join(', ') || 'none'}.` });
  return r;
}

/* ---------- systemd user timer (schedule) ---------- */
function unitName(profile) { return `backupforge-${profile.id}`; }
function systemdDir() { return path.join(HOME, '.config', 'systemd', 'user'); }
function run(cmd, args, timeoutMs = 15000) {
  return runChild(cmd, args, { timeoutMs, children, maxOut: 200_000, maxErr: 200_000 });
}
function onCalendar(profile) {
  const [h, m] = profile.schedule.time.split(':');
  if (profile.schedule.frequency === 'daily') return `*-*-* ${h}:${m}:00`;
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  return `${days[profile.schedule.weekday]} *-*-* ${h}:${m}:00`;
}
async function assertSystemdDir() {
  const dir = systemdDir();
  await fsp.mkdir(dir, { recursive: true });
  const realHome = await fsp.realpath(HOME);
  if (await fsp.realpath(dir) !== path.join(realHome, '.config', 'systemd', 'user'))
    throw new Error('Refused symbolic link in the systemd user folder path.');
  return dir;
}
async function installTimer(profile) {
  if (profile.schedule.frequency === 'manual')
    throw new Error('This profile has a manual schedule. Choose daily or weekly first.');
  const exe = process.env.APPIMAGE || process.execPath;
  const dir = await assertSystemdDir();
  for (const ext of ['service', 'timer']) {
    const st = await fsp.lstat(path.join(dir, `${unitName(profile)}.${ext}`)).catch(() => null);
    if (st && st.isSymbolicLink()) throw new Error('Refused symbolic link in schedule unit path.');
  }
  // systemd expands % specifiers and parses quotes in ExecStart; escape
  // both so an install path containing % or " cannot break or redirect
  // the unit. Profile id is regex-validated in core.
  const exeEscaped = exe.replace(/%/g, '%%').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const service = `[Unit]\nDescription=BackupForge backup for profile ${profile.id}\n\n[Service]\nType=oneshot\nExecStart="${exeEscaped}" --backup-profile ${profile.id}\n`;
  const timer = `[Unit]\nDescription=BackupForge schedule for profile ${profile.id}\n\n[Timer]\nOnCalendar=${onCalendar(profile)}\nPersistent=true\n\n[Install]\nWantedBy=timers.target\n`;
  await fsp.writeFile(path.join(dir, `${unitName(profile)}.service`), service, 'utf8');
  await fsp.writeFile(path.join(dir, `${unitName(profile)}.timer`), timer, 'utf8');
  const reload = await run('systemctl', ['--user', 'daemon-reload']);
  const enable = await run('systemctl', ['--user', 'enable', '--now', `${unitName(profile)}.timer`]);
  const ok = reload.code === 0 && enable.code === 0;
  return {
    ok, unit: `${unitName(profile)}.timer`, onCalendar: onCalendar(profile),
    message: ok
      ? `Schedule timer installed and enabled (${onCalendar(profile)}). It runs BackupForge headlessly; your computer must be on at that time, and Persistent=true catches up after sleep or shutdown.`
      : `Timer files were written to ${dir}, but systemd could not enable them: ${(enable.err || reload.err || 'unknown error').trim().slice(0, 300)}`,
  };
}
function timerUnitPaths(profile) {
  const dir = systemdDir();
  return ['service', 'timer'].map(ext => path.join(dir, `${unitName(profile)}.${ext}`))
    .concat(path.join(dir, 'timers.target.wants', `${unitName(profile)}.timer`));
}
function anyTimerUnitExists(profile) {
  return timerUnitPaths(profile).some(p => {
    try { fs.lstatSync(p); return true; } catch { return false; }
  });
}
async function removeTimer(profile) {
  // Honest removal: never claim success while unit files or an enabled
  // timer remain. A leftover timer for a deleted profile would keep
  // firing (and could hijack a future profile reusing the id).
  // Nothing installed is already removed, not a failure: systemctl
  // disable/daemon-reload error on a unit that never existed (and on
  // machines without a user bus), which used to make every profile
  // deletion without a timer warn "removal incomplete".
  if (!anyTimerUnitExists(profile))
    return { ok: true, message: 'Schedule timer is not installed. The profile and its snapshots were not touched.' };
  const disable = await run('systemctl', ['--user', 'disable', '--now', `${unitName(profile)}.timer`]);
  const problems = [];
  const dir = await assertSystemdDir().catch(e => { problems.push(e.message); return null; });
  if (dir) for (const ext of ['service', 'timer']) {
    const file = path.join(dir, `${unitName(profile)}.${ext}`);
    const st = await fsp.lstat(file).catch(() => null);
    if (!st) continue;
    if (st.isSymbolicLink()) {
      problems.push(`${file} is a symbolic link and was not deleted; remove it manually.`);
      continue;
    }
    try { await fsp.rm(file, { force: true }); }
    catch (e) { problems.push(`Could not delete ${file}: ${e.code || e.message}`); }
    if (fs.existsSync(file)) problems.push(`${file} still exists after deletion.`);
  }
  if (dir) {
    // The enable symlink systemctl created; deleting the link itself
    // never follows it. A non-link there is not ours to remove.
    const wants = path.join(dir, 'timers.target.wants', `${unitName(profile)}.timer`);
    const wst = await fsp.lstat(wants).catch(() => null);
    if (wst && wst.isSymbolicLink())
      await fsp.rm(wants, { force: true }).catch(e =>
        problems.push(`Could not delete ${wants}: ${e.code || e.message}`));
    else if (wst) problems.push(`${wants} is not a symbolic link and was not deleted; remove it manually.`);
  }
  const reload = await run('systemctl', ['--user', 'daemon-reload']);
  if (reload.code !== 0)
    problems.push(`systemd daemon-reload failed: ${(reload.err || 'unknown error').trim().slice(0, 200)}`);
  /* A disable error with no unit files or enable link left (unit was
     never loaded) is not an incomplete removal. */
  if (disable.code !== 0 && !problems.length && anyTimerUnitExists(profile))
    problems.push(`systemd could not disable the timer: ${(disable.err || 'unknown error').trim().slice(0, 200)}`);
  if (problems.length)
    return { ok: false, message: `Schedule timer removal incomplete: ${problems.join(' ')} The profile and its snapshots were not touched.` };
  return { ok: true, message: 'Schedule timer removed. The profile and its snapshots were not touched.' };
}
function timerFileExists(profile) {
  return fs.existsSync(path.join(systemdDir(), `${unitName(profile)}.timer`));
}
async function timerStatus(profile) {
  const file = path.join(systemdDir(), `${unitName(profile)}.timer`);
  const installed = fs.existsSync(file);
  if (!installed) return { installed: false, active: false };
  const r = await run('systemctl', ['--user', 'is-active', `${unitName(profile)}.timer`], 8000);
  return { installed: true, active: r.out.trim() === 'active' };
}

/* ---------- IPC ---------- */
function handle(channel, fn) {
  ipcMain.handle(channel, async (_event, payload) => {
    try { return { ok: true, data: await fn(payload && typeof payload === 'object' ? payload : {}) }; }
    catch (e) { return { ok: false, error: String(e && e.message ? e.message : e).slice(0, 600) }; }
  });
}
function registerIpc() {
  handle('bf:state', async () => {
    // A scheduled headless run may have finished while this window was
    // open: adopt its last-run/history from disk (stamp-checked, and
    // never over unsaved GUI state) so run state and overdue flags are
    // current without a restart.
    const reloaded = await watcher().reloadIfChanged(store, { dirty: storeDirty });
    store = reloaded.store;
    return {
    profiles: store.profiles.map(publicProfile),
    history: store.history.slice(0, 50),
    historyTotal: store.history.length, historyLimit: 50,
    historyTruncated: store.history.length > 50,
    settings: store.settings,
    home: HOME,
    suggestions: ['Documents', 'Pictures', 'Desktop', 'Downloads']
      .map(n => path.join(HOME, n)).filter(p => fs.existsSync(p)),
    hashEngineAvailable: !!helperPath(),
    version: app.getVersion(),
    };
  });
  handle('bf:settings', async ({ reduceMotion }) => {
    store.settings.reduceMotion = reduceMotion === true;
    await flushStore();
    return store.settings;
  });
  handle('bf:pick-folder', async ({ title }) => {
    const r = await dialog.showOpenDialog(win, {
      title: core.cleanText(title, 80) || 'Choose a folder',
      properties: ['openDirectory', 'createDirectory'],
      defaultPath: HOME,
    });
    return { path: r.canceled || !r.filePaths.length ? null : r.filePaths[0] };
  });
  handle('bf:profile-save', ({ profile }) => jobClaim.run('profile save', async () => {
    const existing = profile && typeof profile.id === 'string' ? getProfile(profile.id) : null;
    const previousSchedule = existing ? existing.schedule : null;
    const taken = store.profiles.filter(p => !existing || p.id !== existing.id).map(p => p.id);
    const v = core.validateProfile(profile, taken);
    if (!v.ok) throw new Error(v.errors.join(' '));
    /* The store loader keeps at most MAX_PROFILES profiles; creating
       one more would report "saved" and then silently vanish on the
       next start. Refuse at the cap instead (edits always allowed). */
    if (!existing && store.profiles.length >= core.MAX_PROFILES)
      throw new Error(`Profile limit reached: at most ${core.MAX_PROFILES} profiles are kept. Delete a profile before creating another; nothing was saved.`);
    if (existing) {
      v.profile.createdAt = existing.createdAt;
      v.profile.lastRunAt = existing.lastRunAt;
      v.profile.lastSnapshot = existing.lastSnapshot;
      store.profiles = store.profiles.map(p => p.id === existing.id ? v.profile : p);
    } else store.profiles.push(v.profile);
    // Editing a profile invalidates its previews: a plan confirmed for the
    // old sources/destination must never execute against the new ones.
    for (const [k, entry] of plans) if (entry.profileId === v.profile.id) plans.delete(k);
    await flushStore();
    // An installed timer must track the saved schedule: reinstall with
    // the new time on a schedule edit, remove it on Manual only. The
    // profile is already saved, so a systemd failure is reported in
    // timerSync (never as a false "saved" or a false "save failed").
    let timerSync = null;
    const action = core.timerSyncAction(previousSchedule, v.profile.schedule,
      timerFileExists(v.profile));
    if (action) {
      const r = await (action === 'install' ? installTimer(v.profile) : removeTimer(v.profile))
        .catch(e => ({ ok: false, message: `Schedule timer ${action} failed: ${e.message || e}` }));
      timerSync = { action, ok: r.ok, message: r.message };
    }
    return { ...publicProfile(v.profile), timerSync };
  }));
  handle('bf:profile-delete', ({ id, confirmed }) => jobClaim.run('profile delete', async () => {
    const p = getProfile(id);
    if (!p) throw new Error('Profile not found.');
    if (confirmed !== true) throw new Error('Deleting a profile needs explicit confirmation.');
    const timer = await removeTimer(p)
      .catch(e => ({ ok: false, message: `Schedule timer removal failed: ${e.message || e}` }));
    for (const [k, entry] of plans) if (entry.profileId === p.id) plans.delete(k);
    store.profiles = store.profiles.filter(x => x.id !== p.id);
    logHistory({ kind: 'profile-deleted', profile: p.name,
      detail: `Profile removed. Snapshots on disk were kept.${timer.ok ? '' : ' ' + timer.message}` });
    await flushStore();
    return { deleted: p.id, timerOk: timer.ok,
      note: 'Profile removed. Existing snapshots on disk were kept and can be deleted manually.' +
        (timer.ok ? '' : ` Warning: ${timer.message}`) };
  }));
  handle('bf:plan-backup', ({ id, passphrase }) => jobClaim.run('backup preview', async () => {
    const p = getProfile(id);
    if (!p) throw new Error('Profile not found.');
    const plan = await engine.planBackup(p, { ...engineOpts(), passphrase: cleanPassphrase(passphrase) });
    return { token: makePlanToken('backup', p.id, plan), summary: summarizePlan(plan) };
  }));
  handle('bf:run-backup', async ({ id, token }) => {
    const p = getProfile(id);
    if (!p) throw new Error('Profile not found.');
    // Claim synchronously before consuming the single-use plan token, so
    // a busy refusal leaves the preview usable after the running job ends.
    const claim = jobClaim.claimOrThrow('backup');
    let releaseLock;
    try { releaseLock = fileLock().acquireOrThrow('backup'); }
    catch (e) { jobClaim.release(claim); throw e; }
    let plan;
    try { plan = takePlan(token, 'backup', p.id); }
    catch (e) { releaseLock(); jobClaim.release(claim); throw e; }
    const jobId = crypto.randomBytes(8).toString('hex');
    const job = { cancelled: false, claim };
    jobs.set(jobId, job);
    // Run async; renderer polls via progress events + completion event.
    (async () => {
      try {
        const result = await engine.executeBackup(p, plan, {
          ...engineOpts(),
          onProgress: (done, total, rel) => sendProgress(jobId, done, total, rel),
          isCancelled: () => job.cancelled,
        });
        // Re-fetch: a store save during the backup may have adopted a
        // scheduled run's record and replaced the profile object.
        const current = getProfile(p.id) || p;
        current.lastRunAt = new Date().toISOString();
        current.lastSnapshot = result.snapshot;
        saveStore();
        logHistory({ kind: 'backup', profile: p.name, detail: `Snapshot ${result.snapshot}: ${result.fileCount} files, ${result.copied} copied, ${result.linked} linked${result.encrypted ? ', encrypted' : ''}${result.skippedTotal ? `, ${result.skippedTotal} skipped by rule/link` : ''}, verified ${result.verify ? (result.verify.ok ? 'OK' : 'FAILED') : 'skipped'}.` });
        try {
          const retention = await applyRetentionAuto(current, result.snapshot);
          if (retention) result.retention = retention;
        } catch (e) {
          result.retentionError = String(e.message || e).slice(0, 300);
          logHistory({ kind: 'retention-failed', profile: p.name, detail: `Retention auto-apply failed after snapshot ${result.snapshot}: ${result.retentionError}` });
        }
        if (win && !win.isDestroyed()) win.webContents.send('bf:job-done', { jobId, ok: true, result });
      } catch (e) {
        logHistory({ kind: 'backup-failed', profile: p.name, detail: String(e.message || e).slice(0, 300) });
        if (win && !win.isDestroyed()) win.webContents.send('bf:job-done', { jobId, ok: false, error: String(e.message || e).slice(0, 600), cancelled: !!e.cancelled });
      } finally { jobs.delete(jobId); releaseLock(); jobClaim.release(claim); }
    })();
    return { jobId };
  });
  handle('bf:job-cancel', async ({ jobId }) => {
    const job = jobs.get(jobId);
    if (job) { job.cancelled = true; if (job.claim) job.claim.cancelled = true; }
    return { cancelling: !!job };
  });
  handle('bf:snapshots', async ({ id }) => {
    const p = getProfile(id);
    if (!p) throw new Error('Profile not found.');
    return { snapshots: await engine.listSnapshots(p),
      partials: await engine.listPartials(p), profileDir: engine.profileDir(p) };
  });
  handle('bf:verify', ({ id, snapshot, passphrase }) => jobClaim.run('verification', async () => {
    const p = getProfile(id);
    if (!p) throw new Error('Profile not found.');
    const r = await engine.verifySnapshot(p, snapshot, { ...engineOpts(), passphrase: cleanPassphrase(passphrase) });
    logHistory({ kind: 'verify', profile: p.name, detail: `Snapshot ${snapshot}: ${r.ok ? 'all hashes match' : 'PROBLEMS FOUND'} (${r.checked} files checked).` });
    return r;
  }));
  handle('bf:plan-restore', ({ id, snapshot, target, passphrase, select }) => jobClaim.run('restore preview', async () => {
    const p = getProfile(id);
    if (!p) throw new Error('Profile not found.');
    const plan = await engine.planRestore(p, snapshot, target,
      { ...engineOpts(), passphrase: cleanPassphrase(passphrase), select: cleanSelection(select) });
    const sample = arr => arr.slice(0, SUMMARY_LIMIT).map(f => ({ rel: f.rel, size: f.size }));
    return {
      token: makePlanToken('restore', p.id, plan),
      summary: {
        snapshot: plan.snapshot, target: plan.target,
        encrypted: !!plan.encrypted, selectedCount: plan.selectedCount,
        totalFiles: plan.totalFiles, selection: plan.selection || [],
        createCount: plan.create.length, overwriteCount: plan.overwrite.length,
        identicalCount: plan.identical.length,
        directoryCount: (plan.directories || []).length,
        blockedCount: plan.blocked.length,
        blocked: plan.blocked.slice(0, SUMMARY_LIMIT),
        blockedTruncated: plan.blocked.length > SUMMARY_LIMIT,
        sampleLimit: SUMMARY_LIMIT,
        bytesToWrite: plan.bytesToWrite,
        create: sample(plan.create), createTruncated: plan.create.length > SUMMARY_LIMIT,
        overwrite: sample(plan.overwrite), overwriteTruncated: plan.overwrite.length > SUMMARY_LIMIT,
      },
    };
  }));
  handle('bf:run-restore', async ({ id, token, confirmed }) => {
    const p = getProfile(id);
    if (!p) throw new Error('Profile not found.');
    if (confirmed !== true) throw new Error('Restore needs explicit confirmation after the preview.');
    const claim = jobClaim.claimOrThrow('restore');
    let releaseLock;
    try { releaseLock = fileLock().acquireOrThrow('restore'); }
    catch (e) { jobClaim.release(claim); throw e; }
    let plan;
    try { plan = takePlan(token, 'restore', p.id); }
    catch (e) { releaseLock(); jobClaim.release(claim); throw e; }
    const jobId = crypto.randomBytes(8).toString('hex');
    const job = { cancelled: false, claim };
    jobs.set(jobId, job);
    (async () => {
      try {
        const result = await engine.executeRestore(p, plan, {
          ...engineOpts(),
          onProgress: (done, total, rel) => sendProgress(jobId, done, total, rel),
          isCancelled: () => job.cancelled,
        });
        logHistory({ kind: 'restore', profile: p.name, detail: `Restored ${result.written} files from ${plan.snapshot} to ${plan.target}; ${result.identical} already identical; ${result.failures.length} failures.` });
        if (win && !win.isDestroyed()) win.webContents.send('bf:job-done', { jobId, ok: true, result });
      } catch (e) {
        if (win && !win.isDestroyed()) win.webContents.send('bf:job-done', { jobId, ok: false, error: String(e.message || e).slice(0, 600), cancelled: !!e.cancelled });
      } finally { jobs.delete(jobId); releaseLock(); jobClaim.release(claim); }
    })();
    return { jobId };
  });
  handle('bf:prune', ({ id, snapshots, confirmed }) => jobClaim.run('snapshot prune', async () => {
    const p = getProfile(id);
    if (!p) throw new Error('Profile not found.');
    if (confirmed !== true) throw new Error('Deleting snapshots needs explicit confirmation.');
    if (!Array.isArray(snapshots) || !snapshots.length || snapshots.length > 100)
      throw new Error('Choose between 1 and 100 snapshots to delete.');
    const releaseLock = fileLock().acquireOrThrow('snapshot prune');
    let r;
    try { r = await engine.pruneSnapshots(p, snapshots.map(s => String(s))); }
    finally { releaseLock(); }
    logHistory({ kind: 'prune', profile: p.name, detail: `Deleted snapshots: ${r.removed.join(', ') || 'none'}. Refused: ${r.refused.join(', ') || 'none'}.` });
    return r;
  }));
  handle('bf:search-snapshots', ({ id, query, passphrase }) => jobClaim.run('snapshot search', async () => {
    const p = getProfile(id);
    if (!p) throw new Error('Profile not found.');
    if (typeof query !== 'string' || !query.trim() || query.length > 300)
      throw new Error('Type a search of at most 300 characters.');
    return engine.searchSnapshots(p, query.trim(), { passphrase: cleanPassphrase(passphrase) });
  }));
  handle('bf:retention-preview', async ({ id }) => {
    const p = getProfile(id);
    if (!p) throw new Error('Profile not found.');
    return engine.retentionPreview(p);
  });
  handle('bf:timer', async ({ id, action }) => {
    const p = getProfile(id);
    if (!p) throw new Error('Profile not found.');
    if (action === 'install') return jobClaim.run('schedule install', () => installTimer(p));
    if (action === 'remove') return jobClaim.run('schedule remove', () => removeTimer(p));
    return timerStatus(p);
  });
  handle('bf:open-folder', async ({ id }) => {
    const p = getProfile(id);
    if (!p) throw new Error('Profile not found.');
    const dir = engine.profileDir(p);
    await fsp.mkdir(dir, { recursive: true });
    const err = await shell.openPath(dir);
    if (err) throw new Error(err);
    return { opened: dir };
  });
}

/* ---------- headless scheduled backup ---------- */
async function headlessBackup(profileId) {
  await loadStore();
  const p = getProfile(profileId);
  if (!p) { console.error(`BackupForge: profile not found: ${profileId}`); return 2; }
  let releaseLock;
  try { releaseLock = fileLock().acquireOrThrow('scheduled backup'); }
  catch (e) { console.error(`BackupForge: ${e.message}`); return 1; }
  try {
    const { result } = await jobClaim.run('scheduled backup', async () => {
      const plan = await engine.planBackup(p, engineOpts());
      const result = await engine.executeBackup(p, plan, engineOpts());
      try {
        const retention = await applyRetentionAuto(p, result.snapshot);
        if (retention) result.retention = retention;
      } catch (e) {
        console.error(`BackupForge: warning: snapshot ${result.snapshot} is complete, but retention auto-apply failed: ${e.message || e}`);
      }
      return { plan, result };
    });
    try {
      // Never write this process's stale in-memory store back: the GUI
      // may have edited/added/deleted profiles or changed settings
      // while this backup ran. Under the short store lock, re-read the
      // fresh on-disk store and merge in only this run's last-run
      // fields and history entry (core.mergeScheduledRun).
      const releaseStore = await acquireFileLockWait(storeLockPath(), 'scheduled store save');
      try {
        const disk = await readDiskStore();
        if (!disk)
          throw new Error('the profile record on disk is missing or unreadable, so it was left untouched');
        const merged = core.mergeScheduledRun(disk, {
          profileId: p.id,
          lastRunAt: new Date().toISOString(),
          lastSnapshot: result.snapshot,
          historyEntry: { at: new Date().toISOString(), kind: 'backup', profile: p.name, detail: `Scheduled snapshot ${result.snapshot}: ${result.fileCount} files${result.skippedTotal ? `, ${result.skippedTotal} skipped by rule/link` : ''}.` },
        });
        await writeStoreFile({ profiles: merged.profiles, history: merged.history, settings: merged.settings });
        if (!merged.profileFound)
          console.error(`BackupForge: warning: profile ${p.id} was removed while the scheduled backup ran; the snapshot is complete and the profile was not restored.`);
      } finally { releaseStore(); }
    } catch (e) {
      // The snapshot itself is complete and verified; only the
      // last-run record could not be saved. Say so instead of
      // reporting the whole backup as failed.
      console.error(`BackupForge: warning: snapshot ${result.snapshot} is complete, but the profile record could not be saved: ${e.message || e}`);
    }
    console.log(`BackupForge: snapshot ${result.snapshot} complete (${result.fileCount} files, ${result.copied} copied, ${result.linked} linked).`);
    return 0;
  } catch (e) {
    /* A failed scheduled run must be visible in the GUI history, not
       only in the systemd journal: otherwise the profile just looks
       overdue with no reason. Merge only the failure entry into the
       fresh disk store (lastRunAt stays put, so it remains overdue).
       Best effort: recording must never mask the original failure. */
    try {
      const releaseStore = await acquireFileLockWait(storeLockPath(), 'scheduled store save');
      try {
        const disk = await readDiskStore();
        if (disk) {
          const merged = core.mergeScheduledRun(disk, {
            profileId: p.id,
            historyEntry: { at: new Date().toISOString(), kind: 'backup-failed', profile: p.name,
              detail: `Scheduled backup failed: ${String(e.message || e).slice(0, 300)}` },
          });
          await writeStoreFile({ profiles: merged.profiles, history: merged.history, settings: merged.settings });
        }
      } finally { releaseStore(); }
    } catch { /* journal message below still reports the failure */ }
    console.error(`BackupForge: backup failed: ${e.message || e}`);
    return 1;
  } finally { releaseLock(); }
}

/* ---------- window ---------- */
/* Back law (2026-12-17): closing the window asks Stay / Exit first,
   with stronger wording while work is running; a confirmed exit runs
   cleanup and waits for it, leaving no zombie processes. */
const backLaw = installBackLaw({
  app, dialog, ipcMain, appName: 'BackupForge',
  runningDetail: 'A backup or restore is running. Exiting will cancel it safely and remove any partial snapshot before closing.',
  getRunning: () => jobs.size > 0 || jobClaim.busy,
  cleanup: async () => {
    for (const job of jobs.values()) { job.cancelled = true; if (job.claim) job.claim.cancelled = true; }
        await waitUntil(() => jobs.size === 0 && !jobClaim.busy, 20000);
        if (jobs.size) { engine.killChildren(); await waitUntil(() => jobs.size === 0, 5000); }
        await killChildrenAndWait(children);
  },
});
function createWindow() {
  win = new BrowserWindow({
    width: 1180, height: 800, minWidth: 360, minHeight: 560,
    title: 'BackupForge', backgroundColor: '#0a0a0c',
    icon: path.join(__dirname, 'icon-512.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true, nodeIntegration: false, sandbox: true,
    },
  });
  win.removeMenu();
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (['https://github.com/ARJ-CODEX', 'https://arj-apps.pages.dev', 'https://arj-donate.pages.dev'].includes(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', e => e.preventDefault());
  win.webContents.on('will-attach-webview', e => e.preventDefault());
  /* The renderer needs no device/notification permissions; deny by default
     instead of inheriting Electron's permissive session defaults. */
  win.webContents.session.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  win.webContents.session.setPermissionCheckHandler(() => false);
  backLaw.guard(win);
  win.loadFile(path.join(__dirname, 'index.html'));
}

const headlessIdx = process.argv.indexOf('--backup-profile');
if (headlessIdx >= 0) {
  app.whenReady().then(async () => {
    const code = await headlessBackup(process.argv[headlessIdx + 1] || '');
    engine.killChildren();
    app.exit(code);
  });
} else {
  const gotLock = app.requestSingleInstanceLock();
  if (!gotLock) app.quit();
  else {
    app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
    app.whenReady().then(async () => {
      await loadStore();
      registerIpc();
      createWindow();
      app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
    });
    app.on('window-all-closed', () => app.quit());
    app.on('before-quit', () => {
      for (const job of jobs.values()) job.cancelled = true;
      engine.killChildren();
      for (const c of children) killChildTree(c, 'SIGKILL');
      children.clear();
      flushStoreSync();
    });
  }
}
