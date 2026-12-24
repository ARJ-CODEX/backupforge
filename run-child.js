'use strict';
/* Child-process runner by A.R.J (similar-bugs audit 2026-12-17, extended
   for setsid escapees).
   A wrapper that only settles on 'close' hangs forever when a grandchild
   inherits the stdout/stderr pipes, and killing only the direct child
   orphans that grandchild. A grandchild that calls setsid() also escapes
   the process group, so group kill alone cannot reach it. This runner:
   - spawns the child as a process-group leader (detached) so the whole
     tree can be signalled with process.kill(-pid, ...);
   - tracks descendant PIDs (with start times, so a reused PID is never
     signalled) while the child runs, and re-scans /proc at kill time;
   - at kill time also finds processes still holding this child's stdout/
     stderr pipes (by pipe inode via /proc/<pid>/fd), which reaches a
     setsid escapee even after its parent died and it was reparented;
   - settles on 'close', shortly after 'exit' if pipes are still held, and
     hard-settles after a kill even if 'close' never fires.
   No shell is ever used. Linux /proc is assumed (the target platform);
   without it the runner degrades to process-group kill. */
const { spawn } = require('child_process');
const fs = require('fs');
const { StringDecoder } = require('string_decoder');

function parseProcStat(text) {
  const close = String(text).lastIndexOf(')');
  if (close < 0) return null;
  const rest = String(text).slice(close + 2).trim().split(/\s+/);
  // rest[0]=state(3) rest[1]=ppid(4) ... rest[19]=starttime(22)
  const ppid = Number(rest[1]);
  if (!Number.isInteger(ppid)) return null;
  return { ppid, starttime: rest[19] || '' };
}
function readProcTable() {
  const table = new Map();
  let names = [];
  try { names = fs.readdirSync('/proc'); } catch { return table; }
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const parsed = parseProcStat(fs.readFileSync(`/proc/${name}/stat`, 'utf8'));
      if (parsed) table.set(Number(name), parsed);
    } catch { /* exited mid-scan */ }
  }
  return table;
}
/* Map pid -> starttime for every descendant of rootPid in the table. */
function collectDescendants(rootPid, table) {
  const out = new Map();
  if (!rootPid) return out;
  const childrenOf = new Map();
  for (const [pid, info] of table) {
    if (!childrenOf.has(info.ppid)) childrenOf.set(info.ppid, []);
    childrenOf.get(info.ppid).push(pid);
  }
  const stack = [...(childrenOf.get(rootPid) || [])];
  while (stack.length) {
    const pid = stack.pop();
    if (out.has(pid) || pid === rootPid) continue;
    const info = table.get(pid);
    out.set(pid, info ? info.starttime : '');
    for (const kid of childrenOf.get(pid) || []) stack.push(kid);
  }
  return out;
}
/* The exact inode of the child's end of its stdout/stderr channel.
   Node stdio channels are socketpairs, so our end's inode differs from
   the child's end; reading /proc/<child>/fd/1,2 at spawn time gives the
   inode an escaped grandchild will still hold after reparenting. */
function captureStdioInodes(child) {
  const inodes = new Set(child && child._arjStdioInodes || []);
  if (!child || child.pid == null) return inodes;
  for (const fd of [1, 2]) {
    try {
      const m = fs.readlinkSync(`/proc/${child.pid}/fd/${fd}`)
        .match(/^(?:pipe|socket):\[(\d+)\]$/);
      if (m) inodes.add(m[1]);
    } catch { /* child already gone; spawn-time capture stands */ }
  }
  return inodes;
}
function pipeInodes(child) {
  const inodes = new Set();
  for (const stream of [child && child.stdout, child && child.stderr]) {
    if (!stream) continue;
    const fd = typeof stream.fd === 'number' ? stream.fd
      : (stream._handle && typeof stream._handle.fd === 'number' ? stream._handle.fd : null);
    if (fd == null) continue;
    try { inodes.add(String(fs.fstatSync(fd).ino)); } catch { /* already closed */ }
  }
  return inodes;
}
/* PIDs (other than us and the direct child) holding this child's pipes.
   This is what reaches a setsid-escaped, reparented grandchild. */
