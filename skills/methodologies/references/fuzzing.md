## Mutational Grammar Fuzzing

**When to use:** Target is a parser/interpreter/engine with a formal grammar; coverage-guided mutation stalls before reaching bugs that depend on *chains* of constructs (output of one construct feeding another).

1. Model the grammar and generate grammar-valid mutants instead of raw byte flips.
2. Instrument the target for edge coverage and keep only samples that trigger new coverage as corpus seeds.
3. Expect the documented failure mode: the fuzzer collects seeds exercising primitives individually (`document()`, `generate-id()`-style) but discards the chained-dataflow sample because it adds no new edge.
4. With 3+ dependent steps, treat random recombination as expensive — coverage feedback no longer guides search.
5. Remedy: hybridize mutational and generative phases, or bias generation toward function-chaining patterns rather than pure coverage maximization.

## Corpus Diversification And Minimization

**When to use:** Any coverage-guided mutational campaign; corpora drift toward near-duplicates and lose structural diversity.

| Step | Action | Note |
|---|---|---|
| 1 | Seed from real-world samples (public corpora, crawled pages, captured traffic, ecosystem file sets) | Real data beats hand-written grammars early on |
| 2 | Distill with coverage-based corpus minimization | Do not keep every valid sample |
| 3 | Keep seeds small | Mutations must land on meaningful fields, not irrelevant bytes |
| 4 | Re-run minimization after harness/instrumentation changes | Reachability changes ⇒ the "best" corpus changes |
| 5 | Prefer few structurally different seeds over many near-duplicates | Target max coverage with structural diversity |

1. Beware greedy saving: new-coverage samples are stored immediately, retaining large unchanged regions.
2. Aggressive minimization can strip useful context; use grammar-aware minimization that stops at a minimum token threshold.
3. Rule of thumb: grammar-aware minimization to a token floor, keeping enough surrounding structure to stay mutation-friendly.

## Size-Threshold And Timeout Bias

**When to use:** Target gates behavior on code size, buffer length, or other length-sensitive metadata (e.g. truncated handler offsets past a bytecode threshold). Symptom: grammar coverage is high, yet the relevant class of bug never reproduces.

1. Separate the *size threshold* from the *coverage* criterion — audit length-sensitive fields independently of grammar coverage.
2. Set execution timeouts and input-size preferences explicitly; do not inherit small-input defaults.
3. Expect large generated inputs to be legitimately required (example case: >256 MiB of bytecode before a truncated handler offset mattered).
4. Account for build-type cost: the same testcase compiled on a debug build can take seconds — budget wall-clock accordingly.
5. Reproduce with repeated constructs (e.g. repeated `yield*`) that cross the threshold rather than searching for it stochastically.

## Comparison-Aware Mutation (CMPLOG)

**When to use:** Fuzzer plateaus on *hard comparisons* — magic bytes, length checks, enum strings, checksums, parser dispatch values guarded by `memcmp`, switch tables, or cascaded comparisons. Random byte mutation wastes cycles guessing them.

1. Build a second instrumented binary with comparison tracing enabled.
2. Point the fuzzer at the CMPLOG binary so it can observe operands from failed comparisons and bias mutations toward satisfying values.
3. Pair with a small curated dictionary (grammar tokens, chunk names, verbs, delimiters) instead of a massive generic wordlist.
4. If the target performs sequential checks, solve the earliest "magic" comparison first, then re-minimize the corpus so later stages start from already-valid prefixes.
5. High-value when the target gates deep logic behind file signatures, protocol verbs, type tags, or version-dependent feature bits.

```
./configure --cc=afl-clang-fast
make
cp ./target ./target.afl

make clean
AFL_LLVM_CMPLOG=1 ./configure --cc=afl-clang-fast
make
cp ./target ./target.cmplog

afl-fuzz -i in -o out -c ./target.cmplog -- ./target.afl @@
```

## Fuzzing Interpreted-Path APIs

**When to use:** A parameter named `filename`, `path`, or `URL` is an interpreter entry point, not a literal lookup — e.g. CFITSIO Extended Filename Syntax (EFS) evaluating bracketed selectors, row/pixel expressions, calculated columns, histograms, and transformations before returning the object (some forms create temporary copies).

1. Classify every open/import API as **literal-path** or **interpreted-path** during attack-surface mapping.
2. Fuzz the production entry point that applications actually call, not the internal helper.
3. Treat the resulting SSRF, file-copy, and protocol-handler primitives as separate findings from the memory-safety bugs.

### Harness: Separate Backing Object From Fuzzed Program

