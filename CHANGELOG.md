# Changelog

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
