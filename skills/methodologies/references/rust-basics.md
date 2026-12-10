# Rust Security Review Field Playbook

Operator notes for assessing Rust targets during an authorized assessment. Assumes a local checkout or the ability to obtain one (`cargo vendor`, crates.io mirrors, or a release tarball) plus the Rust toolchain.

## Toolchain Setup

**When to use:** Before any review technique below, pin a toolchain so results are reproducible and edition-dependent lints behave predictably.

1. Install the current stable toolchain and the nightly needed for Miri:

```bash
rustup toolchain install stable
rustup toolchain install nightly
rustup +nightly component add miri
```

2. Confirm the target edition and locked dependency set — Rust 2024 changes `unsafe` rules and lint defaults:

```bash
rustc --version
cargo --version
grep -n 'edition' Cargo.toml
ls Cargo.lock
```

3. Keep the manifest locked. Do not regenerate `Cargo.lock` during an assessment; the lockfile is the evidence of what shipped.

## Locating Unsafe Code

**When to use:** Always. Memory-safety bugs in Rust live almost exclusively in `unsafe` blocks, `unsafe impl`, and FFI boundaries.

1. Enumerate all unchecked operations and FFI surfaces in one pass:

```bash
rg -n 'unsafe|from_raw_parts|set_len|copy_nonoverlapping|transmute|unsafe impl|extern "C"' src
```

2. Extend the sweep to the whole crate tree and to build scripts if the target is distributed as source:

```bash
rg -n --glob '*.rs' 'unsafe|transmute|from_raw_parts|set_len' .
rg -n 'extern "C"|extern "C-unwind"' --glob '*.rs' .
```

3. Triage each hit into one of four buckets: `slice::from_raw_parts`, `Vec::set_len`, `unsafe impl Send/Sync`, and FFI signatures. Only these four justify deep manual tracing.

4. Check whether the crate already forbids unsafe:

```bash
rg -n '#!\[forbid\(unsafe_code\)\]|#!\[deny\(unsafe_code\)\]|#!\[deny\(unsafe_op_in_unsafe_fn\)\]' .
```

`#![forbid(unsafe_code)]` rejects unsafe entirely. `#![deny(unsafe_op_in_unsafe_fn)]` only requires explicit `unsafe {}` blocks inside unsafe functions — it is not a ban, and it is warn-by-default in Rust 2024.

## Auditing `slice::from_raw_parts`

**When to use:** The target builds a slice from a raw pointer supplied by a caller, a parser, or a foreign library.

1. Prove, at each call site, that the pointer is non-null and aligned, the entire initialized range lies within one live allocation, and the returned slice cannot outlive that allocation.
2. Treat a zero-length slice as a null-pointer violation: even `from_raw_parts(ptr::null(), 0)` is undefined behavior.
3. Trace the length argument back to attacker-influenced input. A length derived from a network read or an attacker-supplied field without a bound check is the primary bug class.
4. Confirm no aliasing: the pointer must not overlap a live mutable reference for the duration of use.

5. Reproduce with an oversized input in a test, then execute under Miri to confirm the violation:

```rust
#[test]
fn oversized_input_rejected() {
    let src = vec![0u8; 64];
    let out = vuln_copy(&src); // must return Err or panic, never UB
    assert!(out.len() <= 4);
}
```

```bash
cargo +nightly miri test
```

## Auditing `Vec::set_len`

**When to use:** The target exposes bytes read from untrusted input by extending a buffer's length without initializing it.

1. Confirm the new length does not exceed the actual capacity.
2. Confirm every newly exposed element was written before `set_len`. `Vec::with_capacity` reserves space but does **not** initialize elements.
3. Trace both the allocation size and any copy count back to their inputs.

4. Flag this shape — capacity fixed, length taken from input:

```rust
let mut dst = Vec::with_capacity(4);
unsafe {
    ptr::copy_nonoverlapping(src.as_ptr(), dst.as_mut_ptr(), src.len());
    dst.set_len(src.len());
}
```

