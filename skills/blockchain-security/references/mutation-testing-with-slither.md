# Mutation Testing for Smart Contracts — Field Playbook

## Scope and mental model

Mutation testing injects small semantic edits (mutants) into contract source, re-runs the suite, and labels each mutant:

| Outcome | Meaning | Signal |
|---|---|---|
| Killed | Test suite fails on the mutant | Behavior is asserted |
| Uncaught / surviving | Suite still passes on the mutant | Unasserted behavior — blind spot |
| Timeout | Mutant caused a hang (e.g. infinite loop) | Often a real liveness bug |
| Equivalent | Mutant is semantically identical | Noise; justify, don't chase |

Line/branch coverage proves code *ran*. Mutation testing proves behavior was *asserted*. Contract suites routinely hit 100% coverage while never asserting an `==` boundary, a failed transfer, or an authorization effect. Mutation testing surfaces exactly those gaps.

Contract-specific survivors cluster in four areas: authorization/role boundaries, accounting and value-transfer invariants, revert and failure paths, and boundaries (`==`, zero, empty array, type max/min).

**Preconditions**

- Foundry (`forge`), Hardhat, or equivalent runner installed and green on a clean tree before you start.
- `slither` v0.10.2+ for `slither-mutate` (older versions lack the current mutator set/flags).
- `solc` version resolvable by the chosen toolchain; pin it (`--solc-version` / `foundry.toml`) so mutants compile against the same compiler as your CI.
- Repo under version control with a clean working tree — mutation campaigns modify working copies.

---

## Choosing a mutation engine

| Engine | Mutation core | Notes |
|---|---|---|
| `slither-mutate` | Solidity AST via Slither | Canonical for EVM; the mutator set below applies here |
| `mewt` | Tree-sitter | Language-agnostic core |
| `MuTON` | Tree-sitter (builds on mewt) | Adds first-class FunC / Tolk / Tact for TON |

Syntax-aware (AST or Tree-sitter) mutation beats regex/line-oriented rewriting because it can target a structured node inside a multi-line statement, avoids hitting comments and string tokens, and prunes combinatorial variants of weak lines. Prefer it whenever available.

---

## Mutator classes ranked by security signal

| Priority | Class | Effect | What a survivor exposes |
|---|---|---|---|
| High | Statement → `revert()` | Aborts a path | Untested failure/guard path |
| Medium | Comment-out / remove statement | Deletes logic | Unverified side effect, missing post-state assertion |
| Low | Operator / constant swap (`>=`→`>`, `+`→`-`) | Subtle shift | Boundary and off-by-one gaps |
| Low | Condition negation, boolean flip | Inverts branch | Missing branch assertion |
| Low | Assignment replacement | Wrong value written | Weak state assertion |
| Low | Type change | Cast/shift of intent | Type-confusion blind spot |

Operational rule: kill every high- and medium-priority mutant; for each surviving low-priority mutant, either kill it or record why it is equivalent or irrelevant.

---

## Running a campaign with slither-mutate

**When to use:** any EVM contract repo with an existing green test suite; this is the default entry point for audit-time gap-hunting.

1. Enumerate available mutators and flags.

```
slither-mutate --help
slither-mutate --list-mutators
```

2. Baseline the suite once. If it is already red, mutants are unscoreable — fix the suite first.

```
forge test
```

3. Launch the campaign against the target directory, capturing everything.

```
slither-mutate ./src/contracts --test-cmd="forge test" &> >(tee mutation.results)
```

4. Non-Foundry runners: swap `--test-cmd` for the real invocation.

```
slither-mutate ./src/contracts --test-cmd="npx hardhat test" &> >(tee mutation.results)
slither-mutate ./src/contracts --test-cmd="npm test" &> >(tee mutation.results)
```

5. Read artifacts. Output lands in `./mutation_campaign` by default; surviving mutants are copied there for inspection.

6. Parse the log for uncaught mutants.

```
grep 'UNCAUGHT' mutation.results
grep -oP '\[[A-Z]{2}\]' mutation.results | sort | uniq -c
```

Log line shape:

```
INFO:Slither-Mutate:Mutating contract ContractName
INFO:Slither-Mutate:[CR] Line 123: 'original line' ==> '//original line' --> UNCAUGHT
```

The bracketed tag is the mutator alias (`CR` = Comment Replacement). `UNCAUGHT` means the suite passed under mutated behavior — a missing assertion, not a passing grade.

Common aliases you will see: `CR` comment replacement, `RS` revert statement, `EE`/`OE` expression/operator edits, `CD` condition deletion, `TY` type change, `AS` assignment.

---

## Controlling runtime

**When to use:** whenever the first campaign exceeds a few hours — runtime, not mutator quality, is the usual blocker.

Budget formula: `mutants × per-test-time`. 1000 mutants × 5-minute suites ≈ 83 hours. Design the campaign accordingly.

