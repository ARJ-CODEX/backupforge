'use strict';
/* BackupForge renderer by A.R.J. All dynamic text is escaped; the renderer has
   no Node access and talks to the main process only through window.backupForge. */
const api = window.backupForge;
const $ = sel => document.querySelector(sel);
const esc = v => String(v == null ? '' : v).replace(/[&<>"']/g, c =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function fmtBytes(n) {
  if (!Number.isFinite(n) || n < 0) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB', 'TB']; let v = n, i = 0;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return `${v >= 100 || i === 0 ? Math.round(v) : v.toFixed(1)} ${u[i]}`;
}
const fmtDate = iso => iso ? new Date(iso).toLocaleString() : 'never';

let state = null;
let view = 'overview';
let selectedProfile = null;
let editingProfile = null;
let backupPreview = null;   // {profileId, token, summary}
let restorePreview = null;  // {profileId, token, summary}
let snapshotsCache = null;  // {profileId, snapshots, profileDir}
let activeJob = null;       // {jobId, kind}
let lastResult = null;
let profileFormInitial = null;
function profileFormValues() {
  const g = id => {
    const e = document.getElementById(id);
    return e ? (e.type === 'checkbox' ? e.checked : e.value) : null;
  };
  return JSON.stringify(['pfName', 'pfSources', 'pfDest', 'pfExcludes', 'pfFreq',
    'pfTime', 'pfWeekday', 'pfKeep', 'pfVerify'].map(g));
}
function profileDirty() {
  return editingProfile !== null && profileFormInitial !== null &&
    !!document.getElementById('pfName') && profileFormValues() !== profileFormInitial;
}
async function confirmDiscardProfile() {
  if (!profileDirty()) return true;
  const ok = await backLawConfirm({
    title: 'Discard unsaved profile changes?',
    body: 'This backup profile has unsaved changes. Discard them and leave, or keep editing?',
    keepLabel: 'Keep editing', discardLabel: 'Discard changes',
  });
  if (ok) { editingProfile = null; profileFormInitial = null; }
  return ok;
}

const VIEWS = [
  ['overview', 'Overview', 'Your backups at a glance'],
  ['profiles', 'Profiles', 'What to protect, and where'],
  ['backup', 'Backup', 'Preview first, then run'],
  ['snapshots', 'Snapshots & Restore', 'Verify, restore, prune'],
  ['schedule', 'Schedule', 'Daily or weekly, with a system timer'],
  ['guide', 'Guide', 'How BackupForge keeps your files safe'],
  ['pro', 'Pro', 'Planned capabilities and support'],
  ['settings', 'Settings & About', 'Motion, history, and version'],
];

function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toast._timer);
  toast._timer = setTimeout(() => t.classList.remove('show'), 4200);
}
async function call(promise) {
  const r = await promise;
  if (!r || r.ok !== true) throw new Error((r && r.error) || 'Something went wrong.');
  return r.data;
}
function confirmModal({ title, bodyHtml, confirmLabel, danger }) {
  return new Promise(resolve => {
    const root = $('#modalRoot');
    root.innerHTML = `<div class="modal-back"><div class="modal" role="dialog" aria-modal="true" aria-label="${esc(title)}">
      <h2>${esc(title)}</h2><div>${bodyHtml}</div>
      <div class="row mt18">
        <button class="btn ghost" data-act="cancel">Cancel</button>
        <button class="btn ${danger ? 'danger' : ''}" data-act="ok">${esc(confirmLabel)}</button>
      </div></div></div>`;
    const done = v => { root.innerHTML = ''; resolve(v); };
    root.querySelector('[data-act=cancel]').addEventListener('click', () => done(false));
    root.querySelector('[data-act=ok]').addEventListener('click', () => done(true));
    root.querySelector('.modal-back').addEventListener('click', e => { if (e.target === e.currentTarget) done(false); });
    root.querySelector('[data-act=cancel]').focus();
  });
}
function fileList(items, emptyText, truncated, total, limit) {
  const notice = truncated
    ? `<p class="muted small">Showing ${items.length} of ${total} entries (list capped at ${limit || 200}); the full count above is exact.</p>` : '';
  if (!items || !items.length) return `<p class="muted small">${esc(emptyText)}</p>${notice}`;
  return `<ul class="filelist">${items.map(f =>
    `<li><span class="rel">${esc(f.rel)}</span><span class="sz">${f.size != null ? esc(fmtBytes(f.size)) : esc(f.reason || '')}</span></li>`).join('')}</ul>${notice}`;
}
function profileOptions(selected) {
  return state.profiles.map(p =>
    `<option value="${esc(p.id)}" ${p.id === selected ? 'selected' : ''}>${esc(p.name)}</option>`).join('');
}
function currentProfile() {
  return state.profiles.find(p => p.id === selectedProfile) || state.profiles[0] || null;
}
function scheduleChip(p) {
  const s = p.scheduleInfo || {};
  if (s.state === 'manual') return '<span class="chip">Manual schedule</span>';
  if (s.overdue) return `<span class="chip bad">Backup overdue</span>`;
  return `<span class="chip gold">Next due ${esc(fmtDate(s.nextDue))}</span>`;
}

