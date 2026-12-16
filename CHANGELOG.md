# Changelog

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
