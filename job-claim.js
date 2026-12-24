'use strict';
const fs = require('fs');
const path = require('path');
/* Single-active-job claim for the main process by A.R.J.
   The renderer disabling buttons is not a guard: a second IPC call (or a
   double-click race) must be refused by the main process itself, and the
   refusal must happen before any single-use plan token is consumed so the
   user can retry after the running job finishes. The claim is released
   exactly once, by its owner, on completion, failure, or cancellation. */
class JobClaim {
  constructor() { this.active = null; }
  get busy() { return this.active !== null; }
  get activeKind() { return this.active ? this.active.kind : null; }
  /* Synchronous claim: returns a token, or null if a job already runs.
     No await may happen between checking and claiming. */
  claim(kind) {
    if (this.active) return null;
    const token = { kind: String(kind || 'operation'), startedAt: Date.now(), cancelled: false };
    this.active = token;
    return token;
  }
  busyError(kind) {
    const running = this.activeKind || 'operation';
    const err = new Error(
      `Another operation (${running}) is already running. ` +
      `Wait for it to finish before starting ${kind || 'this operation'}.`);
    err.code = 'JOB_BUSY';
    return err;
  }
  claimOrThrow(kind) {
    const token = this.claim(kind);
    if (!token) throw this.busyError(kind);
    return token;
  }
  /* Only the owning token can release; a stale/foreign release is a no-op
     so it can never free another job's claim. */
  release(token) {
    if (token && this.active === token) { this.active = null; return true; }
    return false;
  }
  cancelActive() {
    if (!this.active) return false;
    this.active.cancelled = true;
    return true;
  }
  /* Run fn under the claim; released on success, throw, or cancellation. */
  async run(kind, fn) {
    const token = this.claimOrThrow(kind);
    try { return await fn(token); }
    finally { this.release(token); }
  }
}
/* Cross-process companion to JobClaim: the GUI and a scheduled headless
   run are separate processes, so the in-process claim cannot stop them
   backing up / restoring / pruning at the same time (and racing the
   profile store). An O_EXCL ('wx') lock file holding the owner PID and
   its process start-time identity is taken only for the duration of a
   mutating job. The lock is never held while idle, so a timer run still
   proceeds while the GUI window is merely open.

   Staleness (a stale lock is reclaimed, never a permanent JOB_BUSY /
   STORE_BUSY deadlock with no user recovery):
   - owner PID is dead;
   - owner PID was recycled: the live process with that PID started at
     a different time than the lock records (pidStart ticks from
     /proc/<pid>/stat), or, for a legacy lock without pidStart, the
     process started after the lock was created;
   - lock content is corrupt/empty/invalid and older than a short grace
     period (a fresh empty file may be a creator between O_EXCL create
     and writing its identity; a crashed creator leaves it forever).
   A lock whose owner identity verifiably matches a live process is
   respected however old it is: a real backup may run for hours, so age
   alone never steals a live holder's lock. */
const CORRUPT_LOCK_GRACE_MS = 2000;
/* Process start time in clock ticks since boot (/proc/<pid>/stat field
   22), or null when unavailable. Together with the PID this identifies
   one process incarnation; a recycled PID has different ticks. */
function procStartTicks(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    // comm (field 2) may contain spaces/parens; fields after the last
    // ')' start at field 3, so starttime (22) is index 19 there.
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    const ticks = Number(fields[19]);
    return Number.isFinite(ticks) && ticks > 0 ? ticks : null;
  } catch { return null; }
}
/* Wall-clock start time (ms epoch) of a process, for legacy locks that
   recorded no pidStart: boot time + start ticks (CLK_TCK is 100 on
   Ubuntu). Null when it cannot be determined. */