/* ---------------- views ---------------- */
function viewOverview() {
  const profiles = state.profiles;
  const overdue = profiles.filter(p => p.scheduleInfo && p.scheduleInfo.overdue);
  const lastRuns = profiles.filter(p => p.lastRunAt).sort((a, b) => b.lastRunAt.localeCompare(a.lastRunAt));
  return `<div class="view">
    <div class="grid">
      <div class="card"><div class="stat">${profiles.length}</div><p class="muted">Backup profile${profiles.length === 1 ? '' : 's'}</p></div>
      <div class="card"><div class="stat ${overdue.length ? 'red' : 'ok'}">${overdue.length}</div><p class="muted">Overdue backup${overdue.length === 1 ? '' : 's'}</p></div>
      <div class="card"><div class="stat">${lastRuns.length ? esc(new Date(lastRuns[0].lastRunAt).toLocaleDateString()) : '—'}</div><p class="muted">Most recent backup</p></div>
    </div>
    ${!profiles.length ? `<div class="card empty"><div class="big">No backup profile yet</div>
      <p>Create a profile to protect your documents, pictures, and projects. BackupForge always previews before it writes, and never deletes without your confirmation.</p>
      <div class="row row-center mt14"><button class="btn" data-go="profiles">Create your first profile</button></div></div>` : ''}
    ${profiles.map(p => `<div class="card">
      <h2>${esc(p.name)}</h2>
      <div>${scheduleChip(p)}<span class="chip">${p.sources.length} source folder${p.sources.length === 1 ? '' : 's'}</span>
      <span class="chip">Last backup: ${esc(fmtDate(p.lastRunAt))}</span></div>
      <p class="muted small">Sources: ${p.sources.map(esc).join(' · ')}<br>Destination: ${esc(p.destination)}</p>
      <div class="row"><button class="btn" data-backup="${esc(p.id)}">Preview backup</button>
      <button class="btn ghost" data-snaps="${esc(p.id)}">Snapshots</button></div>
    </div>`).join('')}
    <div class="card"><h2>Recent activity</h2>
      ${state.history.length ? `<table><tr><th>When</th><th>Event</th><th>Detail</th></tr>
        ${state.history.slice(0, 10).map(h => `<tr><td>${esc(fmtDate(h.at))}</td><td>${esc(h.kind)}</td><td>${esc(h.detail || '')}</td></tr>`).join('')}</table>
        ${state.history.length > 10 ? `<p class="muted small">Showing the 10 most recent of ${state.historyTotal != null ? state.historyTotal : state.history.length} history entries; see Settings for more.</p>` : ''}`
        : '<p class="muted">No activity yet. Your backup, verify, restore, and prune events will appear here.</p>'}
    </div>
    <div class="notice">A backup on the same disk does not protect against disk failure. Aim for the 3-2-1 rule: 3 copies, 2 kinds of storage, 1 copy away from the computer. Verify snapshots regularly; an untested backup is only a hope.</div>
  </div>`;
}

function profileForm(p) {
  const isNew = !p;
  const v = p || { name: '', sources: [], destination: '', excludes: ['.cache', 'node_modules', '.Trash', '*.tmp', '*.part'],
    schedule: { frequency: 'manual', time: '20:00', weekday: 0 }, keepSnapshots: 10, verifyAfterBackup: true };
  return `<div class="card"><h2>${isNew ? 'New profile' : `Edit profile: ${esc(v.name)}`}</h2>
    <label class="field"><span>Profile name</span>
      <input type="text" id="pfName" maxlength="80" value="${esc(v.name)}" placeholder="For example: Documents and Pictures"></label>
    <label class="field"><span>Source folders (one absolute path per line)</span>
      <textarea id="pfSources" placeholder="/home/you/Documents">${esc(v.sources.join('\n'))}</textarea></label>
    <div class="row">
      <button class="btn ghost" id="pfAddSource">Add source folder…</button>
      ${state.suggestions.map(s => `<button class="btn ghost" data-suggest="${esc(s)}">Add ${esc(s.split('/').pop())}</button>`).join('')}
    </div>
    <label class="field"><span>Destination folder (snapshots are stored here)</span>
      <input type="text" id="pfDest" value="${esc(v.destination)}" placeholder="/media/you/BackupDisk"></label>
    <div class="row"><button class="btn ghost" id="pfPickDest">Choose destination…</button></div>
    <label class="field"><span>Exclude rules (one pattern per line)</span>
      <textarea id="pfExcludes">${esc(v.excludes.join('\n'))}</textarea></label>
    <p class="muted small">A pattern without a slash matches any file or folder name (<code>node_modules</code>, <code>*.tmp</code>).
    A pattern with a slash matches the path inside the source (<code>build/**</code>, <code>docs/*.md</code>).</p>
    <div class="grid">
      <label class="field"><span>Schedule</span>
        <select id="pfFreq">
          <option value="manual" ${v.schedule.frequency === 'manual' ? 'selected' : ''}>Manual only</option>
          <option value="daily" ${v.schedule.frequency === 'daily' ? 'selected' : ''}>Daily</option>
          <option value="weekly" ${v.schedule.frequency === 'weekly' ? 'selected' : ''}>Weekly</option>
        </select></label>
      <label class="field"><span>Time</span><input type="time" id="pfTime" value="${esc(v.schedule.time)}"></label>
      <label class="field"><span>Weekday (weekly)</span>
        <select id="pfWeekday">${['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
          .map((d, i) => `<option value="${i}" ${v.schedule.weekday === i ? 'selected' : ''}>${d}</option>`).join('')}</select></label>
      <label class="field"><span>Snapshots to keep (guidance)</span>
        <input type="text" id="pfKeep" inputmode="numeric" value="${esc(v.keepSnapshots)}"></label>
    </div>
    <label class="switch-row"><span>Verify hashes after every backup (recommended)</span>
      <input type="checkbox" id="pfVerify" ${v.verifyAfterBackup ? 'checked' : ''}></label>
    <p class="muted small">Keeping guidance never deletes anything automatically. Pruning always asks you first and lists the snapshots.</p>
    <div class="row mt14">
      <button class="btn" id="pfSave">${isNew ? 'Create profile' : 'Save changes'}</button>
      <button class="btn ghost" id="pfCancel">Back</button>
    </div></div>`;
}
function viewProfiles() {
  if (editingProfile !== null) return `<div class="view">${profileForm(editingProfile === 'new' ? null : state.profiles.find(p => p.id === editingProfile))}</div>`;
  return `<div class="view">
    <div class="row mb16"><button class="btn" id="newProfile">New profile</button></div>
    ${!state.profiles.length ? '<div class="card empty"><div class="big">No profiles yet</div><p>A profile defines what to back up, where snapshots go, exclude rules, and schedule.</p></div>' : ''}
    ${state.profiles.map(p => `<div class="card">
      <h2>${esc(p.name)}</h2>
      <div>${scheduleChip(p)}<span class="chip">${esc(p.schedule.frequency)}${p.schedule.frequency !== 'manual' ? ' at ' + esc(p.schedule.time) : ''}</span>
      <span class="chip">${p.verifyAfterBackup ? 'Verify after backup: on' : 'Verify after backup: off'}</span></div>
      <p class="muted small">Sources: ${p.sources.map(esc).join(' · ')}<br>
      Destination: ${esc(p.destination)}<br>
      Excludes: ${p.excludes.length ? p.excludes.map(esc).join(', ') : 'none'}<br>
      Last backup: ${esc(fmtDate(p.lastRunAt))}${p.lastSnapshot ? ` (snapshot ${esc(p.lastSnapshot)})` : ''}</p>
      <div class="row">
        <button class="btn" data-backup="${esc(p.id)}">Preview backup</button>
        <button class="btn ghost" data-edit="${esc(p.id)}">Edit</button>
        <button class="btn ghost" data-openfolder="${esc(p.id)}">Open snapshot folder</button>
        <button class="btn danger" data-delprofile="${esc(p.id)}">Delete profile</button>
      </div></div>`).join('')}
  </div>`;
}