function findPipeHolders(child) {
  // Inodes captured at spawn time: after the direct child exits, our
  // pipe fds may already be closed, but the inode still identifies the
  // escaped grandchild holding the write end in /proc/<pid>/fd.
  const inodes = new Set([...(child && child._arjPipeInodes || []),
    ...(child && child._arjStdioInodes || []), ...pipeInodes(child)]);
  const holders = new Map();
  if (!inodes.size) return holders;
  let names = [];
  try { names = fs.readdirSync('/proc'); } catch { return holders; }
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    if (pid === process.pid || (child && pid === child.pid)) continue;
    let fds = [];
    try { fds = fs.readdirSync(`/proc/${pid}/fd`); } catch { continue; }
    for (const fd of fds) {
      let link = '';
      try { link = fs.readlinkSync(`/proc/${pid}/fd/${fd}`); } catch { continue; }
      const m = link.match(/^(?:pipe|socket):\[(\d+)\]$/);
      if (m && inodes.has(m[1])) {
        let starttime = '';
        try { starttime = (parseProcStat(fs.readFileSync(`/proc/${pid}/stat`, 'utf8')) || {}).starttime || ''; } catch {}
        holders.set(pid, starttime);
        break;
      }
    }
  }
  return holders;
}
/* Cheap descendant scan via the task children files, suitable for
   frequent polling while the child runs (the full-table scan is kept
   for kill time). Returns Map pid -> starttime. */
function collectDescendantsFast(rootPid) {
  const out = new Map();
  if (!rootPid) return out;
  const stack = [rootPid];
  const seen = new Set([rootPid]);
  while (stack.length) {
    const pid = stack.pop();
    let tasks = [];
    try { tasks = fs.readdirSync(`/proc/${pid}/task`); } catch { continue; }
    for (const tid of tasks) {
      let text = '';
      try { text = fs.readFileSync(`/proc/${pid}/task/${tid}/children`, 'utf8'); }
      catch { continue; }
      for (const part of text.trim().split(/\s+/)) {
        const kid = Number(part);
        if (!kid || seen.has(kid)) continue;
        seen.add(kid);
        let starttime = '';
        try {
          starttime = (parseProcStat(fs.readFileSync(`/proc/${kid}/stat`, 'utf8')) || {}).starttime || '';
        } catch { continue; }
        out.set(kid, starttime);
        stack.push(kid);
      }
    }
  }
  return out;
}
function killVerified(pid, starttime, signal) {
  if (starttime) {
    try {
      const now = parseProcStat(fs.readFileSync(`/proc/${pid}/stat`, 'utf8'));
      if (!now || now.starttime !== starttime) return false; // PID reused
    } catch { return false; } // already gone
  }
  try { process.kill(pid, signal); return true; } catch { return false; }
}

/* Kill the child's whole tree: process group, tracked/fresh descendants,
   and pipe holders (setsid escapees). Schedules the runner's hard settle
   so the promise resolves even if pipes stay open. */
function killChildTree(child, signal = 'SIGKILL') {
  if (!child) return false;
  let sent = false;
  const targets = new Map(); // pid -> starttime ('' = unverified, kill now)
  if (child._arjDescendants) for (const [pid, st] of child._arjDescendants) targets.set(pid, st);
  if (child.pid != null) {
    for (const [pid, st] of collectDescendants(child.pid, readProcTable())) targets.set(pid, st);
  }
  for (const [pid, st] of findPipeHolders(child)) if (!targets.has(pid)) targets.set(pid, st);
  if (child.pid != null) {
    try { process.kill(-child.pid, signal); sent = true; } catch { /* not a group leader / already gone */ }
  }
  for (const [pid, st] of targets) {
    if (pid === process.pid || pid === child.pid) continue;
    if (killVerified(pid, st, signal)) sent = true;
  }
  try { if (child.kill(signal)) sent = true; } catch { /* already gone */ }
  if (typeof child._arjHardSettle === 'function') child._arjHardSettle();
  return sent;
}