1. When the grammar lives in a filename suffix, mutating only the referenced file bytes misses the parser.
2. Write a harness that reads one testcase as a string and passes it to the interpreted open API (example: call `fits_open_file()` in read-only mode).
3. Keep valid backing files available separately so mutations focus on the selector/expression language instead of continually breaking the base path.
4. Seed with one input per grammar family; derive a compact dictionary from the specification *and* the lexer/parser source.
5. If coverage plateaus while inputs repeatedly fail in the same syntax-error path, preserve valid prefixes and add delimiters, operators, keywords, function names, and representative field names instead of only extending mutation time.

```
afl-fuzz -i filename-seeds -o out -x filename-language.dict -- ./filename-harness @@
```

### Contain "Read-Only" Harness Side Effects

**Precondition:** the library exposes a read-only mode, but the filename language may still rewrite input, create output files, or materialize temporary objects.

1. Give every worker a disposable working directory and a private temporary directory.
2. Expose only copies of canonical backing files — never let the target mutate the sole corpus copy.
3. Disable network access unless remote backends are the intended target.
4. Constrain writable paths with a container, mount namespace, or equivalent sandbox.
5. Reset the directory after each execution or worker batch.
6. Treat unexpected filesystem changes as findings in their own right (the CFITSIO campaign destroyed seed files and littered the filesystem).

## Crash-To-Patch-To-Fuzz Loop

**When to use:** Any campaign producing thousands of crash artifacts that must become a small number of real repairs.

1. Cluster crashes *before* repairing so thousands of artifacts do not become thousands of patch tasks (AFLTriage is the reference tool).
2. For each cluster, minimize a representative input and reproduce it under AddressSanitizer.
3. Record the exact failing access, source location, allocation/free history, and the parser state that made the invariant false.
4. Apply one narrowly scoped candidate patch; rebuild with the same coverage and sanitizer instrumentation.
5. Replay the original reproducer *and* every input in its cluster.
6. Enable leak detection — a memory-safety fix can break ownership on an error path.
7. Run functional tests with real files, then resume from the accumulated queue (re-import the queue if the engine requires a fresh output directory after the binary changes).
8. Repeat: removing the first shallow crash usually lets existing seeds progress into deeper parser state.

**LLM assistance boundary:** a model can accelerate step 2 and draft step 3 given the crashing input, sanitizer report, harness, and relevant source — but the patch is untrusted. Sanitizer replay and regression gates decide acceptance, not the model's explanation.

## Context-Sensitive Feedback (Ball-Larus Path Coverage)

**When to use:** Normal edge coverage cannot distinguish two executions traversing the same helper from different callers or taking different branch combinations inside a function — typical in shared decoders, protocol dispatchers, and interpreter helpers. Tracking every calling context naively explodes the coverage map and queue.

1. Build with AFL++ and enable Ball-Larus per-function path coverage (a feature per acyclic path through a function; loop back-edges removed, so loop iteration counts are *not* distinguished).
2. Start at relaxed level 1; scope stricter modes to suspicious parser/state-machine code only — path count grows exponentially.
3. Build the plain edge-coverage binary as a parallel instance for throughput comparison.

```
make clean
export CC=afl-clang-fast
export CXX=afl-clang-fast++
export AFL_LLVM_PATH=1 # 1=relaxed, 2=restricted, 3=strict
./configure
make -j"$(nproc)"
afl-fuzz -i in -o out -- ./target @@
```

### LTO Caller+Path Feedback

**When to use:** A helper is called from many security-relevant sites and you need each function path combined with its immediate call site.

```
make clean
export CC=afl-clang-lto
export CXX=afl-clang-lto++
export AFL_LLVM_LTO_CALLER=1
export AFL_LLVM_LTO_PATH=1
./configure
make -j"$(nproc)"
afl-fuzz -i in -o out -- ./target @@
```

### Campaign Constraints

1. Apply richer feedback conservatively; monitor coverage-map size and queue growth.
2. Use `AFL_LLVM_ALLOWLIST` to restrict path/caller instrumentation when template-heavy libraries or generic utility code dominate the map.
3. Compilation warnings about excessive acyclic paths mean the target needs allowlisting or a less strict level.
4. Caller+path supports only one caller depth — do not stack deeper context tracking on top.
5. Path IDs change across LLVM major versions: keep the toolchain fixed for a campaign and never sync PATH-based corpora across builds assuming stable feature IDs.
6. Combine with CMPLOG: CMPLOG solves *what value passes a guard*; path/caller feedback preserves *which route and branch combination reached it*.

## Stateful Fuzzing: Sequences Are Seeds

**When to use:** Target is a protocol, authenticated workflow, or multi-stage parser where the interesting unit is a message sequence, not a blob. Blindly concatenating the transcript and mutating it makes the fuzzer mutate every step equally, even when only the later message matters.