function jobCard() {
  if (!activeJob) return '';
  return `<div class="card" id="jobCard"><h2>${activeJob.kind === 'backup' ? 'Backup running' : 'Restore running'}</h2>
    <div class="progress"><div id="jobBar"></div></div>
    <p class="muted small" id="jobText">Starting…</p>
    <div class="row"><button class="btn danger" id="jobCancel">Cancel</button></div></div>`;
}
function resultCard() {
  if (!lastResult) return '';
  return `<div class="notice ${lastResult.ok ? 'ok' : 'danger'}">${esc(lastResult.text)}</div>`;
}
function viewBackup() {
  const p = currentProfile();
  if (!p) return `<div class="view"><div class="card empty"><div class="big">Create a profile first</div>
    <p>Backup needs a profile that says what to protect and where snapshots go.</p>
    <div class="row row-center mt14"><button class="btn" data-go="profiles">Go to Profiles</button></div></div></div>`;
  const pv = backupPreview && backupPreview.profileId === p.id ? backupPreview.summary : null;
  return `<div class="view">
    <div class="card"><h2>Back up a profile</h2>
      <label class="field"><span>Profile</span>
        <select id="backupProfile">${profileOptions(p.id)}</select></label>
      <p class="muted small">Sources: ${p.sources.map(esc).join(' · ')}<br>Destination: ${esc(p.destination)}</p>
      <div class="row"><button class="btn" id="planBackup" ${activeJob ? 'disabled' : ''}>Preview backup (dry run)</button></div>
      <p class="muted small">The preview hashes changed files and classifies everything before a single byte is written. Previews expire after 15 minutes.</p>
    </div>
    ${jobCard()}${resultCard()}
    ${pv ? `<div class="card"><h2>Preview ${pv.previousSnapshot ? `(incremental from ${esc(pv.previousSnapshot)})` : '(first snapshot)'}</h2>
      <div class="grid">
        <div><div class="stat ok">${pv.addedCount}</div><p class="muted">New files</p></div>
        <div><div class="stat">${pv.changedCount}</div><p class="muted">Changed files</p></div>
        <div><div class="stat">${pv.unchangedCount}</div><p class="muted">Unchanged (linked)</p></div>
        <div><div class="stat red">${pv.removedCount}</div><p class="muted">Removed since last</p></div>
      </div>
      <p>To copy: <strong>${esc(fmtBytes(pv.bytesToCopy))}</strong> of ${esc(fmtBytes(pv.bytesTotal))} total.
      ${pv.destFreeBytes != null ? `Free at destination: ${esc(fmtBytes(pv.destFreeBytes))}.` : ''}
      Hash engine: ${esc(pv.hashEngine)}.</p>
      ${pv.warnings.map(w => `<div class="notice danger">${esc(w)}</div>`).join('')}
      <h3>New files</h3>${fileList(pv.added, 'No new files.', pv.addedTruncated, pv.addedCount, pv.sampleLimit)}
      <h3>Changed files</h3>${fileList(pv.changed, 'No changed files.', pv.changedTruncated, pv.changedCount, pv.sampleLimit)}
      <h3>Removed since last snapshot (kept in older snapshots)</h3>${fileList(pv.removed.map(rel => ({ rel })), 'Nothing removed.', pv.removedTruncated, pv.removedCount, pv.sampleLimit)}
      <h3>Skipped (${pv.skippedCount})</h3>${fileList(pv.skipped, 'Nothing skipped.', pv.skippedTruncated, pv.skippedCount, pv.sampleLimit)}
      <div class="row mt16">
        <button class="btn" id="runBackup" ${activeJob ? 'disabled' : ''}>Run backup exactly as previewed</button>
        <button class="btn ghost" id="discardPreview">Discard preview</button>
      </div></div>` : ''}
  </div>`;
}