function procStartEpochMs(pid) {
  const ticks = procStartTicks(pid);
  if (ticks === null) return null;
  try {
    const m = /^btime (\d+)$/m.exec(fs.readFileSync('/proc/stat', 'utf8'));
    if (!m) return null;
    return Number(m[1]) * 1000 + ticks * 10;
  } catch { return null; }
}
class FileJobLock {
  constructor(lockPath) { this.lockPath = lockPath; this.held = false; this.token = null; }
  /* Is the existing lock stale (safe to reclaim)? Reads the lock file
     and its stat; returns {stale, raw, ino, mtimeMs} so the caller can
     confirm the file did not change before unlinking it. */
  inspectExisting() {
    let raw, st;
    try {
      st = fs.statSync(this.lockPath);
      raw = fs.readFileSync(this.lockPath, 'utf8');
    } catch { return { stale: true, raw: null, ino: null, mtimeMs: null }; } // vanished: retry create
    const base = { raw, ino: st.ino, mtimeMs: st.mtimeMs };
    let owner = null;
    try { owner = JSON.parse(raw); } catch {}
    const pid = owner && owner.pid;
    if (!Number.isInteger(pid) || pid <= 0) {
      // Corrupt/empty/invalid: reclaim only once it is old enough that
      // no live creator can still be about to write its identity.
      return { ...base, stale: Date.now() - st.mtimeMs > CORRUPT_LOCK_GRACE_MS };
    }
    const ownerStart = Number.isFinite(owner.pidStart) ? owner.pidStart : null;
    const liveStart = procStartTicks(pid);
    if (ownerStart !== null && liveStart !== null)
      return { ...base, stale: ownerStart !== liveStart }; // recycled PID (incl. our own)
    if (ownerStart === null) {
      // Legacy lock: a process that started after the lock was created
      // cannot be its owner; the PID was recycled (this also covers a
      // legacy lock whose PID was recycled to this very process).
      const lockAt = Date.parse(owner.at || '') || st.mtimeMs;
      const started = procStartEpochMs(pid);
      if (started !== null && started > lockAt + 5000)
        return { ...base, stale: true };
    }
    if (pid === process.pid) return { ...base, stale: false }; // held by this process
    if (!pidAlive(pid)) return { ...base, stale: true };
    return { ...base, stale: false };
  }
  /* Returns true when acquired, false when a live process holds it. */
  acquire(kind) {
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        fs.mkdirSync(path.dirname(this.lockPath), { recursive: true });
        const fd = fs.openSync(this.lockPath, 'wx'); // atomic O_EXCL create
        this.token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
        try {
          fs.writeSync(fd, JSON.stringify({
            pid: process.pid, pidStart: procStartTicks(process.pid),
            token: this.token,
            kind: String(kind || 'operation'), at: new Date().toISOString(),
          }));
        } finally { fs.closeSync(fd); }
        this.held = true;
        return true;
      } catch (e) {
        if (e.code !== 'EEXIST') throw e;
        const seen = this.inspectExisting();
        if (!seen.stale) return false;
        if (seen.raw !== null) {
          // Reclaim only the exact file inspected: if it changed since
          // (a successor already replaced it), loop and re-evaluate
          // instead of unlinking a live holder's lock.
          let now = null;
          try {
            const st = fs.statSync(this.lockPath);
            now = { raw: fs.readFileSync(this.lockPath, 'utf8'), ino: st.ino, mtimeMs: st.mtimeMs };
          } catch {}
          if (!now) continue;
          if (now.raw !== seen.raw || now.ino !== seen.ino || now.mtimeMs !== seen.mtimeMs)
            continue;
          try { fs.unlinkSync(this.lockPath); } catch {}
        }
        // If another process wins the recreate race, EEXIST loops back
        // and its live identity makes us report busy.
        continue;
      }
    }
    return false;
  }
  acquireOrThrow(kind) {
    if (!this.acquire(kind)) {
      const err = new Error(
        'Another BackupForge process (for example a scheduled backup) is already ' +
        `running a job. Wait for it to finish, then try again. (Lock: ${this.lockPath})`);
      err.code = 'JOB_BUSY';
      throw err;
    }
    return () => this.release();
  }
  release() {
    if (!this.held) return false;
    this.held = false;
    try {
      const owner = JSON.parse(fs.readFileSync(this.lockPath, 'utf8'));
      // Never steal a successor's lock: token must be ours (legacy
      // locks without a token fall back to the PID check).
      if (owner.token ? owner.token !== this.token : owner.pid !== process.pid)
        return false;
      fs.unlinkSync(this.lockPath);
      return true;
    } catch { return false; }
  }
}
/* Short-lived store lock: the GUI and a scheduled headless run both
   rewrite the shared JSON store. Each holds this lock only for the
   read-merge-write of one save (milliseconds), never for a whole
   backup, so neither process can clobber the other's fresh record and
   profile editing stays usable while a scheduled backup runs. Waits
   briefly for a holder to finish; a stale lock (dead owner) is
   reclaimed by FileJobLock itself. Returns a release function. */
async function acquireFileLockWait(lockPath, kind, timeoutMs = 5000) {
  const lock = new FileJobLock(lockPath);
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (lock.acquire(kind)) return () => lock.release();
    if (Date.now() >= deadline) {
      const err = new Error(
        'Another BackupForge process is saving its records right now. ' +
        `Wait a moment, then try again. (Lock: ${lockPath})`);
      err.code = 'STORE_BUSY';
      throw err;
    }
    await new Promise(r => setTimeout(r, 25));
  }
}
function pidAlive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (e) { return e.code === 'EPERM'; }
}
module.exports = { JobClaim, FileJobLock, pidAlive, acquireFileLockWait, procStartTicks, CORRUPT_LOCK_GRACE_MS };
