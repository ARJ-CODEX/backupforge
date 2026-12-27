# BackupForge 1.0.6

Encrypted snapshots, retention, selective restore, and search update
(2026-12-27). Native Linux desktop application: AppImage and .deb (x64),
unsigned; verify downloads against SHA256SUMS.

- Encrypted snapshots are free and opt-in per profile: AES-256-GCM for
  files and the manifest under a passphrase you type (never stored).
  File and folder names are hidden; losing the passphrase means losing
  those snapshots.
- Retention policies are free: keep newest plus daily, weekly, and
  monthly snapshots, preview exactly what would be deleted, and
  optionally auto-apply after a successful backup.
- Selective restore and snapshot search are free: restore one file, a
  folder, or glob patterns, and find a path across every snapshot.
- Existing profiles, settings, and plain snapshots are preserved. The
  three circular A.R.J link icons remain in the menu footer above © A.R.J.
- You can support A.R.J voluntarily through the coffee icon in the app,
  which opens the official donate page: https://arj-donate.pages.dev.
  No feature is locked behind a donation.

## Downloads

- `BackupForge-1.0.6-linux-x86_64.AppImage` — portable AppImage (x86_64)
- `BackupForge-1.0.6-linux-amd64.deb` — Debian/Ubuntu package (amd64)
- `RELEASE_NOTES.md`
- `SHA256SUMS` — verify downloads with `sha256sum -c SHA256SUMS`

## License

Proprietary A.R.J License.