function viewSnapshots() {
  const p = currentProfile();
  if (!p) return `<div class="view"><div class="card empty"><div class="big">Create a profile first</div>
    <div class="row row-center mt14"><button class="btn" data-go="profiles">Go to Profiles</button></div></div></div>`;
  const snaps = snapshotsCache && snapshotsCache.profileId === p.id ? snapshotsCache.snapshots : null;
  const rp = restorePreview && restorePreview.profileId === p.id ? restorePreview.summary : null;
  return `<div class="view">
    <div class="card"><h2>Snapshots</h2>
      <label class="field"><span>Profile</span><select id="snapProfile">${profileOptions(p.id)}</select></label>
      <div class="row"><button class="btn" id="loadSnaps">Load snapshots</button>
      <button class="btn ghost" data-openfolder="${esc(p.id)}">Open snapshot folder</button></div>
      ${snapshotsCache && snapshotsCache.profileId === p.id ? `<p class="muted small">Stored in ${esc(snapshotsCache.profileDir)}</p>` : ''}
    </div>
    ${jobCard()}${resultCard()}
    ${snaps ? (snaps.length ? `<div class="card"><h2>${snaps.length} snapshot${snaps.length === 1 ? '' : 's'}</h2>
      <table><tr><th>Delete</th><th>Snapshot</th><th>Files</th><th>Size</th><th>State</th><th>Actions</th></tr>
      ${snaps.map(s => `<tr>
        <td><input type="checkbox" class="pruneBox" value="${esc(s.name)}" aria-label="Select snapshot ${esc(s.name)} for deletion"></td>
        <td><strong>${esc(s.name)}</strong><br><span class="muted small">${esc(fmtDate(s.createdAt))}</span></td>
        <td>${s.fileCount}</td><td>${esc(fmtBytes(s.totalBytes))}</td>
        <td>${s.manifestOk ? '<span class="chip ok">Manifest OK</span>' : '<span class="chip bad">Manifest problem</span>'}
            ${s.verifiedAt ? '<span class="chip gold">Verified at backup</span>' : ''}
            ${s.manifestTruncated ? `<span class="chip bad">Manifest truncated (${s.manifestTotalFiles} files listed)</span>` : ''}</td>
        <td><div class="row">
          <button class="btn ghost" data-verify="${esc(s.name)}">Verify</button>
          <button class="btn" data-restore="${esc(s.name)}">Restore…</button>
        </div></td></tr>`).join('')}</table>
      <div class="row mt16">
        <button class="btn danger" id="pruneBtn">Delete selected snapshots…</button>
      </div>
      <p class="muted small">Deletion always asks for confirmation and lists the snapshots. Nothing is pruned automatically.
      Guidance for this profile: keep about ${esc(p.keepSnapshots)} snapshots.</p></div>`
      : '<div class="card empty"><div class="big">No snapshots yet</div><p>Run a backup from the Backup view.</p></div>') : ''}
    <div class="card" id="restoreCard"><h2>Restore</h2>
      <label class="field"><span>Snapshot name</span><input type="text" id="restoreSnap" value="${esc(rp ? rp.snapshot : (snaps && snaps[0] ? snaps[0].name : ''))}" placeholder="2026-12-16_200000"></label>
      <label class="field"><span>Target folder</span><input type="text" id="restoreTarget" value="${esc(rp ? rp.target : '')}" placeholder="/home/you/RestoredFiles"></label>
      <div class="row"><button class="btn ghost" id="pickTarget">Choose target…</button>
      <button class="btn" id="planRestore" ${activeJob ? 'disabled' : ''}>Preview restore (dry run)</button></div>
      <p class="muted small">Restore never deletes files in the target. Overwrites are listed in the preview and need your confirmation.</p>
      ${rp ? `<h3>Restore preview: ${esc(rp.snapshot)} → ${esc(rp.target)}</h3>
        <div class="grid">
          <div><div class="stat ok">${rp.createCount}</div><p class="muted">Files to create</p></div>
          <div><div class="stat red">${rp.overwriteCount}</div><p class="muted">Files to overwrite</p></div>
          <div><div class="stat">${rp.identicalCount}</div><p class="muted">Already identical</p></div>
        </div>
        <p>To write: <strong>${esc(fmtBytes(rp.bytesToWrite))}</strong>.</p>
        ${rp.blocked.length ? `<div class="notice danger">Blocked (${rp.blockedCount != null ? rp.blockedCount : rp.blocked.length}; symbolic link or non-file at destination, will not be touched): ${rp.blocked.map(esc).join(', ')}${rp.blockedTruncated ? ` … showing ${rp.blocked.length} of ${rp.blockedCount} (list capped at ${rp.sampleLimit || 200})` : ''}</div>` : ''}
        <h3>Files to create</h3>${fileList(rp.create, 'No new files.', rp.createTruncated, rp.createCount, rp.sampleLimit)}
        <h3>Files to overwrite</h3>${fileList(rp.overwrite, 'Nothing will be overwritten.', rp.overwriteTruncated, rp.overwriteCount, rp.sampleLimit)}
        <div class="row mt16">
          <button class="btn danger" id="runRestore" ${activeJob ? 'disabled' : ''}>Restore exactly as previewed…</button>
          <button class="btn ghost" id="discardRestore">Discard preview</button>
        </div>` : ''}
    </div>
  </div>`;
}

function viewSchedule() {
  return `<div class="view">
    <div class="card"><h2>How scheduling works</h2>
      <p>Each profile can be manual, daily, or weekly. BackupForge shows the next due time and flags overdue profiles.
      Installing a schedule timer creates a systemd user timer that runs BackupForge headlessly at that time;
      your computer must be on, and a missed run catches up after sleep or shutdown.</p></div>
    ${!state.profiles.length ? '<div class="card empty"><div class="big">No profiles yet</div></div>' : ''}
    ${state.profiles.map(p => `<div class="card"><h2>${esc(p.name)}</h2>
      <div>${scheduleChip(p)}<span class="chip">${esc(p.schedule.frequency)}${p.schedule.frequency !== 'manual' ? ` at ${esc(p.schedule.time)}` : ''}</span>
      <span class="chip">Last backup: ${esc(fmtDate(p.lastRunAt))}</span></div>
      <p class="muted small" id="timer-${esc(p.id)}">Timer status: checking…</p>
      <div class="row">
        <button class="btn" data-timer-install="${esc(p.id)}" ${p.schedule.frequency === 'manual' ? 'disabled' : ''}>Install schedule timer</button>
        <button class="btn ghost" data-timer-remove="${esc(p.id)}">Remove timer</button>
        <button class="btn ghost" data-edit="${esc(p.id)}">Edit schedule</button>
      </div>
      ${p.schedule.frequency === 'manual' ? '<p class="muted small">Set a daily or weekly schedule in the profile editor to enable the timer.</p>' : ''}
    </div>`).join('')}
  </div>`;
}