1. Treat the sequence itself as the seed; use observable state (response codes, protocol states, parser phases, returned object types) as extra feedback.
2. Keep valid prefix messages stable; concentrate mutations on the transition-driving message.
3. Cache identifiers and server-generated values from prior responses when the next step depends on them.
4. Prefer per-message mutation/splicing over mutating the whole serialized transcript as an opaque blob.
5. Use meaningful response codes as a cheap state oracle to prioritize sequences that progress deeper.
6. Expect authenticated bugs, hidden transitions, and "only-after-handshake" parser bugs to remain invisible to file-style fuzzing — order, state, and dependencies must be preserved.

## Multi-Client Driver Fuzzing (Android Binder Model)

**When to use:** High edge coverage still misses IPC-driver bugs because coverage says nothing about object ownership, refcounts, pending messages, cleanup order, or thread interleavings. Reaching both allocation and free paths is not enough — multiple processes must operate on the same kernel object in the required order.

1. Model the protocol, not isolated ioctl buffers: represent a test case as an ordered grammar of client identity + operation + structured arguments.
2. Use protobuf + libprotobuf-mutator with one persistent context-manager client and two ordinary clients; the semantic harness preserves relationships that blind byte mutation destroys.
3. Cache values returned by earlier operations — e.g. `BC_FREE_BUFFER` must reuse a transaction-buffer pointer returned by a previous ioctl.
4. Generate valid default replies so synchronous transactions finish and later operations stay reachable.
5. Reject impossible transitions: self-transactions, multiple pending transactions to the same target.
6. Keep singleton bootstrap state outside the per-input reset — Binder permits only one `BINDER_SET_CONTEXT_MGR` registration per boot, so destroying/recreating that client invalidates later inputs.
7. Lifetime-race template: one client transfers an object, cleanup starts in a thread/process, and the receiving client concurrently releases the transaction buffer. Example bug class: `BINDER_TYPE_WEAK_BINDER` transfer followed by `BINDER_THREAD_EXIT` racing `BC_FREE_BUFFER`, freeing an embedded `binder_work` still used by the exiting thread's cleanup path.
8. Use Linux Kernel Library (LKL) to link the real kernel into a userspace harness, exposing syscalls via `lkl_syscall` — protobuf state, coverage, and KASAN coordinate in one process.
9. LKL normally runs a syscall without another kernel thread interrupting it: insert `schedule()` points around selected lock/unlock and lifetime boundaries and let the harness randomly choose the next client at each yield. Keep these points targeted — each one multiplies the scheduling search space. (This randomized scheduler is not part of the upstream Binder fuzzer.)

### Build And Replay Serialized Regression Seeds

**Preconditions:** pinned compatible libprotobuf-mutator; LKL fuzzing instrumentation and KASAN enabled with `LKL_FUZZING=1`; Binder enabled with `CONFIG_MMU` (`MMU=1`).

```
PROTOBUF_MUTATOR_DIR=/tmp/libprotobuf-mutator \
tools/lkl/scripts/libprotobuf-mutator-build.sh

make -C tools/lkl LKL_FUZZING=1 MMU=1 \
PROTOBUF_MUTATOR_DIR=/tmp/libprotobuf-mutator \
clean-conf fuzzers -j"$(nproc)"
```

Check out a deliberately vulnerable revision or apply the upstream rollback patches, then replay a serialized seed that reproduces the full multi-client state transition without an ad-hoc C proof of concept:

```
tools/lkl/fuzzers/binder/binder-fuzzer \
tools/lkl/fuzzers/binder/seeds/CVE-2023-20938
```

Treat the resulting KASAN use-after-free as confirmation the seed reached the vulnerable lifetime path — it does *not* demonstrate primitives for kernel code execution or privilege escalation.

## Jackalope-Style Server/Worker Diversity

**When to use:** Need to hybridize generative novelty with accumulated coverage — mutate-only campaigns plateau while generative campaigns lose coverage reuse.

1. Start a persistent fuzzing server that holds the shared corpus.
2. Run short-lived workers in a loop: each starts with an empty corpus, syncs after T seconds, fuzzes for another T seconds against the combined corpus, syncs again, then exits.
3. Repeat generations — each generation contributes fresh structures while reusing accumulated coverage.

Server:

```
/path/to/fuzzer -start_server 127.0.0.1:8337 -out serverout
```

Worker loop (Jackalope pattern):

```
for i in $(seq 1 100); do
  timeout 30s /path/to/fuzzer -start_server 127.0.0.1:8337 -out serverout
done
```

Adjust the timeout to the desired T-second sync/work interval; workers that time out mid-run sync their corpus back to the server before exiting.
