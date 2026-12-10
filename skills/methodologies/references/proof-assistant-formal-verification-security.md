# Proof Assistant & Formal Verification Security — Field Playbook

Target: proof assistants (Lean 4 primarily) where evaluation can bypass the logical core. A "proof" is only as strong as the weakest trusted contributor: kernel reduction, native decision procedures, interpreter/compiler paths, runtime primitives, or external checkers.

## Differential Logical/Native Evaluation

**When to use:** You suspect an executable implementation diverges from its logical model — compiler intrinsics, FFI shims, runtime overrides, `@[implemented_by]` definitions, `native_decide`-backed tactics, or any term whose trusted result can enter the logic without kernel reduction.

**Core idea:** Evaluate the same *closed* term twice — once by definitional reduction, once by trusted compiled execution. Any divergence in value, exception, or termination is a finding.

Actions:

1. Enumerate candidate primitives: grep for intrinsics, FFI, `implemented_by`, `extern`, `@[extern]`, `opaque`, `native_decide`, `decide +native`.
2. For each candidate, construct a closed term `E` with a *logical* value `A` and a *native* value `B`.
3. Prove `E = A` by `rfl` (definitional reduction only).
4. Obtain `E = B` via the trusted native path.
5. If `A ≠ B` observationally, derive `False` by transitivity, then eliminate to any target.
6. Report as a TCB integrity break — not a kernel reduction bug.

```lean
def value : String := "non-empty"
def startPos : String.Pos.Raw := ⟨2^63⟩
def endPos : String.Pos.Raw := ⟨2^63 + 1⟩

example : False := by
have logical : String.Pos.Raw.extract value startPos endPos = "" := rfl
have native : String.Pos.Raw.extract value startPos endPos = value := by
native_decide
exact (by decide) (logical.symm.trans native)
```

### Boundary Value Classes

**When to use:** Building the differential test matrix for a primitive with an executable/native twin.

| Class | Values to try |
|---|---|
| Index extremes | `0`, `1`, `len-1`, `len`, `len+1`, `2^31`, `2^63`, `2^63+1`, `2^64`, `> 2^64` |
| Range edges | `start = end`, `start > end`, `start = 0`, `end = 0`, `end < start`, position far past object end |
| Length/emptiness | empty string/buffer, 1 byte, multi-byte UTF-8, invalid byte sequence, embedded NUL |
| Arithmetic | values that truncate under native word width but not under unbounded Lean `Nat` |
| Ownership | heap-backed values where the native primitive has borrow/ownership rules absent from the logical model |

Actions:

1. Build a table of `(primitive, boundary value, logical result, native result)`.
2. Automate: for each row assert `logical_result ≠ native_result` and capture the failing proof term.
3. Distinguish a *semantic* mismatch (model ≠ runtime) from a *memory-safety* defect; report separately — the Lean `String.Pos.Raw.extract` case had both, fixed in separate patches (issue #14684, PR #14717).

```lean
-- pattern: show the two results, then compare
example : nativeResult ≠ logicalResult := by
  intro h
  exact (by native_decide : nativeResult = logicalResult) h
```

## Audit the Expanded TCB (Lean)

**When to use:** Any build that will be trusted for a security-critical claim, or any proof submitted by an untrusted party. A green build and editor checkmarks are **not** validation.

**Preconditions:** Lean 4 toolchain with `lake`; `lean4checker` installed and reachable on `PATH`; for comparator checks, an external checker implementation (e.g. a separately-built Lean kernel, `lean4checker`, Lean's own repl) and a trusted challenge statement.

Actions:

1. Enumerate the axioms of every security-critical theorem:

```
#print axioms targetTheorem
```

2. Triage the dependency list:

| Name pattern | Meaning | Severity |
|---|---|---|
| `_native.native_decide.ax_*` | Native evaluation injected an assumed result | Critical — proof is not kernel-checked |
| `sorryAx` | Incomplete proof | Critical — unproved |
| `Classical.choice` / `propext` / `Quot.sound` | Standard Lean axioms | Expected; note if load-bearing |
| Any other custom axiom | Unvetted assumption | Review explicitly; reject by default |

3. Source-review for escape hatches, then **confirm** with `#print axioms` — dependencies may be indirect or generated:

```
rg -n 'native_decide|decide\s+\+native|bv_decide|sorry|axiom' .
rg -n 'implemented_by|@\[extern|extern\s|opaque\s|implemented_by' .
```

4. Locate the generated axiom source: inspect `_native` declarations and any `.lean` file emitting `native_decide` axioms.

### Layered Triage

**When to use:** Deciding whether a proof is salvageable or must be rejected.

| Layer | Question | Action |
|---|---|---|
| Statement integrity | Do notation, type-class instances, imports, and definitions express the intended claim? | Re-read the statement with fresh eyes; check `open`s, local notation, instance priority, shadowed decls |
| Proof dependencies | Does the proof depend on unexpected axioms? | `#print axioms`; reject unexpected, especially generated native ones |
| Kernel replay | Do the `.olean` artifacts replay cleanly? | `lake build && lean4checker --fresh` |
| Hostile-proof validation | Does the proof survive outside the sandbox against a trusted statement? | `lake comparator` with external checkers |

### Kernel Replay

```
lake build
lean4checker --fresh
```

Notes: `lean4checker` checks *structural* correctness of `.olean` files; it trusts that serialization. It also runs untrusted Lean meta-code, so it can itself compromise the checking environment. Run it isolated.

### Hostile-Proof Validation (comparator)

**When to use:** Proof comes from an untrusted source (contestant, external researcher, supply-chain dependency).

**Preconditions:** sandboxed build environment; external checker implementations available; trusted challenge statement to compare against.

Actions:

1. Build the untrusted code inside a sandbox (container/VM, no network, restricted filesystem).
2. Export the proof with `lake comparator` so verification happens **outside** the sandbox.
3. Check the proof's statement against the trusted challenge statement (statement mismatch = reject before checking).
4. Replay through independently implemented checkers to get implementation diversity.
5. Treat a pass as strong only when ≥2 independent checkers agree.

```
lake comparator --help          # inspect available modes for your toolchain version
```

Caveat: implementation diversity is the point — a single kernel/compiler/runtime defect will validate the same false result everywhere.

## Generalization: Finding Axiom Contamination

**When to use:** You have two proofs of the same term that disagree.

Statement: if logical evaluation proves `E = A` and trusted native evaluation proves `E = B`, then `A = B`. When `A` and `B` are observably distinct, `False` follows, and `False.elim` proves anything.

Actions:

1. Locate the contamination point: the axiom that admitted the native result.
2. Prove the contradiction to confirm reachability of `False.elim` from the axiom.
3. Remove the native path: replace `native_decide` with a kernel-only tactic (`decide`, `rfl`, `simp`, `norm_num`) or a hand-written proof.
4. Rebuild and re-run `#print axioms` to confirm the native axiom is gone.
5. If the theorem genuinely requires native evaluation, do not ship it as a trusted proof — mark it as a checker-dependent claim and require external replay.

### Replacement Tactics (kernel-only)

| Native | Kernel-only alternatives |
|---|---|
| `native_decide` | `decide`, `rfl`, `norm_num [simp]`, `simp_all`, `omega`, `decide +kernel` (if available in your version) |
| `bv_decide` | `decide`, `norm_num`, `simp` over `BitVec` literals, `rfl` on closed literals |
| `exact (by native_decide)` | `exact (by decide)` |

## Reporting Template

| Field | Content |
|---|---|
| Component | Proof assistant, version, commit |
| Primitive | Definition with an executable/native twin |
| Divergence | Logical value vs native value (or exception/termination) |
| Contamination | Axiom name(s) from `#print axioms` |
| Reachability | Minimal proof term deriving `False` |
| Blast radius | Whether `False.elim` yields arbitrary propositions |
| Preconditions | Toolchain flags, required access, patch status |
| Remediation | Kernel-only tactic substitution; upstream issue/PR reference |
| Verification | `lean4checker --fresh` + ≥2 external checkers via `lake comparator` |

## Field Notes

- Logical/native mismatch and memory-safety defects are separate findings; do not merge them.
- The kernel need not contain an incorrect reduction rule for the integrity failure to occur — an axiom is sufficient.
- Do not accept "it compiles" or an IDE checkmark as evidence.
- `lake build` alone proves nothing about trust; replay is mandatory.
- `lean4checker` is defense in depth, not a substitute for sandboxing.
- Prefer multiple independent checkers over one repeated check.
