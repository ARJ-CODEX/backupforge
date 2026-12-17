# Lessons learned

Recorded during the BackupForge 1.0.0 build, including mistakes found by
heavy simulation and their solutions. Reuse in later apps.

## Bugs found by simulation (not by unit tests)

1. **Disk-full produced a "successful" incomplete snapshot.**
   Per-file copy failures were recorded in the manifest and the snapshot was
   still renamed as complete, silently missing most files when the
   destination filled up. Unit tests never filled a disk.
   *Fix:* a snapshot must be complete or absent. Any copy failure fails the
   whole backup, removes only the partial folder, and leaves the previous
   snapshot untouched. Verified with a real 6 MB tmpfs destination.
   *Rule:* failure paths that degrade silently are worse than loud failure.
   Simulate resource exhaustion, not just logic errors.

2. **Restore created folders outside the target through a symlink.**
   The symlink check ran after `mkdir -p`, so empty directories were created
   outside the restore target before file writes were refused.
   *Fix:* walk existing ancestors and refuse symlinked or file-blocked
   components before creating anything; keep the realpath check as a second
   layer.
   *Rule:* validate the whole path before the first write, not after.

3. **Sequential stat/copy dominated large backups.**
   Previewing 2,148 files and restoring them was far slower than hashing.
   *Fix:* bounded-concurrency pools (stat 32, link 8, copy 4). Preview
   dropped from ~6.7 s to ~1.8 s and restore from ~49 s to ~17–20 s on this
   shared VM (absolute numbers are environment-bound; ratios held).

## Measurement lessons

4. **Hand-written Rust SHA-256 was slower than Node/OpenSSL.**
   Without hardware SHA acceleration, "rewrite in Rust" lost. Rust plus the
   `sha2` crate and a thread pool won by roughly 3–7x in matched runs.
   *Rule:* measure the actual implementation, keep the fallback, and never
   claim a Rust speedup from the language alone. See RUST_ASSESSMENT.md.

5. **Headless frame timing lies without a baseline.**
   Idle `requestAnimationFrame` p95 was ~83 ms under Xvfb software rendering
   on a shared VM (hidden windows throttle to ~1 s). View-switch p95 must be
   judged against the idle baseline of the same environment, not a 50 ms
   absolute budget. Real-hardware smoothness still needs a manual check.

6. **`/tmp` was a 512 MB tmpfs.**
   The realistic simulation (fixture + snapshots + restore) exhausted it and
   failed with ENOSPC in fixture creation, which looked like an app bug.
   *Fix:* simulation data lives on the workspace disk; the disk-full journey
   uses its own small tmpfs mount deliberately.
   *Rule:* know which filesystem your fixtures are on.

7. **Read-only tests do not work as root.**
   `chmod 500` does not block root, so the "unwritable destination" journey
   passed writes it expected to fail. Simulated unwritable with a regular
   file as a path component (ENOTDIR) and real disk-full with tmpfs instead.

## Design decisions worth reusing

- **Expiring plan tokens**: the renderer can only execute the exact preview
  the user confirmed; stale previews are refused server-side.
- **Complete-or-absent snapshots**: partial folder + verify + atomic rename.
- **Manifests are untrusted input**: path traversal, duplicates, bad hashes,
  and absolute paths are rejected before restore or verify.
- **Hardlinked snapshots**: complete-looking snapshots at incremental cost;
  pruning one snapshot never breaks files linked from others.
- **Deletion is always explicit**: no automatic pruning, ever; confirmations
  list exactly what will be deleted or overwritten.
- **Guide generated from one source**: GUIDE.md is generated from guide.js so
  the in-app guide and repository guide cannot drift.

## Back law (2026-12-17)

- **Lesson:** BackupForge closed its window with no Stay/Exit question, so a stray
  close could discard unsaved work or stop a running operation silently, and
  child-process cleanup on quit was fire-and-forget.