function viewGuide() {
  return `<div class="view guide"><div class="card">
    ${window.BF_GUIDE.map(s => `<h2>${esc(s.h)}</h2>${s.body.map(par => `<p>${esc(par)}</p>`).join('')}`).join('')}
  </div></div>`;
}
function viewPro() {
  return `<div class="view">
    <div class="card"><h2>Free version</h2>
      <p>Complete for local backup: profiles, incremental snapshots with hardlinks, SHA-256 verification,
      restore preview, exclude rules, schedules with a system timer, and a full guide. No account, no telemetry, fully offline.</p></div>
    <div class="card"><h2>Planned Pro capabilities</h2>
      <ul>
        <li>Encrypted snapshots with a passphrase you control</li>
        <li>Remote and removable-media destinations with rotation</li>
        <li>Retention policies (daily, weekly, monthly) with previewed pruning</li>
        <li>Priority support</li>
      </ul>
      <div class="notice">This build contains entitlement architecture only. There is no checkout, wallet, or payment code,
      and nothing to buy inside the app yet. Sponsor and payment details will be published by A.R.J when they are ready;
      BackupForge will never invent a payment address.</div></div>
  </div>`;
}
function viewSettings() {
  return `<div class="view">
    <div class="card"><h2>Settings</h2>
      <label class="switch-row"><span>Reduce motion</span>
        <input type="checkbox" id="settingsMotion" ${state.settings.reduceMotion ? 'checked' : ''}></label>
      <p class="muted small">Animations also respect your operating system reduced-motion preference.</p></div>
    <div class="card"><h2>About</h2>
      <p><strong>BackupForge ${esc(state.version)}</strong> by A.R.J. Safe local backup and restore for Ubuntu.</p>
      <p class="muted small">Hash engine: ${state.hashEngineAvailable ? 'Rust helper (measured faster) with Node fallback' : 'Node fallback (Rust helper not found)'}.
      Proprietary A.R.J License. Works fully offline; no account and no telemetry.</p></div>
    <div class="card"><h2>History</h2>
      ${state.history.length ? `<table><tr><th>When</th><th>Profile</th><th>Event</th><th>Detail</th></tr>
        ${state.history.map(h => `<tr><td>${esc(fmtDate(h.at))}</td><td>${esc(h.profile || '')}</td><td>${esc(h.kind)}</td><td>${esc(h.detail || '')}</td></tr>`).join('')}</table>
        ${state.historyTruncated ? `<p class="muted small">Showing the ${state.history.length} most recent of ${state.historyTotal} history entries (list capped at ${state.historyLimit}).</p>` : ''}`
        : '<p class="muted">No history yet.</p>'}
    </div>
  </div>`;
}

const RENDER = { overview: viewOverview, profiles: viewProfiles, backup: viewBackup,
  snapshots: viewSnapshots, schedule: viewSchedule, guide: viewGuide, pro: viewPro, settings: viewSettings };

function render() {
  const meta = VIEWS.find(v => v[0] === view);
  $('#viewTitle').textContent = meta[1];
  $('#viewSub').textContent = meta[2];
  $('#nav').innerHTML = VIEWS.map(([id, label]) =>
    `<button data-view="${id}" class="${id === view ? 'active' : ''}" aria-current="${id === view}"><span class="dot"></span>${esc(label)}</button>`).join('');
  $('#content').innerHTML = RENDER[view]();
  bind();
  if (view === 'schedule') refreshTimerStatus();
}
async function go(next) {
  if (editingProfile !== null && !(await confirmDiscardProfile())) return false;
  view = next;
  closeDrawer();
  render();
  $('#content').focus({ preventScroll: true });
  window.scrollTo(0, 0);
  return true;
}
function closeDrawer() {
  $('#drawer').classList.remove('open');
  $('#scrim').hidden = true;
  $('#menuBtn').setAttribute('aria-expanded', 'false');
}
async function refresh() {
  const keepForm = profileDirty();
  state = await call(api.state());
  if (!selectedProfile && state.profiles.length) selectedProfile = state.profiles[0].id;
  document.body.classList.toggle('reduce-motion', !!state.settings.reduceMotion);
  $('#reduceMotion').checked = !!state.settings.reduceMotion;
  if (!keepForm) render();
}
async function refreshTimerStatus() {
  for (const p of state.profiles) {
    const el = document.getElementById(`timer-${p.id}`);
    if (!el) continue;
    try {
      const s = await call(api.timer(p.id, 'status'));
      el.textContent = `Timer status: ${s.installed ? (s.active ? 'installed and active' : 'installed but not active') : 'not installed'}.`;
    } catch (e) { el.textContent = `Timer status unavailable: ${e.message}`; }
  }
}
async function loadSnapshots(profileId) {
  snapshotsCache = { profileId, ...(await call(api.snapshots(profileId))) };
}

