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
let searchState = null;     // {profileId, query, result}
let retentionState = null;  // {profileId, preview}
let activeJob = null;       // {jobId, kind}
/* Renderer operations in flight (preview, verify, save, timer, ...).
   render() recreates buttons enabled, so without this a focus refresh
   during an operation re-enabled its button (double-click then hit
   the main-process busy refusal as a false error) and profile-save
   interim edits were silently discarded when the editor closed. */
const busyOps = new Set();
let lastResult = null;
let profileFormInitial = null;
/* Unsaved restore snapshot/target per profile id ({snap, target}; null
   means "no draft, use the preview/default"). Synced from the DOM on
   every render so typed input survives rerenders and navigation. */
const restoreDrafts = {};
const PF_IDS = ['pfName', 'pfSources', 'pfDest', 'pfExcludes', 'pfFreq',
  'pfTime', 'pfWeekday', 'pfKeep', 'pfVerify', 'pfEncrypt',
  'pfRetLast', 'pfRetDaily', 'pfRetWeekly', 'pfRetMonthly', 'pfRetAuto'];
function profileFormValues() {
  const g = id => {
    const e = document.getElementById(id);
    return e ? (e.type === 'checkbox' ? e.checked : e.value) : null;
  };
  return JSON.stringify(PF_IDS.map(g));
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
  ['snapshots', 'Snapshots & Restore', 'Search, verify, restore, retention'],
  ['schedule', 'Schedule', 'Daily or weekly, with a system timer'],
  ['guide', 'Guide', 'How BackupForge keeps your files safe'],
  ['pro', 'Pro', 'What is free, planned capabilities, and support'],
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
let modalOpen = false;
function confirmModal({ title, bodyHtml, confirmLabel, danger }) {
  /* A second confirm while one is open (double-click) must not overwrite
     the first modal and leak its promise; refuse it as a cancel. */
  if (modalOpen) return Promise.resolve(false);
  modalOpen = true;
  const previouslyFocused = document.activeElement;
  return new Promise(resolve => {
    const root = $('#modalRoot');
    root.innerHTML = `<div class="modal-back"><div class="modal" role="dialog" aria-modal="true" aria-label="${esc(title)}">
      <h2>${esc(title)}</h2><div>${bodyHtml}</div>
      <div class="row mt18">
        <button class="btn ghost" data-act="cancel">Cancel</button>
        <button class="btn ${danger ? 'danger' : ''}" data-act="ok">${esc(confirmLabel)}</button>
      </div></div></div>`;
    let settled = false;
    const onKey = e => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); done(false); }
      else if (e.key === 'Tab') {
        // Keep keyboard focus inside the modal while it is open.
        const btns = [...root.querySelectorAll('button')];
        if (!btns.length) return;
        const idx = btns.indexOf(document.activeElement);
        e.preventDefault();
        btns[(idx + (e.shiftKey ? -1 : 1) + btns.length) % btns.length].focus();
      }
    };
    const done = v => {
      if (settled) return; settled = true;
      modalOpen = false;
      document.removeEventListener('keydown', onKey, true);
      root.innerHTML = '';
      if (previouslyFocused && document.contains(previouslyFocused)) {
        try { previouslyFocused.focus({ preventScroll: true }); } catch { /* not focusable */ }
      }
      resolve(v);
    };
    root.querySelector('[data-act=cancel]').addEventListener('click', () => done(false));
    root.querySelector('[data-act=ok]').addEventListener('click', () => done(true));
    root.querySelector('.modal-back').addEventListener('click', e => { if (e.target === e.currentTarget) done(false); });
    document.addEventListener('keydown', onKey, true);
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
    schedule: { frequency: 'manual', time: '20:00', weekday: 0 }, keepSnapshots: 10, verifyAfterBackup: true,
    encryption: { enabled: false },
    retention: { keepLast: 10, keepDaily: 7, keepWeekly: 4, keepMonthly: 6, autoApply: false } };
  const ret = v.retention || { keepLast: v.keepSnapshots, keepDaily: 7, keepWeekly: 4, keepMonthly: 6, autoApply: false };
  const dis = busyOps.has('profileSave') ? 'disabled' : '';
  return `<div class="card"><h2>${isNew ? 'New profile' : `Edit profile: ${esc(v.name)}`}</h2>
    <label class="field"><span>Profile name</span>
      <input type="text" id="pfName" maxlength="80" ${dis} value="${esc(v.name)}" placeholder="For example: Documents and Pictures"></label>
    <label class="field"><span>Source folders (one absolute path per line)</span>
      <textarea id="pfSources" ${dis} placeholder="/home/you/Documents">${esc(v.sources.join('\n'))}</textarea></label>
    <div class="row">
      <button class="btn ghost" id="pfAddSource" ${dis}>Add source folder…</button>
      ${state.suggestions.map(s => `<button class="btn ghost" data-suggest="${esc(s)}" ${dis}>Add ${esc(s.split('/').pop())}</button>`).join('')}
    </div>
    <label class="field"><span>Destination folder (snapshots are stored here)</span>
      <input type="text" id="pfDest" ${dis} value="${esc(v.destination)}" placeholder="/media/you/BackupDisk"></label>
    <div class="row"><button class="btn ghost" id="pfPickDest" ${dis}>Choose destination…</button></div>
    <label class="field"><span>Exclude rules (one pattern per line)</span>
      <textarea id="pfExcludes" ${dis}>${esc(v.excludes.join('\n'))}</textarea></label>
    <p class="muted small">A pattern without a slash matches any file or folder name (<code>node_modules</code>, <code>*.tmp</code>).
    A pattern with a slash matches the path inside the source (<code>build/**</code>, <code>docs/*.md</code>).</p>
    <div class="grid">
      <label class="field"><span>Schedule</span>
        <select id="pfFreq" ${dis}>
          <option value="manual" ${v.schedule.frequency === 'manual' ? 'selected' : ''}>Manual only</option>
          <option value="daily" ${v.schedule.frequency === 'daily' ? 'selected' : ''}>Daily</option>
          <option value="weekly" ${v.schedule.frequency === 'weekly' ? 'selected' : ''}>Weekly</option>
        </select></label>
      <label class="field"><span>Time</span><input type="time" id="pfTime" ${dis} value="${esc(v.schedule.time)}"></label>
      <label class="field"><span>Weekday (weekly)</span>
        <select id="pfWeekday" ${dis}>${['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
          .map((d, i) => `<option value="${i}" ${v.schedule.weekday === i ? 'selected' : ''}>${d}</option>`).join('')}</select></label>
      <label class="field"><span>Snapshots to keep (guidance)</span>
        <input type="text" id="pfKeep" inputmode="numeric" ${dis} value="${esc(v.keepSnapshots)}"></label>
    </div>
    <label class="switch-row"><span>Verify hashes after every backup (recommended)</span>
      <input type="checkbox" id="pfVerify" ${dis} ${v.verifyAfterBackup ? 'checked' : ''}></label>
    <label class="switch-row"><span>Encrypt snapshots with a passphrase (free)</span>
      <input type="checkbox" id="pfEncrypt" ${dis} ${v.encryption && v.encryption.enabled ? 'checked' : ''}></label>
    <p class="muted small">Encrypted snapshots hide file and folder names and contents (AES-256-GCM, passphrase never stored).
    You type the passphrase for each backup, verify, search, and restore; if you lose it, encrypted snapshots cannot be recovered.
    Encrypted profiles are manual only, because a scheduled run cannot ask for the passphrase. The snapshot date, file count, and total size stay visible in the list.</p>
    <h3>Retention policy (free)</h3>
    <div class="grid">
      <label class="field"><span>Keep newest snapshots</span><input type="text" id="pfRetLast" inputmode="numeric" ${dis} value="${esc(ret.keepLast)}"></label>
      <label class="field"><span>Keep daily (days)</span><input type="text" id="pfRetDaily" inputmode="numeric" ${dis} value="${esc(ret.keepDaily)}"></label>
      <label class="field"><span>Keep weekly (weeks)</span><input type="text" id="pfRetWeekly" inputmode="numeric" ${dis} value="${esc(ret.keepWeekly)}"></label>
      <label class="field"><span>Keep monthly (months)</span><input type="text" id="pfRetMonthly" inputmode="numeric" ${dis} value="${esc(ret.keepMonthly)}"></label>
    </div>
    <label class="switch-row"><span>Apply retention automatically after each successful backup</span>
      <input type="checkbox" id="pfRetAuto" ${dis} ${ret.autoApply ? 'checked' : ''}></label>
    <p class="muted small">Retention keeps the newest snapshot always, plus the newest snapshot of each retained day, week, and month.
    With auto-apply off (the default), nothing is deleted until you preview the policy in Snapshots &amp; Restore and confirm the exact list.</p>
    <div class="row mt14">
      <button class="btn" id="pfSave" ${dis}>${isNew ? 'Create profile' : 'Save changes'}</button>
      <button class="btn ghost" id="pfCancel" ${dis}>Back</button>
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
      <span class="chip">${p.verifyAfterBackup ? 'Verify after backup: on' : 'Verify after backup: off'}</span>
      ${p.encryption && p.encryption.enabled ? '<span class="chip gold">Encrypted snapshots</span>' : ''}</div>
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
      <label class="field"><span>${p.encryption && p.encryption.enabled ? 'Snapshot passphrase (at least 12 characters, never stored)' : 'Passphrase (only if the previous snapshot is encrypted)'}</span>
        <input type="password" id="backupPass" autocomplete="off" placeholder="Passphrase, never stored"></label>
      ${p.encryption && p.encryption.enabled ? '<p class="muted small">The passphrase is kept only in memory for this preview (15 minutes) and the backup itself. Losing it means losing the encrypted snapshots.</p>' : ''}
      <div class="row"><button class="btn" id="planBackup" ${activeJob || busyOps.has('planBackup') ? 'disabled' : ''}>Preview backup (dry run)</button></div>
      <p class="muted small">The preview hashes every source file and classifies everything before a single byte is written. Previews expire after 15 minutes.</p>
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
        <button class="btn" id="runBackup" ${activeJob || busyOps.has('runBackup') ? 'disabled' : ''}>Run backup exactly as previewed</button>
        <button class="btn ghost" id="discardPreview" ${busyOps.has('runBackup') ? 'disabled' : ''}>Discard preview</button>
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
      <div class="row"><button class="btn" id="loadSnaps" ${busyOps.has('loadSnaps') ? 'disabled' : ''}>Load snapshots</button>
      <button class="btn ghost" data-openfolder="${esc(p.id)}">Open snapshot folder</button></div>
      ${snapshotsCache && snapshotsCache.profileId === p.id ? `<p class="muted small">Stored in ${esc(snapshotsCache.profileDir)}</p>` : ''}
      ${snapshotsCache && snapshotsCache.profileId === p.id && snapshotsCache.partials && snapshotsCache.partials.length
        ? `<div class="notice danger">${snapshotsCache.partials.length} incomplete partial snapshot folder${snapshotsCache.partials.length === 1 ? '' : 's'} from an interrupted run ${snapshotsCache.partials.length === 1 ? 'is' : 'are'} kept in the snapshot folder (${snapshotsCache.partials.map(x => esc(x.name)).join(', ')}). They are not usable snapshots and still use disk space. BackupForge never deletes them automatically; delete them manually in your file manager when you are sure no backup is running.</div>` : ''}
    </div>
    ${jobCard()}${resultCard()}
    ${snaps ? (snaps.length ? `<div class="card"><h2>${snaps.length} snapshot${snaps.length === 1 ? '' : 's'}</h2>
      <table><tr><th>Delete</th><th>Snapshot</th><th>Files</th><th>Size</th><th>State</th><th>Actions</th></tr>
      ${snaps.map(s => `<tr>
        <td><input type="checkbox" class="pruneBox" value="${esc(s.name)}" aria-label="Select snapshot ${esc(s.name)} for deletion"></td>
        <td><strong>${esc(s.name)}</strong><br><span class="muted small">${esc(fmtDate(s.createdAt))}</span></td>
        <td>${s.fileCount}</td><td>${esc(fmtBytes(s.totalBytes))}</td>
        <td>${s.encrypted ? '<span class="chip gold">Encrypted</span>' : s.manifestOk ? '<span class="chip ok">Manifest OK</span>' : '<span class="chip bad">Manifest problem</span>'}
            ${s.verifiedAt ? '<span class="chip gold">Verified at backup</span>' : ''}
            ${s.manifestTruncated ? `<span class="chip bad">Manifest truncated (${s.manifestTotalFiles} files listed)</span>` : ''}</td>
        <td><div class="row">
          <button class="btn ghost" data-verify="${esc(s.name)}" ${busyOps.has('verify:' + s.name) ? 'disabled' : ''}>Verify</button>
          <button class="btn" data-restore="${esc(s.name)}">Restore…</button>
        </div></td></tr>`).join('')}</table>
      <div class="row mt16">
        <button class="btn danger" id="pruneBtn" ${busyOps.has('prune') ? 'disabled' : ''}>Delete selected snapshots…</button>
      </div>
      <p class="muted small">Deletion always asks for confirmation and lists the snapshots.
      Retention policy: newest ${esc(p.retention ? p.retention.keepLast : p.keepSnapshots)}, daily ${esc(p.retention ? p.retention.keepDaily : 7)},
      weekly ${esc(p.retention ? p.retention.keepWeekly : 4)}, monthly ${esc(p.retention ? p.retention.keepMonthly : 6)}${p.retention && p.retention.autoApply ? ', auto-applied after backups' : ''}.</p></div>`
      : '<div class="card empty"><div class="big">No snapshots yet</div><p>Run a backup from the Backup view.</p></div>') : ''}
    <div class="card"><h2>Search snapshots</h2>
      <label class="field"><span>Passphrase for encrypted snapshots (never stored)</span>
        <input type="password" id="snapPass" autocomplete="off" placeholder="Only needed for encrypted snapshots"></label>
      <label class="field"><span>Search file paths in every snapshot</span>
        <input type="text" id="searchQuery" value="${esc(searchState && searchState.profileId === p.id ? searchState.query : '')}" placeholder="For example: report pdf"></label>
      <div class="row"><button class="btn" id="searchBtn" ${busyOps.has('search') ? 'disabled' : ''}>Search snapshots</button>
      <button class="btn ghost" id="retentionBtn" ${busyOps.has('retention') ? 'disabled' : ''}>Preview retention policy</button></div>
      <p class="muted small">Every word must appear in the file path. Encrypted snapshots are searched only with their passphrase and are reported as locked without it, never as “no matches”.</p>
      ${searchState && searchState.profileId === p.id ? `<h3>${searchState.result.totalMatches} match${searchState.result.totalMatches === 1 ? '' : 'es'} in ${searchState.result.searchedSnapshots} of ${searchState.result.totalSnapshots} snapshots</h3>
        ${searchState.result.lockedSnapshots ? `<div class="notice danger">${searchState.result.lockedSnapshots} encrypted snapshot(s) were locked (missing or wrong passphrase) and were not searched.</div>` : ''}
        ${searchState.result.corruptSnapshots ? `<div class="notice danger">${searchState.result.corruptSnapshots} snapshot(s) have a corrupt manifest and were not searched.</div>` : ''}
        ${searchState.result.results.length ? `<table><tr><th>Snapshot</th><th>File</th><th>Size</th><th>Action</th></tr>
          ${searchState.result.results.map(r => `<tr><td>${esc(r.snapshot)}${r.encrypted ? ' <span class="chip gold">Encrypted</span>' : ''}</td>
            <td><code>${esc(r.rel)}</code></td><td>${esc(fmtBytes(r.size))}</td>
            <td><button class="btn ghost" data-restore-file="${esc(r.snapshot)}" data-restore-rel="${esc(r.rel)}">Restore this file…</button></td></tr>`).join('')}</table>
          ${searchState.result.truncated ? `<p class="muted small">Showing ${searchState.result.results.length} of ${searchState.result.totalMatches} matches (list capped at ${searchState.result.limit}). Narrow the search to see the rest.</p>` : ''}`
          : '<p class="muted">No searched snapshot contains a matching path.</p>'}` : ''}
      ${retentionState && retentionState.profileId === p.id ? `<h3>Retention preview</h3>
        <p>Keep ${retentionState.preview.keep.length} of ${retentionState.preview.totalSnapshots} snapshots:</p>
        <ul>${retentionState.preview.keep.map(k => `<li><code>${esc(k.name)}</code> <span class="muted small">${esc(k.reasons.join('; '))}</span></li>`).join('') || '<li>None</li>'}</ul>
        <p>Would delete ${retentionState.preview.prune.length} snapshot${retentionState.preview.prune.length === 1 ? '' : 's'}:</p>
        <ul>${retentionState.preview.prune.map(n => `<li><code>${esc(n)}</code></li>`).join('') || '<li>Nothing — every snapshot is kept by the policy.</li>'}</ul>
        ${retentionState.preview.prune.length ? `<div class="row"><button class="btn danger" id="retentionApply" ${busyOps.has('retentionApply') ? 'disabled' : ''}>Delete exactly these ${retentionState.preview.prune.length} snapshots…</button></div>` : ''}` : ''}
    </div>
    <div class="card" id="restoreCard"><h2>Restore</h2>
      <label class="field"><span>Snapshot name</span><input type="text" id="restoreSnap" ${busyOps.has('planRestore') || busyOps.has('runRestore') ? 'disabled' : ''} value="${esc(restoreDrafts[p.id] && restoreDrafts[p.id].snap != null ? restoreDrafts[p.id].snap : (rp ? rp.snapshot : (snaps && snaps[0] ? snaps[0].name : '')))}" placeholder="2026-12-16_200000"></label>
      <label class="field"><span>Target folder</span><input type="text" id="restoreTarget" ${busyOps.has('planRestore') || busyOps.has('runRestore') ? 'disabled' : ''} value="${esc(restoreDrafts[p.id] && restoreDrafts[p.id].target != null ? restoreDrafts[p.id].target : (rp ? rp.target : ''))}" placeholder="/home/you/RestoredFiles"></label>
      <label class="field"><span>Only restore these paths or patterns (optional, one per line)</span>
        <textarea id="restoreSelect" ${busyOps.has('planRestore') || busyOps.has('runRestore') ? 'disabled' : ''} placeholder="Leave empty to restore everything. Examples: Documents/report.pdf, Pictures, *.pdf">${esc(restoreDrafts[p.id] && restoreDrafts[p.id].select != null ? restoreDrafts[p.id].select : '')}</textarea></label>
      <p class="muted small">Selective restore: an exact path, a folder (everything under it), or a glob pattern. The preview lists exactly what will be written; a selection matching nothing is refused.</p>
      <div class="row"><button class="btn ghost" id="pickTarget" ${busyOps.has('planRestore') || busyOps.has('runRestore') ? 'disabled' : ''}>Choose target…</button>
      <button class="btn" id="planRestore" ${activeJob || busyOps.has('planRestore') ? 'disabled' : ''}>Preview restore (dry run)</button></div>
      <p class="muted small">Restore never deletes files in the target. Overwrites are listed in the preview and need your confirmation.</p>
      ${rp ? `<h3>Restore preview: ${esc(rp.snapshot)} → ${esc(rp.target)}</h3>
        <div class="grid">
          <div><div class="stat ok">${rp.createCount}</div><p class="muted">Files to create</p></div>
          <div><div class="stat red">${rp.overwriteCount}</div><p class="muted">Files to overwrite</p></div>
          <div><div class="stat">${rp.identicalCount}</div><p class="muted">Already identical</p></div>
        </div>
        <p>To write: <strong>${esc(fmtBytes(rp.bytesToWrite))}</strong>.${rp.selection && rp.selection.length ? ` Selective restore: ${rp.selectedCount} of ${rp.totalFiles} files selected.` : ''}${rp.encrypted ? ' Encrypted snapshot.' : ''}</p>
        ${rp.blocked.length ? `<div class="notice danger">Blocked (${rp.blockedCount != null ? rp.blockedCount : rp.blocked.length}; symbolic link, non-file, or unreadable file at or above the destination, will not be touched): ${rp.blocked.map(esc).join(', ')}${rp.blockedTruncated ? ` … showing ${rp.blocked.length} of ${rp.blockedCount} (list capped at ${rp.sampleLimit || 200})` : ''}</div>` : ''}
        <h3>Files to create</h3>${fileList(rp.create, 'No new files.', rp.createTruncated, rp.createCount, rp.sampleLimit)}
        <h3>Files to overwrite</h3>${fileList(rp.overwrite, 'Nothing will be overwritten.', rp.overwriteTruncated, rp.overwriteCount, rp.sampleLimit)}
        <div class="row mt16">
          <button class="btn danger" id="runRestore" ${activeJob || busyOps.has('runRestore') ? 'disabled' : ''}>Restore exactly as previewed…</button>
          <button class="btn ghost" id="discardRestore" ${busyOps.has('runRestore') ? 'disabled' : ''}>Discard preview</button>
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
        <button class="btn" data-timer-install="${esc(p.id)}" ${p.schedule.frequency === 'manual' || busyOps.has('timer:' + p.id) ? 'disabled' : ''}>Install schedule timer</button>
        <button class="btn ghost" data-timer-remove="${esc(p.id)}" ${busyOps.has('timer:' + p.id) ? 'disabled' : ''}>Remove timer</button>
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
      restore preview, exclude rules, schedules with a system timer, encrypted snapshots with a passphrase you control,
      retention policies (daily, weekly, monthly) with previewed pruning, selective restore, snapshot search,
      and a full guide. No account, no telemetry, fully offline.</p></div>
    <div class="card"><h2>Planned Pro capabilities</h2>
      <ul>
        <li>Remote and removable-media destinations with rotation</li>
        <li>Priority support</li>
      </ul>
      <div class="notice">This build contains entitlement architecture only. No Pro checkout is
      configured yet and there is nothing to buy inside the app. To support A.R.J, tap the coffee icon — it opens the official donate page.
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
      <p><strong>BackupForge ${esc(state.version)}</strong>. Safe local backup and restore for Ubuntu.</p>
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

