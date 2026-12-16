# Research notes (generic, no competitor names)

Standards and established practice applied to BackupForge:

- **3-2-1 rule**: 3 copies, 2 kinds of storage, 1 off-site. The app warns
  when the destination looks like the same disk as the sources and teaches
  the rule in the guide instead of pretending a same-disk copy is enough.
- **Verified restores**: an untested backup is a hope. Hence per-file
  SHA-256 manifests, post-backup verification by default, on-demand snapshot
  verification, and restore-into-a-scratch-folder guidance.
- **Incremental with hardlinked snapshots** (the classic link-dest model):
  each snapshot looks complete, unchanged files share storage, restore is a
  plain file copy with no chain to replay.
- **Dry-run / preview-first** for both directions, with expiring plan tokens
  so what executes is exactly what was previewed.
- **Exclude rules** with simple globs; caches and temporary files excluded by
  default, everything skipped is reported with a reason.
- **Retention is a user decision**: guidance counts exist, but pruning is
  always explicit and confirmed; automatic deletion is a data-loss vector.
- **Scheduling via the OS**: a systemd user timer with Persistent=true
  catches up after sleep/shutdown instead of an in-app daemon that would
  need to stay resident.
- **Desktop security**: context isolation, sandbox, CSP with no network,
  least-privilege IPC, validated payloads, no shell anywhere.
- **Accessibility**: readable type sizes, 48px targets, keyboard focus,
  reduced-motion support (setting + OS preference), no horizontal overflow
  at small widths.

Deliberately not copied from any existing product: all code, copy, icon, and
layout are original to A.R.J. Known gaps versus mature backup tools are
listed honestly in the README (no encryption, no remote destinations, no
system image, no ACL/xattr preservation in this version).