/* ---------------- events ---------------- */
function bind() {
  if (document.getElementById('pfName')) profileFormInitial = profileFormValues();
  document.querySelectorAll('#nav [data-view]').forEach(b =>
    b.addEventListener('click', () => go(b.dataset.view)));
  document.querySelectorAll('[data-go]').forEach(b =>
    b.addEventListener('click', () => go(b.dataset.go)));
  document.querySelectorAll('[data-backup]').forEach(b =>
    b.addEventListener('click', () => { selectedProfile = b.dataset.backup; backupPreview = null; go('backup'); }));
  document.querySelectorAll('[data-snaps]').forEach(b =>
    b.addEventListener('click', async () => {
      selectedProfile = b.dataset.snaps; go('snapshots');
      try { await loadSnapshots(selectedProfile); render(); } catch (e) { toast(e.message); }
    }));
  document.querySelectorAll('[data-edit]').forEach(b =>
    b.addEventListener('click', () => { editingProfile = b.dataset.edit; go('profiles'); }));
  document.querySelectorAll('[data-openfolder]').forEach(b =>
    b.addEventListener('click', async () => {
      try { await call(api.openFolder(b.dataset.openfolder)); } catch (e) { toast(e.message); }
    }));
  document.querySelectorAll('[data-delprofile]').forEach(b =>
    b.addEventListener('click', async () => {
      const p = state.profiles.find(x => x.id === b.dataset.delprofile);
      const ok = await confirmModal({
        title: 'Delete this profile?',
        bodyHtml: `<p>Profile <strong>${esc(p.name)}</strong> and its schedule timer will be removed.</p>
          <p>Existing snapshots on disk in <code>${esc(p.destination)}</code> will be <strong>kept</strong>. Nothing else is deleted.</p>`,
        confirmLabel: 'Delete profile', danger: true,
      });
      if (!ok) return;
      try {
        const r = await call(api.deleteProfile(p.id, true));
        toast(r.note);
        if (selectedProfile === p.id) selectedProfile = null;
        backupPreview = restorePreview = snapshotsCache = null;
        await refresh();
      } catch (e) { toast(e.message); }
    }));

  const newBtn = $('#newProfile');
  if (newBtn) newBtn.addEventListener('click', () => { editingProfile = 'new'; render(); });
  const pfCancel = $('#pfCancel');
  if (pfCancel) pfCancel.addEventListener('click', async () => {
    if (await confirmDiscardProfile()) { editingProfile = null; profileFormInitial = null; render(); }
  });
  const pfAdd = $('#pfAddSource');
  if (pfAdd) pfAdd.addEventListener('click', async () => {
    const r = await call(api.pickFolder('Choose a source folder')).catch(e => ({ path: null, err: e }));
    if (r.path) {
      const ta = $('#pfSources');
      ta.value = (ta.value.trim() ? ta.value.trim() + '\n' : '') + r.path;
    }
  });
  document.querySelectorAll('[data-suggest]').forEach(b =>
    b.addEventListener('click', () => {
      const ta = $('#pfSources');
      if (!ta.value.split('\n').includes(b.dataset.suggest))
        ta.value = (ta.value.trim() ? ta.value.trim() + '\n' : '') + b.dataset.suggest;
    }));
  const pfDest = $('#pfPickDest');
  if (pfDest) pfDest.addEventListener('click', async () => {
    const r = await call(api.pickFolder('Choose the destination folder')).catch(() => ({ path: null }));
    if (r.path) $('#pfDest').value = r.path;
  });
  const pfSave = $('#pfSave');
  if (pfSave) pfSave.addEventListener('click', async () => {
    const profile = {
      id: editingProfile && editingProfile !== 'new' ? editingProfile : undefined,
      name: $('#pfName').value,
      sources: $('#pfSources').value.split('\n').map(s => s.trim()).filter(Boolean),
      destination: $('#pfDest').value.trim(),
      excludes: $('#pfExcludes').value.split('\n').map(s => s.trim()).filter(Boolean),
      schedule: { frequency: $('#pfFreq').value, time: $('#pfTime').value || '20:00', weekday: Number($('#pfWeekday').value) },
      keepSnapshots: Number($('#pfKeep').value) || 10,
      verifyAfterBackup: $('#pfVerify').checked,
    };
    try {
      const saved = await call(api.saveProfile(profile));
      selectedProfile = saved.id;
      editingProfile = null; profileFormInitial = null;
      backupPreview = restorePreview = snapshotsCache = null;
      toast(`Profile saved: ${saved.name}`);
      await refresh();
    } catch (e) { toast(e.message); }
  });

  const backupSel = $('#backupProfile');
  if (backupSel) backupSel.addEventListener('change', () => { selectedProfile = backupSel.value; backupPreview = null; render(); });
  const planBtn = $('#planBackup');
  if (planBtn) planBtn.addEventListener('click', async () => {
    planBtn.disabled = true; planBtn.textContent = 'Scanning and hashing…';
    try {
      const r = await call(api.planBackup(selectedProfile));
      backupPreview = { profileId: selectedProfile, token: r.token, summary: r.summary };
      lastResult = null;
      render();
    } catch (e) { toast(e.message); render(); }
  });
  const discard = $('#discardPreview');
  if (discard) discard.addEventListener('click', () => { backupPreview = null; render(); });
  const runBtn = $('#runBackup');
  if (runBtn) runBtn.addEventListener('click', async () => {
    try {
      const r = await call(api.runBackup(selectedProfile, backupPreview.token));
      activeJob = { jobId: r.jobId, kind: 'backup' };
      backupPreview = null; lastResult = null;
      render();
    } catch (e) { toast(e.message); backupPreview = null; render(); }
  });

  const snapSel = $('#snapProfile');
  if (snapSel) snapSel.addEventListener('change', () => { selectedProfile = snapSel.value; snapshotsCache = null; restorePreview = null; render(); });
  const loadBtn = $('#loadSnaps');
  if (loadBtn) loadBtn.addEventListener('click', async () => {
    loadBtn.disabled = true; loadBtn.textContent = 'Loading…';
    try { await loadSnapshots(selectedProfile); render(); }
    catch (e) { toast(e.message); render(); }
  });
  document.querySelectorAll('[data-verify]').forEach(b =>
    b.addEventListener('click', async () => {
      b.disabled = true; b.textContent = 'Verifying…';
      try {
        const r = await call(api.verify(selectedProfile, b.dataset.verify));
        lastResult = r.ok
          ? { ok: true, text: `Snapshot ${b.dataset.verify} verified: all ${r.checked} file hashes match the manifest.` }
          : { ok: false, text: `Snapshot ${b.dataset.verify} has problems: ${r.mismatches.length} mismatched, ${r.missing.length} missing. ${(r.mismatches.concat(r.missing)).slice(0, 8).join(', ')}${r.mismatches.length + r.missing.length > 8 ? ` … and ${r.mismatches.length + r.missing.length - 8} more (list truncated)` : ''}` };
        await refresh();
      } catch (e) { toast(e.message); render(); }
    }));
  document.querySelectorAll('[data-restore]').forEach(b =>
    b.addEventListener('click', () => {
      $('#restoreSnap').value = b.dataset.restore;
      $('#restoreCard').scrollIntoView({ behavior: document.body.classList.contains('reduce-motion') ? 'auto' : 'smooth' });
      $('#restoreTarget').focus();
    }));
  const pruneBtn = $('#pruneBtn');
  if (pruneBtn) pruneBtn.addEventListener('click', async () => {
    const chosen = [...document.querySelectorAll('.pruneBox:checked')].map(x => x.value);
    if (!chosen.length) { toast('Tick at least one snapshot to delete.'); return; }
    const ok = await confirmModal({
      title: 'Delete these snapshots permanently?',
      bodyHtml: `<p>The following ${chosen.length} snapshot${chosen.length === 1 ? '' : 's'} will be deleted from disk. This cannot be undone. Files hardlinked from other snapshots remain available there.</p>
        <ul>${chosen.map(c => `<li><code>${esc(c)}</code></li>`).join('')}</ul>`,
      confirmLabel: `Delete ${chosen.length} snapshot${chosen.length === 1 ? '' : 's'}`, danger: true,
    });
    if (!ok) return;
    try {
      const r = await call(api.prune(selectedProfile, chosen, true));
      toast(`Deleted: ${r.removed.join(', ') || 'none'}${r.refused.length ? `. Refused: ${r.refused.join(', ')}` : ''}`);
      await loadSnapshots(selectedProfile);
      await refresh();
    } catch (e) { toast(e.message); }
  });
  const pickTarget = $('#pickTarget');
  if (pickTarget) pickTarget.addEventListener('click', async () => {
    const r = await call(api.pickFolder('Choose the restore target folder')).catch(() => ({ path: null }));
    if (r.path) $('#restoreTarget').value = r.path;
  });
  const planRestoreBtn = $('#planRestore');
  if (planRestoreBtn) planRestoreBtn.addEventListener('click', async () => {
    planRestoreBtn.disabled = true; planRestoreBtn.textContent = 'Comparing…';
    try {
      const r = await call(api.planRestore(selectedProfile, $('#restoreSnap').value.trim(), $('#restoreTarget').value.trim()));
      restorePreview = { profileId: selectedProfile, token: r.token, summary: r.summary };
      lastResult = null;
      render();
    } catch (e) { toast(e.message); render(); }
  });
  const discardRestore = $('#discardRestore');
  if (discardRestore) discardRestore.addEventListener('click', () => { restorePreview = null; render(); });
  const runRestoreBtn = $('#runRestore');
  if (runRestoreBtn) runRestoreBtn.addEventListener('click', async () => {
    const s = restorePreview.summary;
    const ok = await confirmModal({
      title: 'Restore exactly as previewed?',
      bodyHtml: `<p>${s.createCount} file${s.createCount === 1 ? '' : 's'} will be created and
        <strong>${s.overwriteCount} existing file${s.overwriteCount === 1 ? '' : 's'} will be overwritten</strong>
        in <code>${esc(s.target)}</code>. Nothing in the target folder will be deleted.</p>`,
      confirmLabel: 'Restore now', danger: s.overwriteCount > 0,
    });
    if (!ok) return;
    try {
      const r = await call(api.runRestore(selectedProfile, restorePreview.token, true));
      activeJob = { jobId: r.jobId, kind: 'restore' };
      restorePreview = null; lastResult = null;
      render();
    } catch (e) { toast(e.message); restorePreview = null; render(); }
  });

  document.querySelectorAll('[data-timer-install]').forEach(b =>
    b.addEventListener('click', async () => {
      b.disabled = true;
      try { const r = await call(api.timer(b.dataset.timerInstall, 'install')); toast(r.message); }
      catch (e) { toast(e.message); }
      render();
    }));
  document.querySelectorAll('[data-timer-remove]').forEach(b =>
    b.addEventListener('click', async () => {
      try { const r = await call(api.timer(b.dataset.timerRemove, 'remove')); toast(r.message); }
      catch (e) { toast(e.message); }
      render();
    }));

  const cancelBtn = $('#jobCancel');
  if (cancelBtn) cancelBtn.addEventListener('click', async () => {
    if (activeJob) { await api.cancelJob(activeJob.jobId).catch(() => {}); toast('Cancelling safely…'); }
  });
  const motion = $('#settingsMotion');
  if (motion) motion.addEventListener('change', async () => {
    state.settings = await call(api.setSettings(motion.checked));
    document.body.classList.toggle('reduce-motion', motion.checked);
    $('#reduceMotion').checked = motion.checked;
  });
}

