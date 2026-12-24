'use strict';
/* Disk-store change tracking for the GUI process by A.R.J.
   The GUI keeps the profile store in memory; a scheduled headless run
   is a separate process that rewrites the same JSON file when it
   finishes (lastRunAt/lastSnapshot/history). Without re-reading, the
   GUI would show stale run state and overdue flags until restart.

   This watcher remembers the stamp (mtime/size/inode) of the store
   file as this process last loaded or wrote it. Before serving state,
   reloadIfChanged() stats the file: unchanged stamp means no disk
   read at all; a changed stamp means the other process wrote, and its
   newer run state is adopted via core.adoptNewerRunState — which by
   design cannot clobber GUI-owned profiles/settings or resurrect a
   deleted profile. While this process has unsaved (dirty) state the
   reload is skipped and the stamp is left alone, so the adoption
   still happens on the next clean read (and the save path itself
   adopts before writing, under the store lock). */
const fs = require('fs');
const fsp = require('fs/promises');
const core = require('./core');

function stampOf(st) {
  return st ? { mtimeMs: st.mtimeMs, size: st.size, ino: st.ino } : null;
}
function sameStamp(a, b) {
  return !!a && !!b && a.mtimeMs === b.mtimeMs && a.size === b.size && a.ino === b.ino;
}

class DiskStoreWatcher {
  /* parse: raw JSON object -> sanitized store or null (main's parseStore). */
  constructor(filePath, parse) {
    this.filePath = filePath;
    this.parse = parse;
    this.stamp = null; // stamp of the file content `store` reflects
  }
  /* Record that the file currently on disk is what this process just
     loaded or wrote. Pass the stamp captured from the exact file
     written (temp file before rename) when available, so a write by
     the other process racing ours still differs and is adopted. */
  async noteCurrent(stamp) {
    if (stamp) { this.stamp = stamp; return; }
    this.stamp = stampOf(await fsp.stat(this.filePath).catch(() => null));
  }
  noteCurrentSync(stamp) {
    if (stamp) { this.stamp = stamp; return; }
    try { this.stamp = stampOf(fs.statSync(this.filePath)); }
    catch { this.stamp = null; }
  }
  /* Stamp of a file about to be renamed over the store (rename keeps
     inode/mtime/size, so this is the stamp of our written record). */
  static async stampOfFile(file) {
    return stampOf(await fsp.stat(file).catch(() => null));
  }
  static stampOfFileSync(file) {
    try { return stampOf(fs.statSync(file)); } catch { return null; }
  }
  /* Returns {store, changed}. memoryStore is returned untouched when
     dirty, when the file stamp is unchanged, or when the disk record
     is missing/unreadable/corrupt (never replace good memory with a
     bad read; the stamp is kept so a later fixed file is adopted). */
  async reloadIfChanged(memoryStore, { dirty = false } = {}) {
    if (dirty) return { store: memoryStore, changed: false };
    // Stat BEFORE reading: if the file changes again between stat and
    // read, the recorded stamp is the older one and the next call
    // re-reads; adoption is idempotent. The reverse order could record
    // the new stamp against old content and miss the update forever.
    const st = await fsp.stat(this.filePath).catch(() => null);
    if (!st) return { store: memoryStore, changed: false };
    const stamp = stampOf(st);
    if (sameStamp(stamp, this.stamp)) return { store: memoryStore, changed: false };
    let disk = null;
    try { disk = this.parse(JSON.parse(await fsp.readFile(this.filePath, 'utf8'))); }
    catch { disk = null; }
    if (!disk) return { store: memoryStore, changed: false };
    this.stamp = stamp;
    return { store: core.adoptNewerRunState(memoryStore, disk), changed: true };
  }
}
module.exports = { DiskStoreWatcher, stampOf, sameStamp };