5. Add an oversized-input test sized for the target allocator and run it under Miri. Note that Miri only checks executed paths, and unsupported foreign calls can prevent it from exercising an FFI boundary at all.

```bash
cargo +nightly miri test
cargo +nightly miri test -- --test-threads=1
```

## Auditing `unsafe impl Send` / `Sync`

**When to use:** The target ships a type marked `unsafe impl Send` or `unsafe impl Sync`, or exposes a raw pointer or FFI handle across threads.

1. Read the documented invariant for the type and confirm the implementation actually upholds it under concurrent access.
2. For FFI-backed types, confirm the foreign object is valid for the lifetime the Rust type claims, and that no other thread mutates it concurrently.
3. Check every `unsafe impl` against the guarantees promised to safe callers, not against the internal implementation alone.

```bash
rg -n 'unsafe impl (Send|Sync)' --glob '*.rs' .
```

## FFI Boundary Review

**When to use:** The target links a C library, uses `extern` blocks, or exposes its own API to C.

1. Check each `extern` signature for pointer validity, length arguments, and nullability expectations on both sides.
2. Confirm the Rust side upholds the C contract for every call, and that the C side upholds Rust's expectations for any pointer it stores.
3. Check the Rust 2024 `unsafe extern` requirement: in edition 2024, `extern` blocks must be declared `unsafe extern` unless the compiler allows a safe declaration.

```bash
rg -n '^\s*(pub\s+)?extern\s+"' --glob '*.rs' .
rg -n '^\s*(pub\s+)?unsafe extern\s+"' --glob '*.rs' .
```

4. Treat `transmute` between FFI types as a bug until proven otherwise:

```bash
rg -n 'transmute' --glob '*.rs' .
```

## Auditing Dependencies with RustSec / cargo-audit

**When to use:** Most exploitable Rust issues ship in third-party crates, not in the reviewed source. Always run against the exact lockfile.

1. Install the tool:

```bash
cargo install cargo-audit
```

2. Audit the locked dependency set:

```bash
cargo audit
```

3. Fail the assessment on any advisory matching a reachable, unpatched crate. Reachability beats version strings: a vulnerable crate in an unused dependency is a finding of lower severity.
4. Gate CI on warnings:

```bash
cargo audit --deny warnings
```

5. If `Cargo.lock` is absent (binary-only distribution), generate a lock in a scratch copy and treat the result as indicative, not authoritative:

```bash
cargo generate-lockfile
cargo audit
```

## Advisories, Licences, and Ban Lists with cargo-deny

**When to use:** You need more than CVEs — licence compatibility, duplicate versions, and banned sources (e.g. crates from untrusted registries) also block release.

1. Install:

```bash
cargo install cargo-deny
```

2. Initialize policy files if none exist:

```bash
cargo deny init
```

3. Run all checks:

```bash
cargo deny check advisories licenses bans sources
```

4. Inspect `deny.toml` for wildcard version ranges that would silently exclude the vulnerable patch level, and for `[bans] multiple-versions` settings hiding forked duplicates.

## Supply-Chain Verification with cargo-vet

**When to use:** The target's dependencies are security-sensitive or you need to prove which crates have been human-reviewed.

1. Install and initialize:

```bash
cargo install cargo-vet
cargo vet init
```

2. `cargo vet init` creates `supply-chain/` metadata and **auto-exempts every existing unaudited dependency**. A green result immediately after init proves nothing.

3. Work the exemption list down, then re-verify without refreshing imported audit sets:

```bash
cargo vet suggest
cargo vet --locked
```

4. Read `supply-chain/exemptions/` and `supply-chain/audits/` and confirm each exemption is justified, not merely convenient.

## Fuzzing the API Surface

**When to use:** The target parses untrusted input (network, files, IPC, archive formats) and you need to reach the memory-safety and panic paths in `unsafe` code.

