# Static Deobfuscation of Node.js/V8 Cached Bytecode

## Scope and preconditions

- Target: V8 "code cache" blobs (`.jsc`, `code cache` from `vm.Script`, Electron `asar` payloads), commonly wrapped by Brotli and produced by `javascript-obfuscator`.
- Required access: read access to the payload file and to the bundled runtime (or its build metadata). No execution of the sample is required.
- Required tooling: `brotli`, `jscd` (fast triage), a **V8 build matching the producer's exact V8 tag** plus a patched `v8dasm` for that tag, `View8` (with the string-printing patch), and `jsc_deobfuscator`.
- Hard precondition: the disassembler must match the producer's V8 version **and** flags (pointer compression, read-only snapshot). A version-hash match alone does not guarantee correct decoding.

---

## 1. Identify the wrapping and the producer V8 version

**When to use:** always, before any disassembly. Every `.jsc` in the wild may have a different outer layer, and a mismatched V8 build produces garbage output or outright rejection.

1. Read the launcher/preload chain first, not the `.jsc` file.
   - Typical shape: `node.exe -r preflight.js app.jsc` → `preflight.js` runs first and may strip a Brotli layer before the main module loads.
   - In the analyzed family, the preload removed the Brotli layer.
2. Enumerate the payload files and the runtime shipped alongside them.
3. Extract the exact V8 generation from the bundled runtime (version string + build metadata), not from the cache.
4. Obtain/build `v8dasm` for that precise V8 tag; apply the required View8 and string-printing patches.
5. Record the producer flags (pointer compression on/off, read-only snapshot present) — the disassembler must match.

```bash
# launcher discovery
strings -a preflight.js | head -50
ls -la *.jsc

# runtime version discovery
node -p "process.versions.v8"        # from a trusted local node
strings -a node.exe | grep -m1 -oE 'v8:[0-9]+\.[0-9]+\.[0-9]+'
```

---

## 2. Unpack outer layers

**When to use:** the cache is Brotli-compressed (common when the loader uses `zlib.brotliDecompressSync` / `require('zlib')` Brotli paths) or otherwise framed.

1. Confirm the compression by magic bytes before decompressing (Brotli has no magic; a failed decode of the raw file is itself a signal).
2. Decompress to a new file; keep the original untouched for hashing.
3. Repeat while the output is still a recognised cache.

```bash
brotli -d app.jsc -o app.decompressed.jsc
```

---

## 3. Triage the cache without building V8 (jscd)

**When to use:** first pass over an unknown cache. Use it to check version-table support, enumerate constants/functions, and prioritise targets — before investing in a matching V8 build.

1. Run `info` to confirm the cache header and whether the tool's version tables support this file.
2. Enumerate strings and functions for triage.
3. Optionally disassemble: `jscd disasm` emits a **View8-compatible listing**, so it can be fed directly into the View8 pipeline in step 4.
4. Read strings next to the function tree to locate decoder calls and likely entry points.
5. If `jscd` rejects the version or emits read-only-heap placeholders → stop, do not guess property names; go to a matching V8 build or supply a name map produced by that same build.

```bash
jscd info app.jsc
jscd strings app.jsc > app.strings.txt
jscd functions app.jsc > app.functions.txt
jscd disasm app.jsc > app.jsc.disasm.txt
```

Caveat: `jscd`'s JavaScript-ish output is **approximate reconstruction**, not the original source.

---

## 4. Disassemble with a matching V8 build (v8dasm)

**When to use:** the cache is real bytecode (not a heuristic dump) and you have the exact V8 tag available.

1. Build/locate `v8dasm` for the producer's V8 tag, with the View8 + string-printing patches applied.
2. Point it at the decompressed cache; capture the full listing.

```bash
/path/to/matching-v8dasm app.decompressed.jsc > app.jsc.disasm.txt
```

---

## 5. Lift to the View8 intermediate model

**When to use:** after you have a View8-compatible listing (from `v8dasm` or `jscd disasm`).

1. Normalise so generated functions get **stable identifiers across runs** (`--normalize`).
2. Export both a human-readable text dump and the **serialized object graph**; the serialized form is what independent passes need, because it preserves function/declarer/scope/metadata relationships.
3. Treat the output as IR, not runnable or reconstructed JavaScript.

```bash
mkdir -p decompiled deobfuscated

python3 View8/view8.py --input_format disassembled \
  --inp app.jsc.disasm.txt --normalize \
  --out decompiled/app.dec.txt \
  --export_format decompiled serialized

python3 deobf_all.py --inp decompiled/app.dec.pkl \
  --out deobfuscated/app.deobf.txt \
  --export_format decompiled serialized
```

---

## 6. Read View8 pseudocode as an IR

**When to use:** every time you interpret a function body.

| Element | Meaning |
|---|---|
| `func_<name>_0x<address>` | Generated function identifier (stable under `--normalize`) |
| `a0 ... aN` | Function arguments |
| `r0 ... rN` | Virtual registers |
| `ACCU` | V8 accumulator |
| `start` | Root declarer of the tree |
| `Scope[...]` | Value captured from an enclosing scope |
| `globals` / dictionaries | Shared or indirectly-held values |

1. Do **not** parse the listing as JavaScript.
2. Account for View8's negated-condition notation: `!r6 === "0"` means the negation applies to the whole comparison, i.e. `r6 !== "0"`.
3. Rebuild branches from that reading, not from JS operator precedence.