/* ---- dirty-form preservation across rerenders ----
   render() replaces #content wholesale, so any rerender that is not a
   deliberate navigation (focus/visibility refresh after a scheduled
   run is adopted from disk, snapshot load, verify/prune completion,
   a failed preview, job completion) used to wipe unsaved input and
   focus: the restore target/snapshot, prune selections, and — when
   typing started while refresh() was awaiting state — the profile
   editor too. Guarding only profileDirty() before the refresh left
   the restore form unprotected and raced with typing during the
   await. Instead, render() itself captures every field the user has
   changed since the last render (dirty vs the rendered baseline, so
   clean fields still show fresh external state), plus focus and text
   selection, and restores them into the new DOM. Capture only applies
   within the same render context (same view + same edited/selected
   profile): switching profile or navigating deliberately starts from
   that context's own state, so a prune selection or profile draft can
   never bleed into another profile. The restore draft is additionally
   kept per profile (restoreDrafts) so it survives navigation. */
let lastRenderKey = null;
let lastRenderProfile = null;
let renderedFieldBaseline = new Map();
function renderKey() {
  return [view, view === 'profiles' ? editingProfile
    : (view === 'snapshots' || view === 'backup') ? selectedProfile : ''].join('|');
}
function fieldKey(el) {
  if (el.id) return `#${el.id}`;
  if (el.classList && el.classList.contains('pruneBox')) return `prune:${el.value}`;
  return null;
}
function fieldValue(el) {
  return el.type === 'checkbox' || el.type === 'radio' ? el.checked : el.value;
}
function contentFields() {
  const c = $('#content');
  return c ? [...c.querySelectorAll('input,textarea,select')] : [];
}
function snapshotFieldBaseline() {
  const m = new Map();
  for (const el of contentFields()) {
    const k = fieldKey(el);
    if (k) m.set(k, fieldValue(el));
  }
  return m;
}
/* Record typed restore input under the profile the current DOM belongs
   to (lastRenderProfile, not selectedProfile: a profile switch updates
   selectedProfile before render() runs). Only fields changed since the
   last render become draft, so a clean snapshot field still picks up
   the newest-snapshot default after snapshots load. */
