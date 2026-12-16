# Rust assessment

Standing rule: assess Rust first; use it only where measurement shows a
benefit, with a safe fallback.

## Candidate hot path

SHA-256 hashing of source files during preview and of snapshot files during
verification. Everything else (walking, copying, JSON) is I/O-bound or
trivial, so Rust there would add risk without benefit.

## Measurement

Fixture: 600 files, 76 MB total, sizes 1 KB to 256 KB, on this VM
(4 shared vCPUs; timings noisy, so ranges across repeated runs).
Reproduce with `tools/bench-hash.mjs` against a generated fixture.

| Implementation | Time (600 files / 76 MB) |
| --- | --- |
| Node crypto, concurrency 1 | ~950–5450 ms |
| Node crypto, concurrency 4 | ~450–2820 ms |
| Node crypto, concurrency 8 | ~240–2430 ms |
| Rust, hand-written SHA-256, 4 threads | ~645–940 ms |
| Rust, `sha2` crate (hardware SHA), 4 threads | ~300–990 ms, typically ~320–420 ms |

Findings:

1. A hand-written Rust SHA-256 without hardware acceleration was **slower**
   than Node/OpenSSL. Writing Rust alone is not a speedup.
2. Rust with the `sha2` crate (which uses CPU SHA extensions where present)
   plus a thread pool was consistently the fastest, roughly 3–7x the Node
   concurrency-8 path in matched runs, and it keeps hashing off the
   Electron main process entirely.
3. Hash results matched Node exactly on all 600 files and on known SHA-256
   test vectors (empty string, "abc").

## Decision

Ship the Rust helper (`rust/`, binary `backupforge-hash`) for hashing only:
NUL-separated paths on stdin, JSON lines on stdout, symlinks refused, no
writes, no network, no shell. The `sha2` crate is MIT/Apache-2.0 licensed;
its use does not change the proprietary A.R.J License of BackupForge.

Fallback: if the helper is missing, fails, or returns incomplete output,
`engine.hashFiles` automatically falls back to Node crypto with bounded
concurrency (tested). Correctness never depends on the helper.
