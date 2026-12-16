'use strict';
/* BackupForge main process by A.R.J. Least-privilege IPC: the renderer can
   only call the named operations below, every payload is validated, plans are
   server-side tokens with expiry, and deletion requires an explicit
   confirmation flag that the UI sets only after a confirmation dialog. */
const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const core = require('./core');
const engine = require('./engine');

const HOME = os.homedir();
let win = null;
const plans = new Map(); // token -> {kind, profileId, plan, expiresAt}
const jobs = new Map();  // jobId -> {cancelled:boolean}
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
let saveTimer = null;
function saveStore() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    try {
      await fsp.mkdir(path.dirname(storePath()), { recursive: true });
      const tmp = storePath() + '.tmp-' + process.pid;
      await fsp.writeFile(tmp, JSON.stringify(store, null, 1), 'utf8');
      await fsp.rename(tmp, storePath());
    } catch {}
  }, 150);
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
function summarizePlan(plan) {
  const sample = arr => arr.slice(0, 200).map(f => ({ rel: f.rel, size: f.size }));
  return {
    previousSnapshot: plan.previousSnapshot,
    addedCount: plan.added.length, changedCount: plan.changed.length,
    unchangedCount: plan.unchanged.length, skippedCount: plan.skipped.length,
    removedCount: plan.removedSinceLast.length,
    bytesToCopy: plan.bytesToCopy, bytesTotal: plan.bytesTotal,
    destFreeBytes: plan.destFreeBytes, warnings: plan.warnings, hashEngine: plan.hashEngine,
    added: sample(plan.added), changed: sample(plan.changed),
    removed: plan.removedSinceLast.slice(0, 200),
    skipped: plan.skipped.slice(0, 200),
  };
}