| Lever | Action |
|---|---|
| Scope | Start with critical contracts only (`--target`/path subset), then expand |
| Mutator priority | If a high-priority mutant on a line survives, skip that line's lower-priority variants |
| Two-phase | Phase 1: fast focused tests. Phase 2: re-test only uncaught mutants with the full suite |
| Test mapping | Map mutation targets to specific test commands (auth code → auth test file) |
| Severity filter | Restrict to high/medium mutators when time-boxed |
| Parallelism | Parallelize if the runner supports it (`forge test -j`, `hardhat test --parallel`) |
| Caching | Cache deps/builds so each mutant run does not recompile from scratch |
| Fail-fast | Stop early once a surviving mutant clearly demonstrates an assertion gap |

Practical shape of a two-phase run:

```
slither-mutate ./src/contracts --test-cmd="forge test --match-path 'test/auth/*'" &> >(tee phase1.results)
slither-mutate ./src/contracts --test-cmd="forge test" &> >(tee phase2.results)
```

---

## Persistent campaigns and triage at scale

**When to use:** campaigns longer than a single session, or results that must feed an audit pipeline or an AI-assisted triage step.

`mewt` / `MuTON` store mutants and outcomes in SQLite-backed campaigns. Older stdout-only workflows make pause/resume, filtering, and review painful.

Capabilities gained:

- Pause and resume long runs without losing progress.
- Filter to uncaught mutants only, by file or by mutation class.
- Export / translate results to SARIF for review tooling.
- Hand AI triage a small, filtered set instead of a raw terminal log.

Operational benefit: filtering before triage is what makes the difference between reviewing 20 survivors and reviewing 4000.

---

## Triage workflow for survivors

**When to use:** every uncaught mutant, before writing any code.

1. Inspect the mutated line and infer the changed behavior.
2. Reproduce in isolation: apply the mutated line to the working tree and run the narrowest relevant test.
3. Decide whether the mutant is a real gap or an equivalent mutation (e.g. `x > 0` → `x != 0` on an unsigned type is a no-op).
4. For real gaps, strengthen the test to assert state, not just return values.
5. Add equality/boundary assertions at the mutated condition (e.g. exactly at the threshold).
6. Assert post-conditions: token balances, `totalSupply`, authorization effects, emitted events.
7. Replace permissive mocks with realistic ones that enforce transfers, revert paths, and event emission matching mainnet.
8. Add invariants for fuzz tests: value conservation, non-negative balances, authorization invariants, monotonic supply where the design implies it.
9. Re-run the campaign; repeat until survivors are killed or justified in writing.

---

## Reference case: missing state assertion (Arkis-style)

**When to use:** to calibrate severity — a comment-out survivor on a value assignment is not a style nit.

Observed survivor:

```
INFO:Slither-Mutate:[CR] Line 33: 'cmdsToExecute.last().value = _cmd.value' ==> '//cmdsToExecute.last().value = _cmd.value' --> UNCAUGHT
```

Deleting the assignment left the suite green, proving no test asserted the resulting state. Root cause was trusting a user-supplied `_cmd.value` instead of validating the actual token transfer, allowing expected-vs-actual desynchronization and drainage of funds.

Generalized rule: treat any survivor on a value transfer, accounting update, or access-control check as high severity until it is killed. A surviving comment-out mutant on an assignment line means the post-state is unasserted.

---

## Guarding against mutation-driven test bloat

**When to use:** whenever you are about to write a test solely because a mutant survived.

A surviving mutant can indicate a wrong implementation, not a missing test. Example: mutating `priority >= 2` to `priority > 2` changes behavior, and "write a test for `priority == 2`" may encode the bug rather than the requirement.

Safe sequence:

1. Treat the survivor as an *ambiguous requirement*, not a defect.
2. Resolve expected behavior from spec, protocol docs, or a human reviewer.
3. Only then encode it as a test or invariant.

Otherwise you freeze implementation accidents into the suite and gain false confidence.

---

## Boundary and edge-case test seeds

**When to use:** while writing the tests that kill boundary mutants.

| Area | Assertions to add |
|---|---|
| Thresholds | exact equality at the limit, one below, one above |
| Zero | zero address, zero amount, zero-value transfer |
| Collections | empty array, single element, array after removal |
| Numeric | `type(uintN).max`, overflow/underflow edges |
| Arithmetic | unchecked blocks vs. checked revert behavior |
| Failure paths | every `require`/`revert` custom error branch |

---

## Checklist

- Baseline suite green before mutating.
- Run scoped campaign: `slither-mutate ./src/contracts --test-cmd="forge test"`.
- Prefer AST/Tree-sitter mutators over regex-only mutation.
- Filter to uncaught mutants before triage; persist results when the tool supports it.
- Kill or justify every high/medium mutant; justify low ones in comments.
- Assert balances, supply, authorization effects, and events.
- Add boundary tests (`==`, zero, empty, max/min, overflow/underflow).
- Replace unrealistic mocks; simulate failure modes.
- Use two-phase or per-target campaigns to bound runtime.
- Validate ambiguous mutants against spec before writing tests.
- Iterate until survivors are killed or explicitly justified.
