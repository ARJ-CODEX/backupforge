# BackupForge 1.0.2

Scrollability-fix release by A.R.J (2026-12-18). Native Linux desktop
application: AppImage and .deb (x64), unsigned; verify downloads
against SHA256SUMS.

- The navigation drawer now scrolls vertically, so every menu item and the drawer footer stay reachable in short windows and at larger font sizes.
- Found by the 2026-12-18 scrollability audit of all released apps and
  re-tested after the fix.

## Honest limitations

- Builds are not code-signed (unsigned); the SHA-256 checksums are the
  integrity check.
- Not yet tested on a real Ubuntu desktop; verification was automated
  tests plus packaged-build checks in the build environment.

---

# BackupForge 1.0.1

Back-law release by A.R.J. Native Linux desktop application: AppImage and
.deb (x64), unsigned; verify downloads against SHA256SUMS.

- Closing the window now asks Stay / Exit first, with stronger wording when
  unsaved changes or a running operation would be lost.
- Internal Back/navigation is immediate unless unsaved data or a running
  operation is at stake, then it asks with clear Keep/Discard options.
- A confirmed exit runs cleanup and waits for helper processes to end, so
  no zombie or orphaned processes remain. Saved data and settings are
  preserved.

- Similar-bugs audit fixes: a crashed run's partial snapshot is never reused or deleted by the next backup, pending profile/history saves flush on quit and cannot be overwritten by an older write, helper processes are killed as a whole process group, symlink-resolved path checks guard backup/restore/prune (with /proc, /sys, and /dev refused), and inline styles blocked by the strict CSP became CSS classes.

---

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