/* ---------- systemd user timer (schedule) ---------- */
function unitName(profile) { return `backupforge-${profile.id}`; }
function systemdDir() { return path.join(HOME, '.config', 'systemd', 'user'); }
function run(cmd, args, timeoutMs = 15000) {
  return new Promise(resolve => {
    let out = '', err = '', done = false, child;
    try { child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] }); }
    catch (e) { return resolve({ code: -1, out, err: String(e) }); }
    children.add(child);
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, timeoutMs);
    child.stdout.on('data', d => { if (out.length < 200_000) out += d; });
    child.stderr.on('data', d => { if (err.length < 200_000) err += d; });
    child.on('error', e => finish(-1, String(e)));
    child.on('close', code => finish(code == null ? -1 : code));
    function finish(code, e) {
      if (done) return; done = true;
      clearTimeout(timer); children.delete(child);
      resolve({ code, out, err: e || err });
    }
  });
}
function onCalendar(profile) {
  const [h, m] = profile.schedule.time.split(':');
  if (profile.schedule.frequency === 'daily') return `*-*-* ${h}:${m}:00`;
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  return `${days[profile.schedule.weekday]} *-*-* ${h}:${m}:00`;
}
async function installTimer(profile) {
  if (profile.schedule.frequency === 'manual')
    throw new Error('This profile has a manual schedule. Choose daily or weekly first.');
  const exe = process.env.APPIMAGE || process.execPath;
  const dir = systemdDir();
  await fsp.mkdir(dir, { recursive: true });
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
  for (const ext of ['service', 'timer'])
    await fsp.rm(path.join(systemdDir(), `${unitName(profile)}.${ext}`), { force: true }).catch(() => {});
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
  handle('bf:profile-save', async ({ profile }) => {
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
  });
  handle('bf:profile-delete', async ({ id, confirmed }) => {
    const p = getProfile(id);
    if (!p) throw new Error('Profile not found.');
    if (confirmed !== true) throw new Error('Deleting a profile needs explicit confirmation.');
    await removeTimer(p).catch(() => {});
    store.profiles = store.profiles.filter(x => x.id !== p.id);
    saveStore();
    logHistory({ kind: 'profile-deleted', profile: p.name, detail: 'Profile removed. Snapshots on disk were kept.' });
    return { deleted: p.id, note: 'Profile removed. Existing snapshots on disk were kept and can be deleted manually.' };
  });
  handle('bf:plan-backup', async ({ id }) => {
    const p = getProfile(id);
    if (!p) throw new Error('Profile not found.');
    const plan = await engine.planBackup(p, engineOpts());
    return { token: makePlanToken('backup', p.id, plan), summary: summarizePlan(plan) };
  });
  handle('bf:run-backup', async ({ id, token }) => {
    const p = getProfile(id);
    if (!p) throw new Error('Profile not found.');
    const plan = takePlan(token, 'backup', p.id);
    const jobId = crypto.randomBytes(8).toString('hex');
    const job = { cancelled: false };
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
      } finally { jobs.delete(jobId); }
    })();
    return { jobId };
  });
  handle('bf:job-cancel', async ({ jobId }) => {
    const job = jobs.get(jobId);
    if (job) job.cancelled = true;
    return { cancelling: !!job };
  });
  handle('bf:snapshots', async ({ id }) => {
    const p = getProfile(id);
    if (!p) throw new Error('Profile not found.');
    return { snapshots: await engine.listSnapshots(p), profileDir: engine.profileDir(p) };
  });
  handle('bf:verify', async ({ id, snapshot }) => {
    const p = getProfile(id);
    if (!p) throw new Error('Profile not found.');
    const r = await engine.verifySnapshot(p, snapshot, engineOpts());
    logHistory({ kind: 'verify', profile: p.name, detail: `Snapshot ${snapshot}: ${r.ok ? 'all hashes match' : 'PROBLEMS FOUND'} (${r.checked} files checked).` });
    return r;
  });
  handle('bf:plan-restore', async ({ id, snapshot, target }) => {
    const p = getProfile(id);
    if (!p) throw new Error('Profile not found.');
    const plan = await engine.planRestore(p, snapshot, target, engineOpts());
    const sample = arr => arr.slice(0, 200).map(f => ({ rel: f.rel, size: f.size }));
    return {
      token: makePlanToken('restore', p.id, plan),
      summary: {
        snapshot: plan.snapshot, target: plan.target,
        createCount: plan.create.length, overwriteCount: plan.overwrite.length,
        identicalCount: plan.identical.length, blocked: plan.blocked.slice(0, 200),
        bytesToWrite: plan.bytesToWrite,
        create: sample(plan.create), overwrite: sample(plan.overwrite),
      },
    };
  });
  handle('bf:run-restore', async ({ id, token, confirmed }) => {
    const p = getProfile(id);
    if (!p) throw new Error('Profile not found.');
    if (confirmed !== true) throw new Error('Restore needs explicit confirmation after the preview.');
    const plan = takePlan(token, 'restore', p.id);
    const jobId = crypto.randomBytes(8).toString('hex');
    const job = { cancelled: false };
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
      } finally { jobs.delete(jobId); }
    })();
    return { jobId };
  });
  handle('bf:prune', async ({ id, snapshots, confirmed }) => {
    const p = getProfile(id);
    if (!p) throw new Error('Profile not found.');
    if (confirmed !== true) throw new Error('Deleting snapshots needs explicit confirmation.');
    if (!Array.isArray(snapshots) || !snapshots.length || snapshots.length > 100)
      throw new Error('Choose between 1 and 100 snapshots to delete.');
    const r = await engine.pruneSnapshots(p, snapshots.map(s => String(s)));
    logHistory({ kind: 'prune', profile: p.name, detail: `Deleted snapshots: ${r.removed.join(', ') || 'none'}. Refused: ${r.refused.join(', ') || 'none'}.` });
    return r;
  });
  handle('bf:timer', async ({ id, action }) => {
    const p = getProfile(id);
    if (!p) throw new Error('Profile not found.');
    if (action === 'install') return installTimer(p);
    if (action === 'remove') return removeTimer(p);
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
    const plan = await engine.planBackup(p, engineOpts());
    const result = await engine.executeBackup(p, plan, engineOpts());
    p.lastRunAt = new Date().toISOString();
    p.lastSnapshot = result.snapshot;
    store.history.unshift({ at: new Date().toISOString(), kind: 'backup', profile: p.name, detail: `Scheduled snapshot ${result.snapshot}: ${result.fileCount} files.` });
    await fsp.mkdir(path.dirname(storePath()), { recursive: true });
    const tmp = storePath() + '.tmp-' + process.pid;
    await fsp.writeFile(tmp, JSON.stringify(store, null, 1), 'utf8');
    await fsp.rename(tmp, storePath());
    console.log(`BackupForge: snapshot ${result.snapshot} complete (${result.fileCount} files, ${result.copied} copied, ${result.linked} linked).`);
    return 0;
  } catch (e) {
    console.error(`BackupForge: backup failed: ${e.message || e}`);
    return 1;
  }
}

/* ---------- window ---------- */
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
      for (const c of children) { try { c.kill('SIGKILL'); } catch {} }
      children.clear();
      clearTimeout(saveTimer);
    });
  }
}
