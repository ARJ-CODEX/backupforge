// BackupForge parallel SHA-256 hasher by A.R.J.
// Protocol: read NUL-separated absolute file paths on stdin.
// Output: one JSON object per line: {"path": "...", "hash": "<sha256 hex>"}
//         or {"path": "...", "error": "..."} for unreadable files.
// Symlinks are refused (never followed). No shell, no network, no writes.
use std::fs::File;
use std::io::{self, Read, Write};
use std::process::ExitCode;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;
use sha2::{Digest, Sha256};

fn hash_file(path: &str) -> Result<String, String> {
    let meta = std::fs::symlink_metadata(path).map_err(|e| e.to_string())?;
    if meta.file_type().is_symlink() { return Err("symlink refused".into()); }
    if !meta.is_file() { return Err("not a regular file".into()); }
    let mut file = File::open(path).map_err(|e| e.to_string())?;
    let mut hasher = Sha256::new();
    let mut chunk = [0u8; 65536];
    loop {
        let n = file.read(&mut chunk).map_err(|e| e.to_string())?;
        if n == 0 { break; }
        hasher.update(&chunk[..n]);
    }
    Ok(hasher.finalize().iter().map(|b| format!("{b:02x}")).collect())
}

fn json_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 8);
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().collect();
    if args.len() > 1 && args[1] == "--version" {
        println!("backupforge-hash 1.0.0 by A.R.J");
        return ExitCode::SUCCESS;
    }
    let mut input = Vec::new();
    if io::stdin().read_to_end(&mut input).is_err() { return ExitCode::FAILURE; }
    let paths: Vec<String> = input.split(|b| *b == 0)
        .filter(|p| !p.is_empty())
        .map(|p| String::from_utf8_lossy(p).into_owned())
        .collect();
    if paths.len() > 2_000_000 { eprintln!("too many paths"); return ExitCode::FAILURE; }

    let workers = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(2).clamp(1, 8);
    let next = AtomicUsize::new(0);
    let results: Mutex<Vec<(usize, String)>> = Mutex::new(Vec::with_capacity(paths.len()));
    std::thread::scope(|scope| {
        for _ in 0..workers.min(paths.len().max(1)) {
            scope.spawn(|| loop {
                let i = next.fetch_add(1, Ordering::Relaxed);
                if i >= paths.len() { break; }
                let line = match hash_file(&paths[i]) {
                    Ok(h) => format!("{{\"path\":\"{}\",\"hash\":\"{}\"}}", json_escape(&paths[i]), h),
                    Err(e) => format!("{{\"path\":\"{}\",\"error\":\"{}\"}}", json_escape(&paths[i]), json_escape(&e)),
                };
                results.lock().unwrap().push((i, line));
            });
        }
    });
    let mut done = results.into_inner().unwrap();
    done.sort_by_key(|(i, _)| *i);
    let stdout = io::stdout();
    let mut lock = stdout.lock();
    for (_, line) in done { let _ = writeln!(lock, "{line}"); }
    ExitCode::SUCCESS
}
