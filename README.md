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
- **Encrypted snapshots (free)** — optional per profile: files and the
  manifest are encrypted with AES-256-GCM under a passphrase you type
  (scrypt key derivation, never stored, at least 12 characters). File and
  folder names are hidden; only the snapshot date, file count, and total
  size stay visible. Encrypted profiles are manual only.
- **Retention policies (free)** — keep the newest snapshots plus daily,
  weekly, and monthly snapshots, with a preview listing exactly what is
  kept (and why) and what would be deleted. Optional explicit auto-apply
  after a successful backup; the newest snapshot is never deleted.
- **Selective restore (free)** — restore one file, a folder, or glob
  patterns instead of the whole snapshot, still preview-first.
- **Snapshot search (free)** — find a file path across every snapshot;
  encrypted snapshots are reported as locked without their passphrase,
  never as having no matches.

## Safety model

Snapshots are written to a temporary partial folder and renamed only after
copying and verification succeed. Symbolic links are never followed.
Manifest paths are treated as untrusted input and validated before use.
See [GUIDE.md](GUIDE.md) for the full user guide, and
[docs/LESSONS.md](docs/LESSONS.md) for recorded design decisions and bugs.

## Development

- `npm test` — unit, hostile-input, integration, and stress tests.
- `npm run simulate` — realistic end-to-end usage simulation with timings.
- `npm run dist:linux` — build the AppImage and .deb (x64).
- The Rust SHA-256 helper lives in `rust/`; see
  [docs/RUST_ASSESSMENT.md](docs/RUST_ASSESSMENT.md) for the measurement that
  justified it and the Node fallback.

## Support and Pro

BackupForge is free to use for local backup, including encrypted
snapshots, retention policies, selective restore, and snapshot search.
Planned Pro capabilities are entitlement architecture only; no Pro
checkout is configured yet and there is nothing to buy inside the app. To support A.R.J, use the coffee icon in
the app, which opens the official donate page: https://arj-donate.pages.dev.

## License and credit

Proprietary A.R.J License; see [LICENSE](LICENSE). BackupForge is owned and
authored by A.R.J. A person who reports a verified bug may opt in to be
credited by chosen display name and GitHub profile as a development
contributor; see [CONTRIBUTING.md](CONTRIBUTING.md). Credit is added only
with verification and explicit consent, and ownership remains with A.R.J.

## Version 1.0.6 — encrypted snapshots, retention, selective restore, search

Encrypted snapshots, retention policies, selective restore, and snapshot
search are now free and fully working. Existing profiles, settings, and
plain snapshots are preserved; encryption is opt-in per profile.

Download BackupForge 1.0.6 (AppImage or .deb, Linux x86_64, unsigned) from the official releases page:
https://github.com/ARJ-CODEX/backupforge/releases — verify your download against the published `SHA256SUMS` before installing.

## Version 1.0.5 — interface label cleanup

The redundant author label has been removed from the interface. The three
circular A.R.J link icons (GitHub, A.R.J apps home, and the coffee donate
icon) remain in the menu footer above © A.R.J. Existing settings and user
data are preserved.

Download BackupForge 1.0.5 (AppImage or .deb, Linux x86_64, unsigned) from the official releases page:
https://github.com/ARJ-CODEX/backupforge/releases — verify your download against the published `SHA256SUMS` before installing.

## Version 1.0.4 — A.R.J links

The app menu carries the A.R.J link icons — GitHub, the A.R.J apps home and the coffee donate icon — with © A.R.J below them.

Download BackupForge 1.0.4 (AppImage or .deb, Linux x86_64, unsigned) from the official releases page:
https://github.com/ARJ-CODEX/backupforge/releases — verify your download against the published `SHA256SUMS` before installing.

## Version 1.0.3 — backup and restore hardening

Previews now hash every source file and refuse sources that change after
the preview, so a snapshot can never silently contain stale content.
Restore hash-checks snapshot files before overwriting, refuses targets
that changed since the preview or write through symbolic links, and
re-hashes restored files after writing. Empty folders, modification
times, and permission modes are preserved. Scheduled runs no longer
overwrite profile or settings changes made in the app while they run,
schedule edits update an installed timer, and size caps are reported
honestly instead of silently dropping data. Unsaved editor input, focus,
and selection now survive refreshes and progress updates.

## Version 1.0.2 — scrollability fix

The navigation drawer now scrolls vertically, so every menu item and the drawer footer stay reachable in short windows and at larger font sizes.

## Version 1.0.1 — closing and unsaved changes

Closing the BackupForge window always asks **Stay** or **Exit** first, so the
app never closes by accident from its main screen. The question is
stronger when there are unsaved changes or work is running, and choosing
Stay leaves everything untouched. Internal Back/navigation is immediate
unless unsaved data or a running operation would be lost. Leaving the profile editor with unsaved changes asks whether to discard them or keep editing. If a backup or restore is running, exiting cancels it safely and removes any partial snapshot before the app closes.
After you confirm Exit, BackupForge stops its own helper processes and waits
for cleanup, so no zombie or orphaned processes are left behind. Saved
data and settings are preserved.

Download BackupForge 1.0.3 (AppImage or .deb, Linux x86_64, unsigned) from
the official releases page:
https://github.com/ARJ-CODEX/backupforge/releases — verify your download
against the published `SHA256SUMS` before installing.
