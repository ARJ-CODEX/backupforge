# BackupForge 1.0.0

Safe local backup and restore for Ubuntu user files, by A.R.J.
Native Linux desktop application: AppImage and .deb (x64). No web version,
no account, no network, no telemetry.

## Highlights

- Profiles with source folders, destination, exclude rules, and manual,
  daily, or weekly schedules (optional systemd user timer).
- Dry-run preview before every backup and restore; execution requires the
  exact preview you confirmed.
- Incremental snapshots with hardlinks and per-file SHA-256 manifests;
  verification after backup by default and on demand.
- Restore preview with create/overwrite/identical classification; restore
  never deletes files in the target and refuses symbolic-link escapes.
- Nothing is deleted without explicit confirmation listing what is affected.
- Rust parallel SHA-256 helper with automatic Node fallback.
- Complete in-app guide; identical GUIDE.md in the repository.

## Honest limitations

- Snapshots are not encrypted in this version; store the backup disk
  accordingly.
- User files only: no bootable system image, no ownership/ACL/xattr
  preservation, local destinations only.
- Encrypted snapshots, remote destinations, and retention policies are
  planned Pro capabilities. This build has entitlement architecture only,
  with no checkout or payment code.
- Builds are not code-signed. Verify your download against SHA256SUMS.txt.

## Install

- AppImage: make it executable and run it. On systems without FUSE, use
  `--appimage-extract-and-run`.
- Debian/Ubuntu package: `sudo apt install ./BackupForge-1.0.0-linux-amd64.deb`

## Verification performed

- 17 automated tests: unit, hostile input, integration, 3,000-file stress.
- 28-check realistic usage simulation: 2,148 files / 87 MB including a
  48 MB binary, unicode names, modify/delete incremental, tamper detection,
  restore after simulated disaster, cancel mid-backup, real disk-full on a
  6 MB filesystem, hostile manifests, symlink escapes, zombie check.
- UI smoke: all 8 views at 360–1180 px widths with zero horizontal
  overflow, hostile text escaping, hamburger drawer, reduced motion.
- Icon framing contact sheet: circle, squircle, and rounded masks plus
  32–192 px sizes; artwork complete and uncropped in every mask.