---

## 7. Dependency-aware transformation order

**When to use:** the core deobfuscation pass. Order matters — each stage must expose the inputs the next stage needs.

1. Walk the declarer hierarchy; propagate values from globals, registers, dictionaries and `Scope[...]` references.
2. Recover string-decoder arguments; replace encrypted calls with plaintext.
3. Fold adjacent string chunks — the resulting property names and dispatcher-order strings unlock later passes.
4. Unflatten control flow; inline call proxies and atomic-operation wrappers; resolve dictionary-held function references.
5. Propagate **again** — each resolved string, key or proxy can expose another layer of indirection.
6. Repeat until the output stabilises (fixpoint).
7. Only after all call sites are resolved: collapse one-shot initialisation thunks and delete dead helpers.

---

## 8. Recover a shifted RC4 string array as a black box

**When to use:** the payload uses the `javascript-obfuscator` string-array layout: Base64-encoded RC4 chunks in one array, with decoder wrappers supplying a numeric offset and a short key (sometimes in reversed argument order) plus ±constants from closure scopes. Use this when the root decoder is too heavily obfuscated to reconstruct directly.

1. Collect observed `(numeric_argument, rc4_key)` pairs from decoder call sites.
2. For each candidate shift in `0 .. N-1`, compute the index, RC4-decrypt the Base64-decoded chunk, and keep the shift only if the plaintext passes encoding/printability checks.
3. Intersect candidate sets across observations.
4. Accept a shift only if it is **unique** and yields plausible text for **at least three distinct observations**. A single printable decryption is not proof — wrong ciphertext can look printable by chance.
5. Traverse the wrapper/declarer graph, accumulating every addition/subtraction and recording whether the numeric argument comes first or second (reversed order changes the sign application).
6. Cache this metadata per sample; replace decoder calls with plaintext; concatenate adjacent plaintext chunks; export the string table separately for triage.

```text
for each observed (numeric_argument, rc4_key):
    candidates = {}
    for shift in 0 .. N-1:
        index = apply_observed_sign(numeric_argument, shift)
        plaintext = RC4(Base64Decode(chunks[index]), rc4_key)
        if plaintext passes encoding/printability checks:
            candidates.add(shift)
    root_shift = intersection(candidate_sets)
```

---

## 9. Unflatten dispatcher control flow without changing semantics

**When to use:** control flow driven by an order string (e.g. `3|2|1|0|4`) with one comparison per state block.

1. Decode the order string (via stage 8 or stage 7).
2. Map each state comparison to its block body.
3. Translate View8's negated-condition notation when rewriting the branch.
4. Emit blocks in **dispatcher order**.
5. Handle nested `continue`: it usually means "jump back to the dispatcher", not fall-through.
6. When removing the dispatcher loop:
   - delete the `continue`;
   - move the statements that originally followed its enclosing `if` into a generated `else` branch;
   - merely deleting the dispatcher changes behaviour.

---

## 10. Inline proxies, operation wrappers and lazy thunks

**When to use:** after strings are decrypted enough to resolve the wrapper references.

1. Normalise forwarding helpers (`return a0(a1, a2)`) before substituting call sites with direct calls.
2. Treat wrappers for subtraction, division, comparison, membership tests and invocation the same way.
3. Because a helper reference may itself sit behind a decrypted dictionary key or a closure value, run string/structure propagation **before and after** each inlining round.
4. Recognise one-shot closures: a closure invokes a stored function once, clears the reference, caches the result and returns the cache afterwards.
5. Collapsing such a thunk at its initialisation site exposes the underlying dispatcher/capability function — but **annotate** that the original semantics were one-shot-and-cached, not a fresh invocation per call.

---

## 11. Electron payloads

**When to use:** the cache ships inside an Electron app rather than a bare Node package.

1. Extract the ASAR.
2. Inspect the `main` and `preload` entry points for cache loaders and wrapper layers.
3. Do **not** assume the Electron and Node caches share layout: Electron and Node caches can differ in snapshot and pointer-compression layout even with identical V8 version strings — re-verify the producer flags per target.

```bash
npx asar extract app.asar app_extracted
```

---

## 12. Validation, hazards and stop conditions

| Item | Rule |
|---|---|
| Pickle safety | Python `pickle` loading executes code. Load only `.pkl` files produced locally by your own trusted View8 run; never load a sample-supplied pickle. |
| Missing body | A missing function body does **not** prove the source lacked it — V8 serializes lazy functions as metadata until first compile. Mark such functions **unresolved** during static triage. |
| Pattern passes | Not a general JavaScript decompiler. Preserve unresolved expressions; manually inspect ambiguous dispatcher variants instead of forcing a rewrite. |
| LLM function names | Navigation hints only, never evidence. If used, process dependencies leaf-first and verify every label against body, arguments, strings, data flow, APIs and side effects. |
| Version hash | An identification hint, not proof the standalone disassembler has the producer's flags or read-only snapshot. |
| Output fidelity | View8 text output is for inspection; it is not reconstructed, runnable JavaScript. |

Stop and escalate to a matching V8 build when:

- `jscd` rejects the version hash;
- the listing contains read-only-heap placeholders instead of values;
- string constants decrypt to plausible-but-wrong text (indicator of flag/snapshot mismatch, not a wrong shift guess).
