'use strict';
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
module.exports = { JobClaim };