function runChild(cmd, args, opts = {}) {
  const timeoutMs = opts.timeoutMs == null ? 20000 : opts.timeoutMs;
  const maxOut = opts.maxOut == null ? 4_000_000 : opts.maxOut;
  const maxErr = opts.maxErr == null ? 200_000 : opts.maxErr;
  const exitGraceMs = opts.exitGraceMs == null ? 350 : opts.exitGraceMs;
  const pollMs = opts.descendantPollMs == null ? 100 : opts.descendantPollMs;
  return new Promise(resolve => {
    let out = '', err = '', done = false;
    /* StringDecoder, not String(chunk): a multi-byte UTF-8 character split
       across pipe chunks (non-ASCII file names in child output) otherwise
       becomes replacement characters. */
    const outDecoder = new StringDecoder('utf8');
    const errDecoder = new StringDecoder('utf8');
    let truncated = false, errTruncated = false, timedOut = false;
    let child;
    try {
      child = spawn(cmd, args, {
        detached: true,
        stdio: [opts.stdinData == null ? 'ignore' : 'pipe', 'pipe', 'pipe'],
        ...(opts.env ? { env: opts.env } : {}),
      });
    } catch (e) { return resolve({ code: -1, out, err: String(e), truncated, errTruncated, timedOut }); }
    if (opts.children) opts.children.add(child);
    child._arjDescendants = new Map();
    child._arjPipeInodes = pipeInodes(child);
    child._arjStdioInodes = captureStdioInodes(child);
    // Lets back-law quit cleanup reach the full tree kill without a
    // circular require between back-law.js and run-child.js.
    child._arjKillTree = signal => killChildTree(child, signal);
    let timer = null, forceTimer = null, graceTimer = null, pollTimer = null;
    function finish(code, e) {
      if (done) return; done = true;
      /* Flush decoder tails on every settle path (close, exit grace, hard
         settle, spawn error): a trailing incomplete sequence surfaces as
         one replacement character instead of being silently dropped. */
      const tailOut = outDecoder.end(), tailErr = errDecoder.end();
      if (tailOut) {
        if (out.length + tailOut.length <= maxOut) out += tailOut;
        else { out += tailOut.slice(0, Math.max(0, maxOut - out.length)); truncated = true; }
      }
      if (tailErr) {
        if (err.length + tailErr.length <= maxErr) err += tailErr;
        else { err += tailErr.slice(0, Math.max(0, maxErr - err.length)); errTruncated = true; }
      }
      clearTimeout(timer); clearTimeout(forceTimer); clearTimeout(graceTimer);
      clearInterval(pollTimer);
      if (opts.children) opts.children.delete(child);
      resolve({ code, out, err: e || err, truncated, errTruncated, timedOut });
    }
    /* Hard settle: after a kill (timeout/cancel/quit) the promise must
       resolve even if an escaped grandchild keeps the pipes open. */
    child._arjHardSettle = () => {
      if (done || forceTimer) return;
      forceTimer = setTimeout(() => {
        try { child.stdout.destroy(); } catch {}
        try { child.stderr.destroy(); } catch {}
        finish(-1, err || (timedOut ? `Timed out after ${timeoutMs} ms` : 'Terminated'));
      }, 400);
    };
    const trackDescendants = () => {
      if (done || child.pid == null) return;
      child._arjStdioInodes = captureStdioInodes(child);
      for (const [pid, st] of collectDescendantsFast(child.pid))
        child._arjDescendants.set(pid, st);
    };
    if (pollMs > 0) {
      pollTimer = setInterval(trackDescendants, pollMs);
      setTimeout(trackDescendants, 50);
    }
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        killChildTree(child, 'SIGKILL'); // also hard-settles
      }, timeoutMs);
    }
    child.stdout.on('data', d => {
      const s = outDecoder.write(d);
      if (out.length + s.length <= maxOut) out += s;
      else { out += s.slice(0, Math.max(0, maxOut - out.length)); truncated = true; }
    });
    child.stderr.on('data', d => {
      const s = errDecoder.write(d);
      if (err.length + s.length <= maxErr) err += s;
      else { err += s.slice(0, Math.max(0, maxErr - err.length)); errTruncated = true; }
    });
    child.on('error', e => finish(-1, String(e)));
    child.on('exit', code => {
      // 'close' normally follows at once with pipes drained. If it does
      // not, a grandchild inherited the pipes: kill the tree (including
      // setsid escapees holding the pipes) and settle with the direct
      // child's exit code instead of hanging.
      graceTimer = setTimeout(() => {
        killChildTree(child, 'SIGKILL');
        try { child.stdout.destroy(); } catch {}
        try { child.stderr.destroy(); } catch {}
        finish(code == null ? -1 : code);
      }, exitGraceMs);
    });
    child.on('close', code => finish(code == null ? -1 : code));
    if (opts.stdinData != null) {
      child.stdin.on('error', () => {});
      child.stdin.end(opts.stdinData);
    }
  });
}

module.exports = { runChild, killChildTree, collectDescendants, collectDescendantsFast, findPipeHolders, captureStdioInodes, parseProcStat };