1. Install and scaffold:

```bash
cargo install cargo-fuzz
cargo fuzz init
```

2. Replace the default body in `fuzz/fuzz_targets/fuzz_target_1.rs` with a call into the API under review, feeding the fuzz input to it.

3. Run continuously and collect crashes:

```bash
cargo fuzz run fuzz_target_1
cargo fuzz run fuzz_target_1 -- -max_total_time=600
```

4. Reproduce a saved crash and minimize it:

```bash
cargo fuzz run fuzz_target_1 fuzz/artifacts/<crash-file>
cargo fuzz tmin fuzz/artifacts/<crash-file>
```

5. Re-run every crash under Miri to convert a crash into a defined UB report:

```bash
cargo +nightly miri test
```

## Code Coverage to Bound the Audit

**When to use:** You need to show which `unsafe` paths were actually exercised, or to prove a fuzz run never reached a given branch.

1. Install:

```bash
cargo binstall cargo-tarpaulin
```

2. Run with the default backend:

```bash
cargo tarpaulin
```

3. On Linux, the default tracing backend is Ptrace and only works on x86_64. Switch to LLVM instrumentation elsewhere or when ptrace is blocked:

```bash
cargo tarpaulin --engine llvm
```

4. Produce a machine-readable report and diff it against the `unsafe` hit list from the source sweep to find unreviewed (never-executed) unsafe paths:

```bash
cargo tarpaulin --engine llvm --out Xml --output-path coverage.xml
```

## Language-Semantics Checks for Auditors

**When to use:** Reading a Rust codebase to decide whether a pattern is a real vulnerability. These rules determine what "impossible" claims are and are not.

1. Ownership: each value has exactly one owner; the value is dropped when the owner leaves scope. A use-after-free is only reachable through `unsafe`, FFI, or a leaked/aliased pointer — do not report ordinary Rust code as UAF.
2. Borrowing is compile-time enforced; borrow-checker errors in the target's build output mean the shipped code differs from what you read.
3. `Option<T>` models a possibly-absent value; `Result<T, E>` models a fallible operation. Prefer `Result` in code paths reachable with attacker input — a panic on `unwrap()`/`expect()` on attacker-controlled `Option`/`Result` is a denial-of-service finding.

```bash
rg -n '\.unwrap\(\)|\.expect\(' --glob '*.rs' src
```

4. `match` and `if let` require exhaustive arms; a `_ =>` arm that swallows an error variant can hide a failed auth or validation decision. Inspect `_` arms in security-relevant enums:

```bash
rg -n -A2 '_ =>' --glob '*.rs' src
```

5. Macros expand before type checking, so a macro can inject an `unsafe` block or an impl you did not grep for. Expand before reviewing:

```bash
cargo expand --lib > expanded.rs
rg -n 'unsafe' expanded.rs
```

6. Trait impls can add behavior to foreign types; a foreign trait impl on a type used in security checks may override expected semantics:

```bash
rg -n 'impl .* for ' --glob '*.rs' src
```

7. `Arc`/`Mutex` sharing is safe by default but `Mutex::lock().unwrap()` panics on a poisoned mutex — after any panic while holding the lock, subsequent locking panics too, turning a one-off failure into a persistent DoS:

```bash
rg -n 'lock\(\)\.unwrap\(\)' --glob '*.rs' src
```

8. Recursive types use `Box` for indirection; `Box::new`/`Box::from_raw` misuse in `unsafe` can yield a dangling or misaligned allocation.

## Verification Checklist

**When to use:** Before reporting findings, confirm each is reproducible and correctly scoped.

1. Reproduce with a deterministic test or fuzz artifact, not a screenshot.
2. Validate under Miri where the finding is memory-safety related.
3. Confirm the vulnerable version and that a patched version exists.
4. Confirm reachability from untrusted input; record the caller path.
5. Note edition and toolchain version, since `unsafe` lint behavior changed in Rust 2024.
