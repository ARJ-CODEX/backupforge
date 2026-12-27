'use strict';
/* BackupForge in-app guide by A.R.J. Mirrors GUIDE.md; keep both in sync. */
window.BF_GUIDE = [
  { h: 'What BackupForge does', body: [
    'BackupForge makes safe local backups of your Ubuntu user files. A profile says which folders to protect, where snapshots are stored, which files to exclude, and how often you intend to back up.',
    'Every backup is a dated snapshot folder containing real copies of your files plus a manifest with a SHA-256 hash for each file. You can open a plain snapshot in your file manager and read files directly, even without BackupForge. Encrypted snapshots can only be read through BackupForge with their passphrase.',
    'Unchanged files are hardlinked from the previous snapshot when the filesystem allows it, so keeping many snapshots costs little extra space. Only new and changed files are copied (incremental backup).',
  ]},
  { h: 'The safety rules', body: [
    'Dry-run first: BackupForge always shows a preview of exactly what will be copied before anything is written. Nothing runs from a stale preview; previews expire after 15 minutes.',
    'Nothing is deleted without your explicit confirmation. Deleting snapshots, overwriting files during restore, and deleting a profile all ask first and list what is affected.',
    'A backup is written to a temporary partial folder and only renamed to a real snapshot after copying and hash verification succeed. A cancelled or failed backup never leaves a half snapshot that looks complete.',
    'Symbolic links are never followed, in sources, snapshots, or restore targets. Links are listed as skipped in the preview.',
    'Restore never deletes files in the target folder. Files that exist only in the target are kept.',
  ]},
  { h: 'Creating a profile', body: [
    'Open Profiles, choose New profile, name it, add one or more source folders, and choose a destination folder. The destination must not be inside a source folder, and a source must not be inside the destination; BackupForge refuses layouts where a backup would copy itself.',
    'Prefer an external drive or a second disk as the destination. A backup on the same disk does not protect against disk failure. The 3-2-1 rule is a good target: 3 copies of important data, on 2 kinds of storage, with 1 copy away from the computer.',
    'Exclude rules use simple patterns, one per line. A pattern without a slash matches any file or folder name, for example node_modules or *.tmp. A pattern with a slash matches the path inside the source, for example build/** or docs/*.md. The defaults exclude caches and temporary files.',
  ]},
  { h: 'Running a backup', body: [
    'Open Backup, pick a profile, and choose Preview backup (dry run). Review new, changed, unchanged, skipped, and removed-since-last counts, the size to copy, free space, and any warnings.',
    'Choose Run backup to execute exactly that preview. Progress is shown per file and you can cancel; cancelling removes only the incomplete partial snapshot from that run.',
    'Every preview hashes all source files, so an edit that preserves size and modification time is still detected. Before a snapshot is accepted, every file in it is hash-checked against the manifest; with Verify after backup enabled (the default), that verification result is also recorded on the snapshot. Empty folders are recorded and recreated on restore, and restored files and folders keep their modification time and permission mode, so a private folder stays private and an executable script stays executable. A permission-only change is detected and backed up like a content change.',
    'Files removed from the source are reported in the preview. They remain available in older snapshots until you explicitly delete those snapshots.',
  ]},
  { h: 'Snapshots, verification, and pruning', body: [
    'Open Snapshots to see every snapshot for a profile with its date, file count, and size. Verify re-hashes the whole snapshot and reports mismatches or missing files by name; run it after moving a backup disk or whenever you want proof the backup is intact.',
    'An untested backup is only a hope. Verify regularly, and occasionally restore a snapshot into a scratch folder to prove the full path works.',
    'Pruning deletes only the snapshots you tick, after a confirmation that lists them. An incomplete partial folder left by an interrupted run is listed in the Snapshots view; it is never deleted automatically, and you can remove it manually when no backup is running.',
    'Search snapshots finds file paths across every snapshot of a profile: every word you type must appear in the path. Results show which snapshot holds each match, and Restore this file fills in a selective restore for exactly that file. Encrypted snapshots are searched only with their passphrase; without it they are reported as locked, never as having no matches.',
    'Retention policy: each profile keeps the newest snapshot always, the newest snapshots up to your keep count, and the newest snapshot of each retained day, week, and month. Preview retention policy lists exactly what would be kept (with reasons) and what would be deleted; deletion still needs your confirmation. Only if you explicitly turn on auto-apply in the profile does BackupForge apply the policy after each successful backup, and it never deletes the snapshot just created.',
  ]},
  { h: 'Restoring', body: [
    'Open Snapshots, choose Restore for a snapshot, and pick a target folder. The restore preview classifies every file as create, overwrite, or already identical, and blocks anything that would write through a symbolic link.',
    'Confirm the preview to restore. Only listed files are written; nothing in the target is deleted. Snapshot files are hash-checked before anything is overwritten, a destination that changed since the preview is refused instead of overwritten, and after writing, restored files are re-hashed and compared with the manifest.',
    'Selective restore: leave the selection empty to restore everything, or list one path or pattern per line — an exact path, a folder (everything under it), or a glob pattern such as *.pdf. The preview shows how many of the snapshot files are selected, and a selection matching nothing is refused instead of reporting an empty success.',
    'Restoring into a fresh empty folder first is the safest way to inspect a snapshot before overwriting live files.',
  ]},
  { h: 'Schedules', body: [
    'A profile schedule can be manual, daily, or weekly at a chosen time. BackupForge shows the next due time and flags overdue profiles on the Overview.',
    'Install schedule timer creates a systemd user timer that runs BackupForge headlessly at the scheduled time. Your computer must be on; the timer is persistent, so a missed run catches up after sleep or shutdown. Removing the timer never touches profiles or snapshots. Once a timer is installed, editing the profile schedule updates the timer to the new time, and switching the profile to Manual only removes the timer.',
    'Scheduled runs use the same preview, copy, and verification engine as manual runs, and appear in History. You can keep using the app while a scheduled backup runs: when it finishes it records only its own last-run time and history entry, and never overwrites profile or settings changes you made meanwhile.',
  ]},
  { h: 'Data safety and privacy', body: [
    'BackupForge works fully offline. It has no account, no telemetry, and no network access. Profiles and history are stored in your user configuration folder; plain snapshots are plain files with a JSON manifest.',
    'Encrypted snapshots are free: turn on Encrypt snapshots in a profile and type a passphrase of at least 12 characters for each backup. Files and the manifest itself are encrypted with AES-256-GCM using a key derived from your passphrase (scrypt); file and folder names are hidden. The passphrase is never stored anywhere and cannot be recovered — losing it means losing those snapshots, so keep it somewhere safe. Only the snapshot date, file count, and total size stay visible in the snapshot list. Verify, search, and restore ask for the passphrase again. Encrypted profiles are manual only, because a scheduled run cannot ask for a passphrase, and every encrypted backup writes all files in full (hardlink sharing is not possible between encrypted snapshots). Plain snapshots remain readable by anyone with access to the backup disk, so store the disk accordingly.',
    'Open files can change while being copied; close important documents before backing up. BackupForge backs up user files, not a bootable system image, and does not preserve ownership, ACLs, or extended attributes.',
  ]},
  { h: 'Troubleshooting', body: [
    'Preview says the source is not available: check the folder still exists and the drive is mounted.',
    'Not enough free space: free space at the destination, add exclude rules for large regenerable folders, or prune old snapshots after confirmation.',
    'Verification reports a mismatch: the snapshot copy differs from its manifest. Restore that file from an older snapshot, then run a fresh backup. Treat repeated mismatches as a possible disk problem.',
    'A file is listed as skipped: it matched an exclude rule, is a symbolic link, or is a special file. The preview gives the reason for each skipped item. Items that could not be read are different: the backup refuses to run rather than keep a snapshot that silently misses them, so fix the permissions or add an exclude rule for items you do not want backed up.',
    'The schedule timer did not run: check the Schedule view status, confirm the computer was on, and look at History for the scheduled run result.',
  ]},
  { h: 'Pro and supporting development', body: [
    'The free version is complete for local backup, incremental snapshots, hash verification, restore preview, exclude rules, schedules, encrypted snapshots, retention policies, selective restore, and snapshot search.',
    'Planned Pro capabilities include remote destinations and priority support. This build contains entitlement architecture only: no Pro checkout is configured yet and there is nothing to buy inside the app. To support A.R.J, tap the coffee icon — it opens the official donate page.',
  ]},
  { h: 'Contributors', body: [
    'BackupForge is owned and authored by A.R.J. A person who reports a verified bug may opt in to be credited by chosen display name and GitHub profile as a development contributor; credit is added only with verification and explicit consent, and ownership remains with A.R.J.',
  ]},
  { h: 'Platform notes', body: [
    'BackupForge 1.0.6 is for Ubuntu/Linux x64, distributed as an AppImage and a .deb package. The AppImage needs FUSE or the --appimage-extract-and-run fallback on some systems. The .deb installs a desktop entry and icon through the system package manager. Builds are not code-signed; verify downloads against the published SHA-256 checksums.',
  ]},
  { h: 'Closing the app and unsaved changes', body: [
    'Closing the BackupForge window always asks Stay or Exit first, so the app never closes by accident from its main screen. The question is stronger when there are unsaved changes or work is running, and choosing Stay leaves everything untouched. Leaving the profile editor with unsaved changes asks whether to discard them or keep editing. If a backup or restore is running, exiting cancels it safely and removes any partial snapshot before the app closes. After you confirm Exit, BackupForge stops its own helper processes and waits for cleanup, so no zombie or orphaned processes are left behind. Your saved data and settings are preserved.',
  ]},
];
