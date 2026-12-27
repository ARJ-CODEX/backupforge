# Changelog

## 1.0.6 — 2026-12-27

- Encrypted snapshots (free, opt-in per profile): AES-256-GCM for files
  and the manifest, scrypt passphrase derivation, passphrase never stored,
  file/folder names hidden, wrong passphrase or tampering refused.
- Retention policies (free): newest + daily/weekly/monthly keeping with
  a previewed keep/delete list and optional explicit auto-apply.
- Selective restore (free): exact path, folder, or glob selection with
  the usual preview and confirmation.
- Snapshot search (free): path search across all snapshots, with locked
  encrypted and corrupt snapshots reported honestly.
- Existing profiles, settings, and plain snapshots are preserved.

## 1.0.5 — 2026-12-27

- Removed the redundant author label from the interface; the A.R.J link
  icons and © A.R.J remain in the menu footer.
- Existing settings and user data are preserved.

## 1.0.4 — 2026-12-26

- A.R.J link icons in the app menu: GitHub, the A.R.J apps home and the coffee donate icon, with © A.R.J below them.
- No Pro checkout is configured in this release and no payment is taken in the app. To support A.R.J, use the coffee icon in the app, which opens the official donate page: https://arj-donate.pages.dev. The free version is complete.

## 1.0.3 — 2026-12-24

- Preview integrity: every preview hashes all source files, so an edit that
  preserves size and modification time is detected. A source that changes,
  is deleted, or is swapped for a symbolic link after the preview is refused
  instead of producing a stale snapshot, and a tampered file in the previous
  snapshot is never hardlinked into a new one. Unreadable items refuse the
  backup rather than silently producing an incomplete snapshot.
- Restore safety: snapshot files are hash-checked before anything is
  overwritten, a destination that appeared, changed, or was re-permissioned
  since the preview is refused or reported instead of overwritten, symbolic
  links in the target path (including ancestors and the root) block the
  restore, and restored files are re-hashed after writing. Empty folders,
  modification times, and permission modes are preserved, and a
  permission-only change is backed up like a content change.
- Schedules and concurrent use: a scheduled run records only its own
  last-run time and history entry and never overwrites profile or settings
  changes made in the app meanwhile (and the app adopts newer scheduled-run
  state instead of erasing it). Editing a schedule updates an installed
  timer, switching to Manual removes it, and a failed scheduled backup is
  recorded in History and stays overdue. Store locking waits for the current
  holder and reclaims stale, corrupt, or recycled-PID locks without stealing
  a live one; only one backup/restore job can be active at a time.
- Honest limits and cleanup: profile, manifest, skipped-list, and output
  caps are reported as errors or explicit truncation flags, never silent
  drops. Leftover partial folders from interrupted runs are listed, never
  reused or deleted automatically, and concurrent backups never share a
  partial folder. Helper process trees, including detached grandchildren
  holding pipes, are terminated on cancel, timeout, and exit.
- Interface: unsaved editor input, focus, and selection survive refreshes
  and progress updates; progress updates in place instead of re-rendering
  the view. Modal focus trapping and Escape handling were hardened, and
  inline styles blocked by the strict content security policy were replaced
  with CSS classes.
- Verified with 102 automated tests and a 28-check end-to-end usage
  simulation (full and incremental backup, verification, restore, cancel,
  disk-full, hostile inputs, and zombie-process checks).
- Unsigned Linux x86_64 AppImage and .deb; verify the SHA-256 checksums.

## 1.0.2 — 2026-12-18

- Scrollability fix (2026-12-18 scroll audit): the navigation drawer now scrolls vertically, so every menu item and the drawer footer stay reachable in short windows and at larger font sizes.
- Unsigned Linux x86_64 AppImage and .deb; verify the SHA-256 checksums.

## 1.0.1

- Back law: closing the BackupForge window now asks Stay / Exit first, with
  stronger wording when unsaved changes or a running operation would be
  lost. Internal Back/navigation stays immediate unless unsaved data or a
  running operation is at stake, then it asks with clear options.
- Confirmed exit runs cleanup and waits for helper processes to end, so
  no zombie or orphaned processes remain. Saved data/config preserved.
- Unsigned Linux x86_64 AppImage and .deb; verify the SHA-256 checksums.


## 1.0.0

- First release for Ubuntu/Linux (AppImage and .deb, x64).
- Profiles with sources, destination, exclude rules, and schedules.
- Dry-run backup preview with expiring plan tokens; incremental snapshots
  with hardlinks and SHA-256 manifests; post-backup verification.
- Snapshot verification, restore preview and confirmed restore, confirmed
  pruning. Nothing is deleted without explicit confirmation.
- Optional systemd user timer for daily/weekly schedules, running the same
  engine headlessly.
- Rust parallel SHA-256 helper (measured; see docs/RUST_ASSESSMENT.md) with
  an automatic Node fallback.
- Full in-app guide and GUIDE.md; Pro entitlement architecture placeholder
  with no checkout or payment code.