/* ---------------- global ---------------- */
$('#menuBtn').addEventListener('click', () => {
  const open = $('#drawer').classList.toggle('open');
  $('#scrim').hidden = !open;
  $('#menuBtn').setAttribute('aria-expanded', String(open));
});
$('#scrim').addEventListener('click', closeDrawer);
document.addEventListener('keydown', e => { if (e.key === 'Escape') closeDrawer(); });
$('#refreshBtn').addEventListener('click', async () => {
  if (profileDirty() && !(await confirmDiscardProfile())) return;
  refresh().catch(e => toast(e.message));
});
$('#reduceMotion').addEventListener('change', async e => {
  state.settings = await call(api.setSettings(e.target.checked));
  document.body.classList.toggle('reduce-motion', e.target.checked);
});
api.onProgress(({ jobId, done, total, rel }) => {
  if (!activeJob || activeJob.jobId !== jobId) return;
  const bar = $('#jobBar'), text = $('#jobText');
  if (bar) bar.style.width = `${total ? Math.round(100 * done / total) : 100}%`;
  if (text) text.textContent = `${done} of ${total} files — ${rel}`;
});
api.onJobDone(async ({ jobId, ok, result, error, cancelled }) => {
  if (!activeJob || activeJob.jobId !== jobId) return;
  const kind = activeJob.kind;
  activeJob = null;
  if (ok && kind === 'backup') {
    lastResult = { ok: true, text: `Backup complete: snapshot ${result.snapshot}, ${result.fileCount} files (${result.copied} copied, ${result.linked} linked${result.failures.length ? `, ${result.failures.length} failures` : ''})${result.verify ? ', hashes verified' : ''}.` };
    snapshotsCache = null;
  } else if (ok) {
    lastResult = { ok: result.mismatches.length === 0, text: `Restore complete: ${result.written} files written and hash-verified, ${result.identical} already identical${result.failures.length ? `, ${result.failures.length} failures` : ''}${result.blocked.length ? `, ${result.blocked.length} blocked` : ''}.` };
  } else {
    lastResult = { ok: false, text: cancelled ? `${kind === 'backup' ? 'Backup' : 'Restore'} cancelled. ${error}` : `Failed: ${error}` };
  }
  await refresh().catch(() => render());
});
refresh().catch(e => { $('#content').innerHTML = `<div class="card"><h2>Could not load</h2><p>${esc(e.message)}</p></div>`; });

