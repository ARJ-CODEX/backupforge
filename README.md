# BackupForge

Safe local backup and restore for Ubuntu user files, by A.R.J.

BackupForge is a native Linux desktop application (AppImage and .deb). It is
not a web app and needs no account, no network, and no telemetry.

## What it does

- **Profiles** — named sets of source folders, a destination, exclude rules,
  and a manual, daily, or weekly schedule.
- **Dry-run first** — every backup and restore starts with a preview that
  classifies files as new, changed, unchanged, skipped, or removed. Execution
  requires that exact preview; previews expire after 15 minutes.
- **Incremental snapshots** — each backup is a dated snapshot folder with real
  file copies and a JSON manifest holding a SHA-256 hash per file. Unchanged
  files are hardlinked from the previous snapshot when possible, so extra
  snapshots cost little space.
- **Hash verification** — after every backup (by default) and on demand, the
  whole snapshot is re-hashed and compared with its manifest.
- **Restore preview** — create, overwrite, and already-identical files are
  listed before anything is written. Restore never deletes files in the
  target and refuses to write through symbolic links.
- **Exclude rules** — simple glob patterns (`node_modules`, `*.tmp`,
  `build/**`, `docs/*.md`).
- **Schedules** — next-due and overdue state in the app, plus an optional
  systemd user timer that runs BackupForge headlessly.
- **Never deletes without explicit confirmation** — snapshot pruning, profile
  deletion, and restore overwrites all ask first and list what is affected.

## Safety model

Snapshots are written to a temporary partial folder and renamed only after
copying and verification succeed. Symbolic links are never followed.
Manifest paths are treated as untrusted input and validated before use.
See [GUIDE.md](GUIDE.md) for the full user guide, and
[docs/LESSONS.md](docs/LESSONS.md) for recorded design decisions and bugs.

## Honest limitations

- Snapshots are **not encrypted** in this version. Anyone with access to the
  backup disk can read them.
- BackupForge backs up user files, not a bootable system image. Ownership,
  ACLs, and extended attributes are not preserved.
- Files open and changing during a backup may be copied mid-write; close
  important documents first.
- Local destinations only in this version. Encrypted snapshots, remote
  destinations, and retention policies are planned Pro capabilities; this
  build contains entitlement architecture only, with no checkout or payment
  code.

## Development

- `npm test` — unit, hostile-input, integration, and stress tests.
- `npm run simulate` — realistic end-to-end usage simulation with timings.
- `npm run dist:linux` — build the AppImage and .deb (x64).
- The Rust SHA-256 helper lives in `rust/`; see
  [docs/RUST_ASSESSMENT.md](docs/RUST_ASSESSMENT.md) for the measurement that
  justified it and the Node fallback.

## License and credit

Proprietary A.R.J License; see [LICENSE](LICENSE). BackupForge is owned and
authored by A.R.J. A person who reports a verified bug may opt in to be
credited by chosen display name and GitHub profile as a development
contributor; see [CONTRIBUTING.md](CONTRIBUTING.md). Credit is added only
with verification and explicit consent, and ownership remains with A.R.J.

## Version 1.0.1 — closing and unsaved changes

Closing the BackupForge window always asks **Stay** or **Exit** first, so the
app never closes by accident from its main screen. The question is
stronger when there are unsaved changes or work is running, and choosing
Stay leaves everything untouched. Internal Back/navigation is immediate
unless unsaved data or a running operation would be lost. Leaving the profile editor with unsaved changes asks whether to discard them or keep editing. If a backup or restore is running, exiting cancels it safely and removes any partial snapshot before the app closes.
After you confirm Exit, BackupForge stops its own helper processes and waits
for cleanup, so no zombie or orphaned processes are left behind. Saved
data and settings are preserved.

Download BackupForge 1.0.1 (AppImage or .deb, Linux x86_64, unsigned) from
the official releases page:
https://github.com/ARJ-CODEX/backupforge/releases — verify your download
against the published `SHA256SUMS` before installing.