- **Fix:** the main process intercepts window `close` (`back-law.js`),
  asks Stay / Exit (stronger wording when the renderer reports unsaved
  changes or running work, or the main process knows work is running), and
  after a confirmed Exit runs cleanup and awaits it (SIGTERM, bounded wait,
  then SIGKILL for survivors) so no zombie/orphaned processes remain.
  Internal Back/navigation is immediate unless unsaved data or a running
  operation would be lost. Smoke/simulation runs bypass the prompt.
- **Reuse:** keep the renderer dirty/running report honest whenever a new
  editor or long operation is added, and cover the guard with
  `tests/back-law.test.mjs`.

## Similar-bugs audit (2026-12-17)

- **A crashed run's `.partial` snapshot is a pending recovery record.**
  The next backup in the same second reused it (stale files included) and
  a failure deleted it. Fix: claim a fresh `.partial` folder exclusively
  (`mkdir` without `recursive`, next free name on `EEXIST`); never reuse,
  overwrite, or delete another run's partial. Concurrent backups now get
  distinct snapshots.
- **Debounced store saves silently no-oped on quit.** `before-quit` only
  cleared the 150 ms timer, and overlapping writes shared one temp name.
  Fix: generation-guarded writes with unique exclusive temp files (an older
  pending write can never land after a newer one) plus a synchronous flush
  on quit.
- **Spawn wrappers settled only on `close` and killed only the direct
  child**, so a grandchild holding the pipes could hang the hasher/system
  calls and survive as an orphan. Fix: shared `run-child.js` process-group
  runner with exit-grace settle and group kill on timeout/quit.
- **Path guards must resolve symlinks.** Destination/source overlap,
  restore target/snapshot overlap, snapshot-file containment during
  verify/restore, and prune parentage are now re-checked with `realpath`;
  `/proc`, `/sys`, and `/dev` are refused as sources, destinations, and
  restore targets however spelled. Verification still checks every file.
- **CSP `style-src 'self'` blocks inline style attributes** (margins and
  the prune checkbox size were dropped). They became CSS classes; the
  progress bar already used CSSOM `style.width`, which CSP allows.

## Visual overflow audit (2026-12-17)

- **History tables overflowed with unbroken labels (2026-12-17 overflow audit).**
  `overflow-wrap:break-word` on `td` does not shrink a table's min-content
  size, so one unbroken profile name/path in history pushed the whole table
  past the viewport (overview/settings, up to 763px at 1180px wide).
  Solution: `overflow-wrap:anywhere` on `th,td` (anywhere affects
  min-content sizing), `min-width:0` on grid children, tabular numbers.
  Regression: overflow section in `tools/ui-smoke.js` with hostile stub data
  (60/60 overflow checks pass after the fix).

## Defect fixes (2026-12-17): caps, job claims, setsid escapees

- **Renderer disabling buttons is not a busy guard.** Backup/restore now
  claim a single-active-job slot in the main process (`job-claim.js`)
  synchronously before the single-use preview token is consumed, so a
  busy refusal leaves the preview usable; prune, profile save/delete,
  verify, previews, and timer install/remove are refused while a job
  runs. The claim is released by its owner on completion, failure, or
  cancellation. Note: the claim is per-process; a headless scheduled run
  is a separate process and is not excluded by it.
- **Silent caps lied by omission.** Preview samples (200), blocked
  restore entries, history (50), manifest skipped list (5000), manifest
  file list (2,000,000, now refused as untrustworthy when truncated),
  profile source/exclude/name limits (now validation errors), exclude
  compilation, and hasher output truncation all carry explicit flags or
  errors, with UI notices wherever a list is capped.
- **setsid grandchildren escape the process group.** `run-child.js` now
  tracks descendant PIDs with start times and finds pipe/socket holders
  by the exact stdio inode captured from `/proc/<child>/fd/1,2` at spawn
  (Node stdio channels are socketpairs). Timeout/cancel/quit kill the
  group, tracked descendants, and holders, then hard-settle. Real-spawn
  tests cover setsid pipe-holders after parent exit, setsid without
  pipes on cancel, and timeout. Not verified on real Ubuntu hardware.