/* ---------- Back law (2026-12-17) ----------
   Internal Back/navigation is immediate unless unsaved changes or a running
   operation would be lost; then a clear Keep/Discard (or Stay/Cancel)
   choice is shown. The renderer also reports dirty/running state to the
   main process, which asks Stay / Exit before the window closes. */
function backLawConfirm({ title, body, keepLabel = 'Keep editing', discardLabel = 'Discard' }) {
  return new Promise(resolve => {
    const overlay = document.createElement('div');
    overlay.setAttribute('role', 'alertdialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-label', title);
    overlay.style.cssText = 'position:fixed;inset:0;z-index:9999;display:flex;' +
      'align-items:center;justify-content:center;padding:18px;box-sizing:border-box;' +
      'background:rgba(0,0,0,.72)';
    const card = document.createElement('div');
    card.style.cssText = 'box-sizing:border-box;width:min(440px,92vw);max-height:88vh;overflow:auto;' +
      'background:linear-gradient(160deg,#1c1a17,#0a0a0c 55%);color:#f5efe2;' +
      'border:1px solid #e8b33c;border-radius:16px;padding:22px;' +
      'box-shadow:0 18px 50px rgba(0,0,0,.65),inset 0 1px 0 rgba(255,255,255,.14);' +
      'font:15px/1.5 system-ui,sans-serif';
    const h = document.createElement('h2');
    h.textContent = title;
    h.style.cssText = 'margin:0 0 10px;font-size:19px;color:#ffd977;overflow-wrap:anywhere';
    const p = document.createElement('p');
    p.textContent = body;
    p.style.cssText = 'margin:0 0 18px;color:#e8e0cd;overflow-wrap:anywhere';
    const row = document.createElement('div');
    row.style.cssText = 'display:flex;gap:10px;justify-content:flex-end;flex-wrap:wrap';
    const keep = document.createElement('button');
    keep.type = 'button'; keep.textContent = keepLabel;
    keep.style.cssText = 'min-height:44px;padding:10px 18px;border-radius:10px;cursor:pointer;' +
      'background:transparent;color:#ffd977;border:1px solid #e8b33c;font:inherit;font-weight:600';
    const discard = document.createElement('button');
    discard.type = 'button'; discard.textContent = discardLabel;
    discard.style.cssText = 'min-height:44px;padding:10px 18px;border-radius:10px;cursor:pointer;' +
      'background:linear-gradient(160deg,#ff4d55,#b3001b);color:#fff;border:1px solid #ff8a90;' +
      'font:inherit;font-weight:700;box-shadow:inset 0 1px 0 rgba(255,255,255,.35)';
    const done = value => {
      document.removeEventListener('keydown', onKey, true);
      overlay.remove();
      resolve(value);
    };
    const onKey = e => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); done(false); }
    };
    document.addEventListener('keydown', onKey, true);
    keep.addEventListener('click', () => done(false));
    discard.addEventListener('click', () => done(true));
    overlay.addEventListener('click', e => { if (e.target === overlay) done(false); });
    row.append(keep, discard);
    card.append(h, p, row);
    overlay.appendChild(card);
    document.body.appendChild(overlay);
    keep.focus();
  });
}
let __backLawLastState = '';
function backLawReport(bridge, dirty, running, detail) {
  const state = { dirty: !!dirty, running: !!running, detail: detail || '' };
  const key = JSON.stringify(state);
  if (key === __backLawLastState) return;
  __backLawLastState = key;
  try {
    if (bridge && typeof bridge.reportExitState === 'function') bridge.reportExitState(state);
  } catch { /* main process also tracks running work itself */ }
}
function backLawWatch(bridge, check) {
  const tick = () => {
    try {
      const r = check() || {};
      backLawReport(bridge, r.dirty, r.running, r.detail);
    } catch { /* a transient DOM state must never break the app */ }
  };
  tick();
  setInterval(tick, 600);
}

backLawWatch(window.backupForge, () => ({
  dirty: profileDirty(),
  running: !!activeJob,
  detail: activeJob ? `A ${activeJob.kind} is running.`
    : profileDirty() ? 'The backup profile editor has unsaved changes.' : '',
}));
