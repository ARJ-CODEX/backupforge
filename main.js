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
const { JobClaim } = require('./job-claim');
const core = require('./core');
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
let store = { profiles: [], history: [], settings: { reduceMotion: false } };
async function loadStore() {
  try {
    const raw = JSON.parse(await fsp.readFile(storePath(), 'utf8'));
    if (raw && Array.isArray(raw.profiles)) {
      store.profiles = raw.profiles
        .map(p => core.validateProfile(p, []).profile)
        .filter(p => p.name && p.sources.length && p.destination);
      store.history = Array.isArray(raw.history) ? raw.history.slice(0, 200) : [];
      if (raw.settings && typeof raw.settings === 'object')
        store.settings.reduceMotion = raw.settings.reduceMotion === true;
    }
  } catch { /* first run or unreadable store: start clean, never crash */ }
}
let saveTimer = null, saveGen = 0, storeDirty = false;
let saveChain = Promise.resolve();
async function writeStore(gen, body) {
  await fsp.mkdir(path.dirname(storePath()), { recursive: true });
  const tmp = `${storePath()}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  try {
    await fsp.writeFile(tmp, body, { encoding: 'utf8', flag: 'wx' });
    // A newer save supersedes this one; never let an older pending write
    // land after (and overwrite) a newer record.
    if (gen !== saveGen) { await fsp.rm(tmp, { force: true }).catch(() => {}); return; }
    await fsp.rename(tmp, storePath());
    if (gen === saveGen) storeDirty = false;
  } catch (e) { await fsp.rm(tmp, { force: true }).catch(() => {}); throw e; }
}
function saveStore() {
  storeDirty = true;
  const gen = ++saveGen;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveChain = saveChain.then(() => writeStore(gen, JSON.stringify(store, null, 1))).catch(() => {});
  }, 150);
}
/* The debounced save must not silently no-op on quit: flush synchronously
   (unique temp + rename) and invalidate any older in-flight write. */
function flushStoreSync() {
  clearTimeout(saveTimer);
  if (!storeDirty) return;
  saveGen++;
  try {
    fs.mkdirSync(path.dirname(storePath()), { recursive: true });
    const tmp = `${storePath()}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
    fs.writeFileSync(tmp, JSON.stringify(store, null, 1), { encoding: 'utf8', flag: 'wx' });
    fs.renameSync(tmp, storePath());
    storeDirty = false;
  } catch { /* last-resort flush; nothing safe left to do during quit */ }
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
    destFreeBytes: plan.destFreeBytes, warnings: plan.warnings, hashEngine: plan.hashEngine,
    sampleLimit: SUMMARY_LIMIT,
    added: sample(plan.added), addedTruncated: plan.added.length > SUMMARY_LIMIT,
    changed: sample(plan.changed), changedTruncated: plan.changed.length > SUMMARY_LIMIT,
    removed: plan.removedSinceLast.slice(0, SUMMARY_LIMIT),
    removedTruncated: plan.removedSinceLast.length > SUMMARY_LIMIT,
    skipped: plan.skipped.slice(0, SUMMARY_LIMIT),
    skippedTruncated: plan.skipped.length > SUMMARY_LIMIT,
  };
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
  const service = `[Unit]\nDescription=BackupForge backup for profile ${profile.id} by A.R.J\n\n[Service]\nType=oneshot\nExecStart="${exe}" --backup-profile ${profile.id}\n`;
  const timer = `[Unit]\nDescription=BackupForge schedule for profile ${profile.id} by A.R.J\n\n[Timer]\nOnCalendar=${onCalendar(profile)}\nPersistent=true\n\n[Install]\nWantedBy=timers.target\n`;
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
async function removeTimer(profile) {
  await run('systemctl', ['--user', 'disable', '--now', `${unitName(profile)}.timer`]);
  const dir = await assertSystemdDir().catch(() => null);
  if (dir) for (const ext of ['service', 'timer']) {
    const file = path.join(dir, `${unitName(profile)}.${ext}`);
    const st = await fsp.lstat(file).catch(() => null);
    if (st && !st.isSymbolicLink()) await fsp.rm(file, { force: true }).catch(() => {});
  }
  await run('systemctl', ['--user', 'daemon-reload']);
  return { ok: true, message: 'Schedule timer removed. The profile and its snapshots were not touched.' };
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
  handle('bf:state', async () => ({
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
  }));
  handle('bf:settings', async ({ reduceMotion }) => {
    store.settings.reduceMotion = reduceMotion === true;
    saveStore();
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
    const taken = store.profiles.filter(p => !existing || p.id !== existing.id).map(p => p.id);
    const v = core.validateProfile(profile, taken);
    if (!v.ok) throw new Error(v.errors.join(' '));
    if (existing) {
      v.profile.createdAt = existing.createdAt;
      v.profile.lastRunAt = existing.lastRunAt;
      v.profile.lastSnapshot = existing.lastSnapshot;
      store.profiles = store.profiles.map(p => p.id === existing.id ? v.profile : p);
    } else store.profiles.push(v.profile);
    saveStore();
    return publicProfile(v.profile);
  }));
  handle('bf:profile-delete', ({ id, confirmed }) => jobClaim.run('profile delete', async () => {
    const p = getProfile(id);
    if (!p) throw new Error('Profile not found.');
    if (confirmed !== true) throw new Error('Deleting a profile needs explicit confirmation.');
    await removeTimer(p).catch(() => {});
    store.profiles = store.profiles.filter(x => x.id !== p.id);
    saveStore();
    logHistory({ kind: 'profile-deleted', profile: p.name, detail: 'Profile removed. Snapshots on disk were kept.' });
    return { deleted: p.id, note: 'Profile removed. Existing snapshots on disk were kept and can be deleted manually.' };
  }));
  handle('bf:plan-backup', ({ id }) => jobClaim.run('backup preview', async () => {
    const p = getProfile(id);
    if (!p) throw new Error('Profile not found.');
    const plan = await engine.planBackup(p, engineOpts());
    return { token: makePlanToken('backup', p.id, plan), summary: summarizePlan(plan) };
  }));
  handle('bf:run-backup', async ({ id, token }) => {
    const p = getProfile(id);
    if (!p) throw new Error('Profile not found.');
    // Claim synchronously before consuming the single-use plan token, so
    // a busy refusal leaves the preview usable after the running job ends.
    const claim = jobClaim.claimOrThrow('backup');
    let plan;
    try { plan = takePlan(token, 'backup', p.id); }
    catch (e) { jobClaim.release(claim); throw e; }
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
        p.lastRunAt = new Date().toISOString();
        p.lastSnapshot = result.snapshot;
        saveStore();
        logHistory({ kind: 'backup', profile: p.name, detail: `Snapshot ${result.snapshot}: ${result.fileCount} files, ${result.copied} copied, ${result.linked} linked, verified ${result.verify ? (result.verify.ok ? 'OK' : 'FAILED') : 'skipped'}.` });
        if (win && !win.isDestroyed()) win.webContents.send('bf:job-done', { jobId, ok: true, result });
      } catch (e) {
        logHistory({ kind: 'backup-failed', profile: p.name, detail: String(e.message || e).slice(0, 300) });
        if (win && !win.isDestroyed()) win.webContents.send('bf:job-done', { jobId, ok: false, error: String(e.message || e).slice(0, 600), cancelled: !!e.cancelled });
      } finally { jobs.delete(jobId); jobClaim.release(claim); }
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
    return { snapshots: await engine.listSnapshots(p), profileDir: engine.profileDir(p) };
  });
  handle('bf:verify', ({ id, snapshot }) => jobClaim.run('verification', async () => {
    const p = getProfile(id);
    if (!p) throw new Error('Profile not found.');
    const r = await engine.verifySnapshot(p, snapshot, engineOpts());
    logHistory({ kind: 'verify', profile: p.name, detail: `Snapshot ${snapshot}: ${r.ok ? 'all hashes match' : 'PROBLEMS FOUND'} (${r.checked} files checked).` });
    return r;
  }));
  handle('bf:plan-restore', ({ id, snapshot, target }) => jobClaim.run('restore preview', async () => {
    const p = getProfile(id);
    if (!p) throw new Error('Profile not found.');
    const plan = await engine.planRestore(p, snapshot, target, engineOpts());
    const sample = arr => arr.slice(0, SUMMARY_LIMIT).map(f => ({ rel: f.rel, size: f.size }));
    return {
      token: makePlanToken('restore', p.id, plan),
      summary: {
        snapshot: plan.snapshot, target: plan.target,
        createCount: plan.create.length, overwriteCount: plan.overwrite.length,
        identicalCount: plan.identical.length,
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
    let plan;
    try { plan = takePlan(token, 'restore', p.id); }
    catch (e) { jobClaim.release(claim); throw e; }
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
      } finally { jobs.delete(jobId); jobClaim.release(claim); }
    })();
    return { jobId };
  });
  handle('bf:prune', ({ id, snapshots, confirmed }) => jobClaim.run('snapshot prune', async () => {
    const p = getProfile(id);
    if (!p) throw new Error('Profile not found.');
    if (confirmed !== true) throw new Error('Deleting snapshots needs explicit confirmation.');
    if (!Array.isArray(snapshots) || !snapshots.length || snapshots.length > 100)
      throw new Error('Choose between 1 and 100 snapshots to delete.');
    const r = await engine.pruneSnapshots(p, snapshots.map(s => String(s)));
    logHistory({ kind: 'prune', profile: p.name, detail: `Deleted snapshots: ${r.removed.join(', ') || 'none'}. Refused: ${r.refused.join(', ') || 'none'}.` });
    return r;
  }));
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
  try {
    const { plan, result } = await jobClaim.run('scheduled backup', async () => {
      const plan = await engine.planBackup(p, engineOpts());
      const result = await engine.executeBackup(p, plan, engineOpts());
      return { plan, result };
    });
    p.lastRunAt = new Date().toISOString();
    p.lastSnapshot = result.snapshot;
    store.history.unshift({ at: new Date().toISOString(), kind: 'backup', profile: p.name, detail: `Scheduled snapshot ${result.snapshot}: ${result.fileCount} files.` });
    await fsp.mkdir(path.dirname(storePath()), { recursive: true });
    const tmp = `${storePath()}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
    await fsp.writeFile(tmp, JSON.stringify(store, null, 1), { encoding: 'utf8', flag: 'wx' });
    await fsp.rename(tmp, storePath());
    console.log(`BackupForge: snapshot ${result.snapshot} complete (${result.fileCount} files, ${result.copied} copied, ${result.linked} linked).`);
    return 0;
  } catch (e) {
    console.error(`BackupForge: backup failed: ${e.message || e}`);
    return 1;
  }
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
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', e => e.preventDefault());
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