function syncRestoreDraft() {
  const snap = document.getElementById('restoreSnap');
  const target = document.getElementById('restoreTarget');
  const select = document.getElementById('restoreSelect');
  if ((!snap && !target && !select) || !lastRenderProfile) return;
  const draft = restoreDrafts[lastRenderProfile] ||
    (restoreDrafts[lastRenderProfile] = { snap: null, target: null, select: null });
  for (const [el, prop] of [[snap, 'snap'], [target, 'target'], [select, 'select']]) {
    if (!el) continue;
    const base = renderedFieldBaseline.get(`#${el.id}`);
    if (base === undefined || el.value !== base) draft[prop] = el.value;
  }
}
function elementDescriptor(el) {
  if (el.id) return { id: el.id };
  for (const attr of ['data-verify', 'data-restore', 'data-edit', 'data-backup',
    'data-snaps', 'data-openfolder', 'data-delprofile', 'data-suggest',
    'data-timer-install', 'data-timer-remove', 'data-go']) {
    const v = el.getAttribute && el.getAttribute(attr);
    if (v !== null && v !== undefined) return { attr, value: v };
  }
  if (el.classList && el.classList.contains('pruneBox')) return { prune: el.value };
  return null;
}
let pendingFocusRestore = null;
function captureFormState(sameContext) {
  const fields = new Map();
  /* Scroll positions are part of the user's place: replacing #content
     otherwise jumps a long form/list back to the top on an external
     refresh, leaving the restored focus off-screen. Deliberate
     navigation (go) scrolls to the top after render and wins. */
  const scrollY = sameContext ? $('#content').scrollTop : null;
  const fieldScrolls = new Map();
  const listScrolls = sameContext
    ? [...$('#content').querySelectorAll('.filelist')].map(el => el.scrollTop) : [];
  for (const el of sameContext ? contentFields() : []) {
    const sk = fieldKey(el);
    if (sk && el.scrollTop) fieldScrolls.set(sk, el.scrollTop);
    /* State-backed and saved immediately on change; never preserved
       over fresh state. */
    if (el.id === 'settingsMotion') continue;
    if (el.type === 'password') continue; // passphrases are never preserved across rerenders
    const key = fieldKey(el);
    if (!key) continue;
    const value = fieldValue(el);
    const base = renderedFieldBaseline.get(key);
    if (base !== undefined && base === value) continue; // clean: fresh state wins
    fields.set(key, { value, scrollTop: el.scrollTop || 0 });
  }
  let focus = null;
  const a = document.activeElement;
  const content = $('#content');
  if (a && content && content.contains(a)) {
    focus = elementDescriptor(a);
    if (focus) {
      try { focus.selStart = a.selectionStart; focus.selEnd = a.selectionEnd; }
      catch { /* selects/checkboxes/time inputs have no text selection */ }
    }
  } else if (a && a.dataset && a.dataset.view) {
    focus = { attr: 'data-view', value: a.dataset.view, inNav: true };
  }
  /* Async handlers disable their button while working, which drops
     focus to <body> before the completion rerender; fall back to the
     focus remembered when the button was disabled. If the user moved
     focus somewhere real in the meantime, that wins above. */
  if (!focus && pendingFocusRestore) focus = pendingFocusRestore;
  return { fields, focus, scrollY, fieldScrolls, listScrolls };
}
function disableWithFocusMemory(btn) {
  pendingFocusRestore = elementDescriptor(btn);
  btn.disabled = true;
}
function restoreFormState(cap) {
  for (const el of contentFields()) {
    const key = fieldKey(el);
    if (!key || !cap.fields.has(key)) continue;
    const { value, scrollTop } = cap.fields.get(key);
    if (el.type === 'checkbox' || el.type === 'radio') el.checked = !!value;
    else if (el.tagName === 'SELECT') {
      if ([...el.options].some(o => o.value === value)) el.value = value;
    } else el.value = value;
    if (scrollTop) el.scrollTop = scrollTop;
  }
  for (const el of contentFields()) {
    const key = fieldKey(el);
    if (key && cap.fieldScrolls && cap.fieldScrolls.has(key))
      el.scrollTop = cap.fieldScrolls.get(key);
  }
  if (cap.listScrolls) [...$('#content').querySelectorAll('.filelist')]
    .forEach((el, i) => { if (cap.listScrolls[i]) el.scrollTop = cap.listScrolls[i]; });
  if (cap.scrollY != null) $('#content').scrollTop = cap.scrollY;
  const desc = cap.focus;
  if (!desc) return;
  let target = null;
  if (desc.id) target = document.getElementById(desc.id);
  else {
    const scope = desc.inNav ? $('#nav') : $('#content');
    if (scope) target = [...scope.querySelectorAll('*')].find(el =>
      desc.prune !== undefined
        ? el.classList && el.classList.contains('pruneBox') && el.value === desc.prune
        : el.getAttribute && el.getAttribute(desc.attr) === desc.value) || null;
  }
  if (!target) { pendingFocusRestore = null; return; }
  if (target.disabled) { pendingFocusRestore = desc; return; } // still working; retry next render
  pendingFocusRestore = null;
  try { target.focus({ preventScroll: true }); } catch { target.focus(); }
  if (desc.selStart != null && target.setSelectionRange) {
    const len = String(target.value || '').length;
    try {
      target.setSelectionRange(Math.min(desc.selStart, len),
        Math.min(desc.selEnd != null ? desc.selEnd : desc.selStart, len));
    } catch { /* not a text-selectable control */ }
  }
}
function render() {
  syncRestoreDraft();
  const key = renderKey();
  /* Fields only within the same context; focus is restored whenever
     the focused control still exists (e.g. the profile select after
     switching profile), and deliberate navigation overrides it. */
  const cap = captureFormState(key === lastRenderKey);
  const prevInitial = profileFormInitial;
  const meta = VIEWS.find(v => v[0] === view);
  $('#viewTitle').textContent = meta[1];
  $('#viewSub').textContent = meta[2];
  $('#nav').innerHTML = VIEWS.map(([id, label]) =>
    `<button data-view="${id}" class="${id === view ? 'active' : ''}" aria-current="${id === view}"><span class="dot"></span>${esc(label)}</button>`).join('');
  $('#content').innerHTML = RENDER[view]();
  bind();
  const newBaseline = snapshotFieldBaseline();
  if (cap) {
    restoreFormState(cap);
    /* bind() re-baselines profileFormInitial from the freshly rendered
       (saved) values; restoring dirty fields on top of that would make
       profileDirty() read clean and drop the discard/exit warnings.
       Keep the original initial for preserved fields and the fresh
       rendered value for clean fields that legitimately updated. */
    if (prevInitial !== null && document.getElementById('pfName')) {
      try {
        const prev = JSON.parse(prevInitial);
        profileFormInitial = JSON.stringify(PF_IDS.map((id, i) =>
          cap.fields.has(`#${id}`) ? prev[i] : newBaseline.get(`#${id}`)));
      } catch { profileFormInitial = prevInitial; }
    }
  }
  renderedFieldBaseline = newBaseline;
  lastRenderKey = key;
  lastRenderProfile = selectedProfile;
  if (view === 'schedule') refreshTimerStatus();
}
async function go(next) {
  if (busyOps.has('profileSave')) { toast('Saving the profile…'); return false; }
  if (editingProfile !== null && !(await confirmDiscardProfile())) return false;
  view = next;
  closeDrawer();
  render();
  $('#content').focus({ preventScroll: true });
  $('#content').scrollTop = 0;
  return true;
}
function closeDrawer() {
  $('#drawer').classList.remove('open');
  $('#scrim').hidden = true;
  $('#menuBtn').setAttribute('aria-expanded', 'false');
}
async function refresh() {
  state = await call(api.state());
  if (!selectedProfile && state.profiles.length) selectedProfile = state.profiles[0].id;
  document.body.classList.toggle('reduce-motion', !!state.settings.reduceMotion);
  $('#reduceMotion').checked = !!state.settings.reduceMotion;
  /* Always render so adopted scheduled-run state shows immediately;
     render() preserves dirty fields/focus captured at render time
     (checking profileDirty() before the await raced with typing that
     started while state was loading, and never covered the restore
     form at all). */
  render();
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
    if (busyOps.has('profileSave')) return;
    const profile = {
      id: editingProfile && editingProfile !== 'new' ? editingProfile : undefined,
      name: $('#pfName').value,
      sources: $('#pfSources').value.split('\n').map(s => s.trim()).filter(Boolean),
      destination: $('#pfDest').value.trim(),
      excludes: $('#pfExcludes').value.split('\n').map(s => s.trim()).filter(Boolean),
      schedule: { frequency: $('#pfFreq').value, time: $('#pfTime').value || '20:00', weekday: Number($('#pfWeekday').value) },
      keepSnapshots: Number($('#pfKeep').value),
      verifyAfterBackup: $('#pfVerify').checked,
      encryption: { enabled: $('#pfEncrypt').checked },
      retention: {
        keepLast: Number($('#pfRetLast').value),
        keepDaily: Number($('#pfRetDaily').value),
        keepWeekly: Number($('#pfRetWeekly').value),
        keepMonthly: Number($('#pfRetMonthly').value),
        autoApply: $('#pfRetAuto').checked,
      },
    };
    busyOps.add('profileSave');
    disableWithFocusMemory(pfSave);
    render(); // fields render disabled: interim edits cannot be lost
    try {
      const saved = await call(api.saveProfile(profile));
      selectedProfile = saved.id;
      editingProfile = null; profileFormInitial = null;
      backupPreview = restorePreview = snapshotsCache = searchState = retentionState = null;
      toast(saved.timerSync
        ? `Profile saved: ${saved.name}. ${saved.timerSync.ok
          ? (saved.timerSync.action === 'install'
            ? 'Schedule timer updated to the new time.'
            : 'Schedule timer removed (Manual only).')
          : `Warning: ${saved.timerSync.message}`}`
        : `Profile saved: ${saved.name}`);
      await refresh();
    } catch (e) { toast(e.message); }
    finally { busyOps.delete('profileSave'); render(); }
  });

  const backupSel = $('#backupProfile');
  if (backupSel) backupSel.addEventListener('change', () => { selectedProfile = backupSel.value; backupPreview = null; render(); });
  const planBtn = $('#planBackup');
  if (planBtn) planBtn.addEventListener('click', async () => {
    if (busyOps.has('planBackup')) return;
    busyOps.add('planBackup');
    disableWithFocusMemory(planBtn); planBtn.textContent = 'Scanning and hashing…';
    try {
      const passEl = document.getElementById('backupPass');
      const r = await call(api.planBackup(selectedProfile, passEl ? passEl.value : undefined));
      backupPreview = { profileId: selectedProfile, token: r.token, summary: r.summary };
      lastResult = null;
    } catch (e) { toast(e.message); }
    finally { busyOps.delete('planBackup'); render(); }
  });
  const discard = $('#discardPreview');
  if (discard) discard.addEventListener('click', () => { backupPreview = null; render(); });
  const runBtn = $('#runBackup');
  if (runBtn) runBtn.addEventListener('click', async () => {
    if (busyOps.has('runBackup') || !backupPreview) return;
    busyOps.add('runBackup');
    disableWithFocusMemory(runBtn);
    try {
      const r = await call(api.runBackup(selectedProfile, backupPreview.token));
      activeJob = { jobId: r.jobId, kind: 'backup' };
      backupPreview = null; lastResult = null;
    } catch (e) { toast(e.message); backupPreview = null; }
    finally { busyOps.delete('runBackup'); render(); }
  });

  const snapSel = $('#snapProfile');
  if (snapSel) snapSel.addEventListener('change', () => { selectedProfile = snapSel.value; snapshotsCache = null; restorePreview = null; searchState = null; retentionState = null; render(); });
  const loadBtn = $('#loadSnaps');
  if (loadBtn) loadBtn.addEventListener('click', async () => {
    if (busyOps.has('loadSnaps')) return;
    busyOps.add('loadSnaps');
    disableWithFocusMemory(loadBtn); loadBtn.textContent = 'Loading…';
    try { await loadSnapshots(selectedProfile); }
    catch (e) { toast(e.message); }
    finally { busyOps.delete('loadSnaps'); render(); }
  });
  document.querySelectorAll('[data-verify]').forEach(b =>
    b.addEventListener('click', async () => {
      const busyKey = 'verify:' + b.dataset.verify;
      if (busyOps.has(busyKey)) return;
      busyOps.add(busyKey);
      disableWithFocusMemory(b); b.textContent = 'Verifying…';
      try {
        const passEl = document.getElementById('snapPass');
        const r = await call(api.verify(selectedProfile, b.dataset.verify, passEl ? passEl.value : undefined));
        lastResult = r.ok
          ? { ok: true, text: `Snapshot ${b.dataset.verify} verified: all ${r.checked} file hashes match the manifest.` }
          : { ok: false, text: `Snapshot ${b.dataset.verify} has problems: ${r.mismatches.length} mismatched, ${r.missing.length} missing. ${(r.mismatches.concat(r.missing)).slice(0, 8).join(', ')}${r.mismatches.length + r.missing.length > 8 ? ` … and ${r.mismatches.length + r.missing.length - 8} more (list truncated)` : ''}` };
        await refresh();
      } catch (e) { toast(e.message); }
      finally { busyOps.delete(busyKey); render(); }
    }));
  document.querySelectorAll('[data-restore]').forEach(b =>
    b.addEventListener('click', () => {
      $('#restoreSnap').value = b.dataset.restore;
      if (restorePreview && restorePreview.summary.snapshot !== b.dataset.restore) {
        restorePreview = null; render();
      }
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
    if (!ok || busyOps.has('prune')) return;
    busyOps.add('prune');
    disableWithFocusMemory(pruneBtn);
    try {
      const r = await call(api.prune(selectedProfile, chosen, true));
      toast(`Deleted: ${r.removed.join(', ') || 'none'}${r.refused.length ? `. Refused: ${r.refused.join(', ')}` : ''}`);
      await loadSnapshots(selectedProfile);
      await refresh();
    } catch (e) { toast(e.message); }
    finally { busyOps.delete('prune'); render(); }
  });
  const searchBtn = $('#searchBtn');
  if (searchBtn) searchBtn.addEventListener('click', async () => {
    if (busyOps.has('search')) return;
    const query = $('#searchQuery').value.trim();
    const passEl = document.getElementById('snapPass');
    busyOps.add('search');
    disableWithFocusMemory(searchBtn); searchBtn.textContent = 'Searching…';
    try {
      const result = await call(api.searchSnapshots(selectedProfile, query, passEl ? passEl.value : undefined));
      searchState = { profileId: selectedProfile, query, result };
    } catch (e) { toast(e.message); }
    finally { busyOps.delete('search'); render(); }
  });
  const retentionBtn = $('#retentionBtn');
  if (retentionBtn) retentionBtn.addEventListener('click', async () => {
    if (busyOps.has('retention')) return;
    busyOps.add('retention');
    disableWithFocusMemory(retentionBtn);
    try {
      const preview = await call(api.retentionPreview(selectedProfile));
      retentionState = { profileId: selectedProfile, preview };
    } catch (e) { toast(e.message); }
    finally { busyOps.delete('retention'); render(); }
  });
  const retentionApply = $('#retentionApply');
  if (retentionApply) retentionApply.addEventListener('click', async () => {
    const targets = retentionState && retentionState.profileId === selectedProfile
      ? retentionState.preview.prune : [];
    if (!targets.length) return;
    const ok = await confirmModal({
      title: 'Apply retention policy?',
      bodyHtml: `<p>The following ${targets.length} snapshot${targets.length === 1 ? '' : 's'} will be deleted permanently. This cannot be undone.</p>
        <ul>${targets.map(c => `<li><code>${esc(c)}</code></li>`).join('')}</ul>`,
      confirmLabel: `Delete ${targets.length} snapshot${targets.length === 1 ? '' : 's'}`, danger: true,
    });
    if (!ok || busyOps.has('retentionApply')) return;
    busyOps.add('retentionApply');
    disableWithFocusMemory(retentionApply);
    try {
      const r = await call(api.prune(selectedProfile, targets, true));
      toast(`Retention applied. Deleted: ${r.removed.join(', ') || 'none'}${r.refused.length ? `. Refused: ${r.refused.join(', ')}` : ''}`);
      retentionState = null; searchState = null;
      await loadSnapshots(selectedProfile);
      await refresh();
    } catch (e) { toast(e.message); }
    finally { busyOps.delete('retentionApply'); render(); }
  });
  document.querySelectorAll('[data-restore-file]').forEach(b =>
    b.addEventListener('click', () => {
      $('#restoreSnap').value = b.dataset.restoreFile;
      const sel = document.getElementById('restoreSelect');
      if (sel) sel.value = b.dataset.restoreRel;
      restorePreview = null;
      render();
      const card = $('#restoreCard');
      if (card) card.scrollIntoView({ behavior: document.body.classList.contains('reduce-motion') ? 'auto' : 'smooth' });
      const target = $('#restoreTarget');
      if (target) target.focus();
    }));
  const pickTarget = $('#pickTarget');
  if (pickTarget) pickTarget.addEventListener('click', async () => {
    const r = await call(api.pickFolder('Choose the restore target folder')).catch(() => ({ path: null }));
    if (r.path) {
      $('#restoreTarget').value = r.path;
      if (restorePreview && restorePreview.summary.target !== r.path) {
        restorePreview = null; render();
      }
    }
  });
  for (const id of ['restoreSnap', 'restoreTarget', 'restoreSelect']) {
    const el = document.getElementById(id);
    if (el) el.addEventListener('input', () => {
      if (!restorePreview) return;
      const s = restorePreview.summary;
      const selNow = document.getElementById('restoreSelect') ? $('#restoreSelect').value.split('\n').map(x => x.trim()).filter(Boolean) : [];
      if ($('#restoreSnap').value.trim() !== s.snapshot ||
          $('#restoreTarget').value.trim() !== s.target ||
          JSON.stringify(selNow) !== JSON.stringify(s.selection || [])) {
        restorePreview = null;
        render(); // dirty capture keeps the typed value, focus, selection
      }
    });
  }
  const planRestoreBtn = $('#planRestore');
  if (planRestoreBtn) planRestoreBtn.addEventListener('click', async () => {
    if (busyOps.has('planRestore')) return;
    const snapName = $('#restoreSnap').value.trim();
    const targetDir = $('#restoreTarget').value.trim();
    const selectText = document.getElementById('restoreSelect') ? $('#restoreSelect').value : '';
    const passEl = document.getElementById('snapPass');
    const passphrase = passEl ? passEl.value : undefined;
    busyOps.add('planRestore');
    disableWithFocusMemory(planRestoreBtn); planRestoreBtn.textContent = 'Comparing…';
    render(); // restore inputs render disabled while comparing
    try {
      const r = await call(api.planRestore(selectedProfile, snapName, targetDir, passphrase, selectText));
      restorePreview = { profileId: selectedProfile, token: r.token, summary: r.summary };
      lastResult = null;
    } catch (e) { toast(e.message); }
    finally { busyOps.delete('planRestore'); render(); }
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
    if (!ok || busyOps.has('runRestore') || !restorePreview) return;
    busyOps.add('runRestore');
    disableWithFocusMemory(runRestoreBtn);
    try {
      const r = await call(api.runRestore(selectedProfile, restorePreview.token, true));
      activeJob = { jobId: r.jobId, kind: 'restore' };
      restorePreview = null; lastResult = null;
    } catch (e) { toast(e.message); restorePreview = null; }
    finally { busyOps.delete('runRestore'); render(); }
  });

  document.querySelectorAll('[data-timer-install]').forEach(b =>
    b.addEventListener('click', async () => {
      const busyKey = 'timer:' + b.dataset.timerInstall;
      if (busyOps.has(busyKey)) return;
      busyOps.add(busyKey);
      disableWithFocusMemory(b);
      try { const r = await call(api.timer(b.dataset.timerInstall, 'install')); toast(r.message); }
      catch (e) { toast(e.message); }
      finally { busyOps.delete(busyKey); render(); }
    }));
  document.querySelectorAll('[data-timer-remove]').forEach(b =>
    b.addEventListener('click', async () => {
      const busyKey = 'timer:' + b.dataset.timerRemove;
      if (busyOps.has(busyKey)) return;
      busyOps.add(busyKey);
      disableWithFocusMemory(b);
      try { const r = await call(api.timer(b.dataset.timerRemove, 'remove')); toast(r.message); }
      catch (e) { toast(e.message); }
      finally { busyOps.delete(busyKey); render(); }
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
/* A scheduled run may finish while the window sits open: re-read state
   (the main process adopts the headless run's record from disk) when
   the window regains focus. A job in progress defers it (the job-done
   handler refreshes); a dirty form does not need to, because render()
   preserves unsaved fields, focus, and selection. */
let lastFocusRefresh = 0;
function focusRefresh() {
  if (document.visibilityState !== 'visible' || activeJob) return;
  const now = Date.now();
  if (now - lastFocusRefresh < 1000) return;
  lastFocusRefresh = now;
  refresh().catch(() => {});
}
window.addEventListener('focus', focusRefresh);
document.addEventListener('visibilitychange', focusRefresh);
/* Manual refresh discards nothing (render preserves dirty input), so
   it needs no discard confirmation. */
$('#refreshBtn').addEventListener('click', () => {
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
    lastResult = { ok: true, text: `Backup complete: snapshot ${result.snapshot}, ${result.fileCount} files (${result.copied} copied, ${result.linked} linked${result.skippedTotal ? `, ${result.skippedTotal} skipped by exclude rule or as links` : ''}${result.failures.length ? `, ${result.failures.length} failures` : ''})${result.verify ? ', hashes verified' : ''}.` };
    snapshotsCache = null;
  } else if (ok) {
    const restoreOk = result.mismatches.length === 0 && result.failures.length === 0;
    lastResult = { ok: restoreOk, text: `Restore ${restoreOk ? 'complete' : 'finished with problems'}: ${result.written} files written and hash-verified, ${result.identical} already identical${result.failures.length ? `, ${result.failures.length} failures (${result.failures.slice(0, 3).map(f => `${f.rel}: ${f.error}`).join('; ')})` : ''}${result.mismatches.length ? `, ${result.mismatches.length} hash mismatches` : ''}${result.blocked.length ? `, ${result.blocked.length} blocked` : ''}.` };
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
let backLawConfirmPending = null;
function backLawConfirm({ title, body, keepLabel = 'Keep editing', discardLabel = 'Discard' }) {
  /* Double navigation while the prompt is open must not stack a second
     overlay whose answer could contradict the first; both callers get
     the one decision. */
  if (backLawConfirmPending) return backLawConfirmPending;
  backLawConfirmPending = new Promise(resolve => {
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
      backLawConfirmPending = null;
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
  return backLawConfirmPending;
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
