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
