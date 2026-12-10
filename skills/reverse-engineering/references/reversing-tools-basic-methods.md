## REA managed (PE/CLI) inspection without execution

**When to use:** You have a .NET/.dll/.exe suspect and must triage it before running or fully decompiling.

**Preconditions:** REA installed (`npm install --global rea-agents`); file path absolute.

1. Establish artifact identity before touching any member.
2. Enumerate members and declared native boundaries.
3. Do not treat a P/Invoke declaration as proof that native code ran — a matching native export or function Evidence is required at that boundary.
4. Retain artifact digest, MVID, and unresolved mappings with the result; metadata tokens are not stable across builds, so diff on raw CIL/signature identity and decoded-instruction fingerprints.

```
rea inspect-managed-artifact /absolute/path/Assembly.dll --json
rea inspect-managed-members /absolute/path/Assembly.dll --json
rea inspect-managed-native-boundaries /absolute/path/Assembly.dll --json
```

## REA native analysis (Hopper / Ghidra / IDA)

**When to use:** You need function dossiers, cross-references, and pseudocode from a native binary with an auditable Evidence trail.

**Preconditions:** Node.js 22.x (≥22.19), 24.x (≥ 24.11), or 26+, plus npm; at least one provider configured and working.

1. List providers and pick explicitly if more than one supports the target; do not let a failing provider be silently swapped.
2. Start from a feature string or symbol, follow xrefs to callers, then pull the function dossier.
3. Replace the placeholder address with an address from your own inventory.

```
rea providers --json
rea inspect /absolute/path/to/program --provider ghidra --json
rea search /absolute/path/to/program "search" --provider ghidra --json
rea trace /absolute/path/to/program "search" --provider ghidra --json
rea xrefs /absolute/path/to/program 0x1000 --provider ghidra --json
rea function /absolute/path/to/program 0x1000 --provider ghidra --json
rea decompile /absolute/path/to/program 0x1000 --provider ghidra --json
```

4. For repeatable queries add `--snapshot PATH`; a snapshot is a local cache (artifact bytes + provider + settings + operation + parameters), not a saved provider database.
5. Preserve returned Evidence and explicit unknowns; never present decompiler text as original source.

## Scripted IDA / Ghidra analysis over a local TCP bridge

**When to use:** You have an open GUI analysis database and want to script queries or database edits against it.

**Preconditions:** IDA with `ID_Server.py` imported into IDA's Python CLI, or Ghidra CodeBrowser running `Ghidra_Server.py` from the Script Manager.

1. Start the server inside the already-open GUI instance; note the port it prints. IDA binds `127.0.0.1` from port 5073 upward; the Ghidra script starts at 5093 and tries through 5102, and its Java socket binds the wildcard address, not just loopback — restrict access to the Ghidra listener.
2. Send one newline-terminated command per connection; read the newline-terminated response (normally JSON).
3. Query flow: find an imported API relevant to the input path → `IMPORTXREF` for call sites → `DECOMP_XREF` to batch-decompile callers → `FUNC` / `PCODE` for the selected function.
4. Use addresses from the active database only; an address copied from a differently rebased binary is wrong.
5. Mutations available: `RENAME_FUNC`, `RETYPE`, `SETCONV`, `DEFSTRUCT` / `SETFIELD`, `MAKEFUNC`, `PATCH`. `PATCH` edits the database, not a live process.
6. Neither listener documents authentication. `QUIT` stops either; IDA also exposes `ida_bridge_stop()`.

```
import socket

with socket.create_connection(("127.0.0.1", 5073)) as sock:
    sock.sendall(b"IMPORTXREF memcpy\n")
    print(sock.makefile("r", encoding="utf-8").readline())
```

## .NET decompilers and tooling

**When to use:** Selecting a .NET analysis surface; behavior differs sharply by tool.

| Tool | Use it when | Notes |
|---|---|---|
| dotPeek | Inspect `.dll`, `.winmd`, `.exe`; save output as a `.csproj` | Strong for Xamarin algorithm work |
| .NET Reflector | Need data-flow insight, dependency/assembly mapping, and add-in extensibility | Commercial debugger/source view |
| ILSpy (VS Code extension) | Want decompilation on any OS from the editor | Install via Extensions → "ILSpy" |
| dnSpy / dnSpyEx | You must modify a method and recompile | Right-click → Modify Method |
| REA `inspect-managed-*` | You must not load the assembly at all | Metadata/CIL only, no execution |

1. Prefer dnSpyEx over unmaintained dnSpy.
2. Use REA when execution of the artifact is unacceptable; use a decompiler when you need full control flow.

## Debugging .NET under IIS with dnSpy

**When to use:** You need to debug a .NET web app hosted by IIS and hit breakpoints reliably.

**Preconditions:** dnSpy on the IIS host; admin rights for `iisreset`; the assembly must be loadable as source.

1. Change the assembly's debug attributes, otherwise optimizations are applied and breakpoints may never be hit or variables may not exist. Replace:

```
[assembly: Debuggable(DebuggableAttribute.DebuggingModes.IgnoreSymbolStoreSequencePoints)]
```

with:

```
[assembly: Debuggable(DebuggableAttribute.DebuggingModes.Default |
DebuggableAttribute.DebuggingModes.DisableOptimizations |
DebuggableAttribute.DebuggingModes.IgnoreSymbolStoreSequencePoints |
DebuggableAttribute.DebuggingModes.EnableEditAndContinue)]
```

2. Recompile.
3. Save the module: File → Save module…
4. Restart the app pool:

```
iisreset /noforce
```

5. Debug → Attach to Process… → select `w3wp.exe` → Attach.
6. Debug → Break All, then Debug → Windows → Modules.
7. Select a module → Open All Modules → right-click in Assembly Explorer → Sort Assemblies.

## Writing to a file from injected .NET code

**When to use:** You need a verifiable artifact from a managed payload (e.g., confirming credential handling in a loaded assembly).

```
using System.IO;
path = "C:\\inetpub\\temp\\MyTest2.txt";
File.AppendAllText(path, "Password: " + password + "\n");
```

## DLL entry-point debugging with IDA and WinDbg

**When to use:** You must execute a DLL's exported function and stop at its entry point.

**Preconditions:** 64-bit vs 32-bit target must match the host loader — `C:\Windows\System32\rundll32.exe` for 64-bit, `C:\Windows\SysWOW64\rundll32.exe` for 32-bit.

1. Load the matching `rundll32.exe` into IDA as the debuggee.
2. Select the WinDbg debugger backend.
3. Enable "Suspend on library load/unload".
4. Set the execution parameters to the DLL path plus the function to call.
5. Run: execution stops on each module load; the break lands when `rundll32` loads your DLL.

## DLL entry-point debugging with x64dbg / x32dbg

**When to use:** Same goal as above, but you want the exact DLL entry breakpoint.

1. Load the correct `rundll32.exe`:

```
C:\Windows\System32\rundll32.exe
C:\Windows\SysWOW64\rundll32.exe
```

2. File → Change Command Line → set DLL path and entry function:

```
"C:\Windows\SysWOW64\rundll32.exe" "Z:\shared\Cybercamp\rev2\\14.ridii_2.dll",DLLMain
```

3. Options → Settings → check "DLL Entry".
4. Start execution; the debugger stops at each DLL entry, including your target.
5. Set breakpoints from there. Verify you are in the intended module from the module indicator at the top of the debugger window.

## Shellcode triage and debugging

**When to use:** You have raw shellcode bytes and need to know what it does before or while executing it.

**Preconditions:** Windows host for blobrunner/jmp2it/Cutter; `scdbg.exe` on PATH; CyberChef for static disassembly.

1. Static pass first — disassemble via CyberChef: upload the file as input, recipe `To_Hex('Space',0)` → `Disassemble_x86('32','Full x86 architecture',16,0,true,true)`.
2. BlobRunner: it allocates the shellcode, prints its memory address, and pauses. Attach IDA/x64dbg, set a breakpoint at the printed address, resume.
3. jmp2it: allocates the shellcode and enters an infinite loop. Attach the debugger, resume 2–5 seconds, pause inside the loop, and step to the call that transfers control to the allocation.
4. Cutter (radare2 GUI): "Open File" decompiles raw shellcode correctly; "Open Shellcode" may not. Set a breakpoint at the desired start; emulation then begins from there. Read the stack from the hex dump view.
5. scdbg for API/behavior analysis:

```
scdbg.exe -f shellcode # Get info
scdbg.exe -f shellcode -r #show analysis report at end of run
scdbg.exe -f shellcode -i -r #enable interactive hooks (file and network) and show analysis report at end of run
scdbg.exe -f shellcode -d #Dump decoded shellcode
scdbg.exe -f shellcode /findsc #Find offset where starts
scdbg.exe -f shellcode /foff 0x0000004D #Start the executing in that offset
```

6. Use the scdbg "Create Dump" option to capture the in-memory (possibly self-decoding) shellcode; use the start offset to begin execution at a specific point.

## Mixed Boolean-Arithmetic (MBA) deobfuscation

**When to use:** A decoder expression mixes arithmetic and bitwise ops so a simple expression (`x + y`) hides behind MBA.

**Preconditions:** Know the exact bit-width (8/16/32/64) of the lifted expression; keep it fixed. Generic algebra tools that ignore bit-width will produce wrong results because the identities hold only under fixed-width modular arithmetic.

**Identity that motivates the technique:**

```
(x ^ y) + 2 * (x & y) == x + y
```

1. Classify before simplifying: **Linear** (weighted sums of bitwise atoms), **Semilinear** (linear plus constant masks such as `x & 0xFF`), **Polynomial** (products appear), **Mixed** (products and bitwise logic interleaved, often with repeated subexpressions).
2. Run CoBRA with explicit width and, where possible, a proof:

```
# Recover arithmetic from a logic-heavy MBA
cobra-cli --mba "(x&y)+(x|y)"
# x + y

# Preserve fixed-width wraparound semantics
cobra-cli --mba "(x&0xFF)+(x&0xFF00)" --bitwidth 16
# x

# Ask CoBRA to prove the rewrite with Z3
cobra-cli --mba "(a^b)+(a&b)+(a&b)" --verify
```

3. CoBRA routes by class: linear expressions are evaluated on Boolean inputs, given a signature, then raced through pattern matching, ANF conversion, and coefficient interpolation; semilinear expressions are rebuilt with bit-partitioned reconstruction; polynomial/mixed expressions are decomposed into cores with repeated subexpressions lifted into temporaries.
4. Mixed identity worth trying:

```
(x & y) * (x | y) + (x & ~y) * (~x & y)
```

which collapses to:

```
x * y
```

5. Run CoBRA on lifted IR or decompiler output after isolating the exact computation.
6. Unsupported carry-sensitive mixed-domain residuals are a signal to keep the original expression and reason about the carry path manually.
7. Optional LLVM plugin `libCobraPass.so` normalizes MBA-heavy LLVM IR before later analysis passes.

## Proving a disguised constant byte

**When to use:** A byte expression appears input-dependent but may cancel its input entirely.

1. Extract the tables.
2. Evaluate the expression over the complete 8-bit domain; a singleton output set proves the byte is constant without recovering the surrounding state machine.

```
def mba(a, b, c, d, e, x):
    return ((((a | (~x & 0xff)) & c) +
            ((x | b) & d)) ^ e) & 0xff

decoded = bytearray()
for row in zip(A, B, C, D, E):
    outputs = {mba(*row, x) for x in range(256)}
    if len(outputs) != 1:
        raise ValueError("expression depends on x")
    decoded.append(outputs.pop())
print(decoded)
```

3. Keep the final mask — the original addition has byte-width wraparound.
4. For wider domains, ask an SMT solver whether `f(x1) != f(x2)` is satisfiable for two same-width symbolic inputs: `unsat` proves invariance; `sat` yields a counterexample and the input cannot be discarded.

## Bypassing control-flow flattening with a narrow execution slice

**When to use:** Flattened dispatchers, opaque predicates, or MBA-heavy code make full CFG recovery unnecessary when only one output matters.

1. Inventory executable and data sections, relocations, and cross-references. Dump candidate tables from `.rodata` preserving byte order and element width.
2. Identify the last routine that writes the plaintext/output buffer. Record its inputs, referenced tables, imported calls, and required global state.
3. Lift only those operations into a fixed-width Python model.
4. If the slice still depends on too much state, invoke the routine under Unicorn, QEMU, or a debugger and hook irrelevant imports instead of emulating the whole program.
5. Validate the extractor really derives its output from the supplied binary: remove silent fallbacks, search it for embedded answers, and run it against unseen builds with changed strings, keys, identifiers, layouts, and obfuscation seeds.
6. First-pass commands:

```
readelf -SW target
objdump -s -j .rodata target > rodata.txt
objdump -d target | rg 'adrp|add|ldr|str'
```

## Detecting environment-bound decoding

**When to use:** Emulation yields plausible but false plaintext; the decoder may be sensor-bound rather than anti-debug-branching.

1. Trace data dependencies from environment probes into decoder state — a sensor result can be mixed into a key bit, an opaque-predicate constant, or flattened-dispatcher state.
2. Compare the same slice on the authentic device versus the emulator.
3. Test how forcing each sensor result changes the final buffer. Patching only visible failure branches is insufficient.

## Recovering XOR-state control-flow flattening

**When to use:** An OLLVM-style flattener keeps the current block state in two 64-bit registers reconstructed with XOR at the dispatcher; each block writes the next-state pair and jumps back. Conditional blocks use `CMOVcc` to replace one half of the pair from CPU flags, so following only visible branch instructions misses one successor.

1. Identify the dispatcher comparison tree and the two state registers.
2. Map each compared XOR state to its target block.
3. Trace reaching writes to the register pair in each original block; for conditional writes include the flag-setting instruction and both `CMOVcc` outcomes.
4. Rewrite each block's dispatcher exit to its resolved direct successor or conditional branch; the dispatcher then becomes unreachable without patching the binary.
5. Full-CFG method; prefer the narrow execution slice when only one decoder matters.
6. Automated variant — DispatchThis (Binary Ninja): copy `plugins/DispatchThis` into the Binary Ninja user plugin directory and restart. On the function open Function Settings and select `OLLLVM_XOR_64`; if analysis does not start, use Analysis → Reanalyze All Functions. It rewrites MLIL control-flow edges, not file bytes, and needs neither Z3 nor an indirect-jump resolver. Exercised on Binary Ninja 5.3.9757+. It does not remove dead per-block state writes — do not mistake those for live transitions.

## Movfuscator

**When to use:** Target is mov-based (movfuscator) — operations replaced by `mov` sequences with signal/exception-driven control flow.

**Preconditions:** Supported binaries only; demovfuscator requires `libcapstone-dev`, `libz3-dev`, and Keystone.

```
apt-get install libcapstone-dev
apt-get install libz3-dev
```

```
apt-get install cmake; mkdir build; cd build; ../make-share.sh; make install
```

1. Run demovfuscator on the supported binary.
2. If the movfuscator blocks your specific goal, a published movfuscator crackme walkthrough is available as a fallback path.

## Recovering Rust strings from ELF firmware

**When to use:** Rust ELF binaries where strings are not referenced by NUL-terminated C pointers, so Ghidra merges strings or drops xrefs.

**Preconditions:** Rust builds typically store a pointer/length tuple in `.data.rel.ro`:

```
[8-byte little-endian pointer][8-byte little-endian length]
```

1. Get section virtual addresses and sizes:

```
readelf -S
objdump -h
```

2. Enumerate `.data.rel.ro` one word at a time.
3. Treat any value inside the `.rodata` address range as a candidate string pointer; treat the next word as the candidate length.
4. Apply sanity filters (e.g. length 4–100 bytes).
5. Read exactly `length` bytes from `.rodata` — do not scan to `0x00`.

```
for off in range(0, len(data_rel_ro), 8):
    ptr = u64(data_rel_ro[off:off+8])
    length = u64(data_rel_ro[off+8:off+16])
    if rodata_start <= ptr < rodata_end and 4 <= length <= 100:
        offset = ptr - rodata_vaddr
        s = data[offset:offset + length]
        print(ptr, length, s)
```

6. If Ghidra missed the strings, run a script/plugin applying the same heuristic and create string data at the referenced `.rodata` offsets; adapt the published `rust-strings` / `RustStrings.py` tools for other word sizes, endianness, and section layouts.
7. Recovered strings usually expose HTTP routes, RPC names, log messages, assertions, filenames, config keys, command handlers, and auth logic.

## Delphi binaries

**When to use:** Target is Delphi-compiled.

1. Use IDR for Delphi analysis: `https://github.com/crypto2011/IDR`.
2. For IDA, load the plugin `https://github.com/Coldzer0/IDA-For-Delphi` via Alt+F7 and select the plugin file.
3. Start debugging, then press Start (F9) again; a breakpoint hits at the beginning of the real code because the plugin resolves function names dynamically at startup.
4. Trigger a GUI action; the debugger stops in the invoked handler.

## Go binaries — symbol and structure recovery

**When to use:** Go target, possibly stripped, obfuscated with Garble, or with runtime metadata unparsed by your disassembler.

**Preconditions:** GoReSym/GoResolver binaries; GoResolver runs in a Python 3.9+ venv.

1. Add Go runtime structures and better function names in IDA with IDAGolangHelper: load its Python plugin via Alt+F7. The plugin resolves function names.

```
GoReSym.exe -t -d -p /path/to/sample.exe > goresym.json
```

2. Recover metadata without the symbol table: GoReSym parses `pclntab` and `moduledata` using code derived from the Go runtime, recovering function boundaries, names, source paths, types, and build details.
3. Garble case: structures stay usable while names are hashed. The obfuscated package token stays consistent across functions of that package — group functions by the repeated token, infer one package from its callees/strings/APIs, and propagate the label to the whole group.

## Go — resolving Garble names with GoResolver

**When to use:** You need real function names for a Garble-obfuscated Go binary.

1. Identify the compiler version: check `BuildInfo` and embedded version strings; if stripped, compare parts of the bundled Go runtime against versioned reference runtimes (~2% of the runtime distinguished major versions in practice — an optimization, not a threshold).
2. Build matching references: clean binaries for the identified Go version, target architecture, and likely libraries.
3. Compare functions: GoGrapher matches function CFGs using weighted basic-block similarity and emits normalized scores 0.0–1.0. High-confidence matches map randomized functions to clean implementations; weaker matches only identify a package or module.
4. Validate proposed names against call relationships, constants, strings, and side effects, then import the JSON report via the GoResolver plugin for IDA or Ghidra.

```
python3 -m venv goresolver-env
source goresolver-env/bin/activate
pip install goresolver

# Automatic Go-version detection and reference selection
goresolver resolve -o report.json /path/to/sample.exe

# Override the version/libraries and confidence threshold when known
goresolver resolve -v go1.23.4 -l os/exec net/http \
-t 0.9 -o report.json /path/to/sample.exe
```

5. Default significant-match threshold is 0.9. `--extract` and `--graph` isolate either stage; default runs both because runtime-metadata and CFG evidence complement each other.
6. CFG scores are heuristic — inlining, build flags, architecture, and library versions change graph shape. Preserve unresolved functions rather than forcing low-confidence names.

## Go — string table extraction

**When to use:** You need to enumerate Go string literals and map them to referencing functions.

1. Facts: string bytes from every linked package sit in one contiguous table; entries are not NUL-terminated; runtime structures do not expose table base or size; the compiler orders entries by length then alphabetically across OS and architecture.
2. Let IDA/Ghidra auto-analysis finish first — the plugin depends on data-segment cross-references.
3. Default anchor is the runtime string `entersyscall`; the plugin scans in either direction, defines recovered strings in the database, and exports a JSON mapping of strings to referencing functions.
4. Filter the report by the package of the referencing function to separate application/malware code from library noise.
5. Limit: literals destroyed by obfuscation (e.g. Garble's `-literals`) cannot be recovered.

## Go — runtime type recovery

**When to use:** Build info stripped, or instructions load seemingly arbitrary data addresses whose regions are untyped.

1. Extract symbols and parse runtime types with GoResolver:

```
pip install goresolver
goresolver resolve -x -y -o report.json sample_bin.exe
```

2. `-y` / `--types` enables type parsing. Omitting `-y` leaves the RTTI address and recovered-types members null.
3. Import the report with the GoResolver IDA Pro or Ghidra plugin to define recovered types and apply their references.
4. Supported formats: PE, ELF, Mach-O on x86, AMD64, ARM, ARM64 — so the same workflow applies on Windows, Linux, and macOS.

## Compiled Python binaries

**When to use:** Target is a PyInstaller/frozen `.exe` or ELF built from Python.

1. Extract the embedded `.pyc` from the executable or ELF.
2. Decompile the `.pyc` to source (e.g. `uncompyle6` / `decompyle3` for the matching bytecode version; `pycdc` for modern versions).
3. Verify the bytecode magic against your decompiler's supported versions before decoding.

## Java decompilation

**When to use:** Target is a JAR or Java-based loader.

1. `jadx` for bulk GUI/CLI decompilation: `https://github.com/skylot/jadx`.
2. `jd-gui` release builds: `https://github.com/java-decompiler/jd-gui/releases`.
3. Use jadx for navigation and strings; use JD-GUI when you want a lighter single-file view.

## Wasm analysis

**When to use:** Target is a `.wasm` module or you need to build one.

1. Binary → clear text:

```
https://webassembly.github.io/wabt/demo/wasm2wat/index.html
```

2. Clear text → binary:

```
https://webassembly.github.io/wabt/demo/wat2wasm/
```

3. Alternative decompilers: web-wasmdec, `https://github.com/wwwg/wasmdec`, and JEB demo (`https://www.pnfsoftware.com/jeb/demo`).

## Godot PCK decryption and project recovery

**When to use:** Target is a distributed Godot game and you need its assets or scripts.

**Preconditions:** Godot 4.x PCK formats v2–v4. v1 headers are detected but need a supplied key.

1. Locate the pack: standalone `.pck`, appended/embedded in an executable, or in an APK's `assets` directory.
2. `gore` inspects and extracts; full script/resource reconstruction needs GDRE Tools (`gore setup` installs it, or use `--gdre`).
3. Automatic key recovery requires an **encrypted file table**. If only file contents are encrypted, supply a known key instead. A failed recovery does not prove the pack is unencrypted.
4. Key recovery is not an AES-256 keyspace attack: an encrypted file table exposes the MD5 of its plaintext, plaintext length, IV, and AES-256-CFB ciphertext. `gore` tests 32-byte windows of the game executable and neighboring files as candidate keys, filters candidates by plausible decrypted path length and prefix, then confirms hits by decrypting the whole table and checking its MD5. It scans initialized PE/ELF data sections first and falls back to a whole-file scan; `--scan` adds other candidate files.
5. If no embedded key is found, a small built-in password list is tried; `--wordlist` supplies others. Each password is tested as the engine's password-derived key representation, a zero-padded literal, or a 64-hex-character key. Wordlist hits pass only the path-structure filter — confirm by opening the pack and validating extracted assets.
6. Stage the work:

```
gore info game.exe
gore key game.pck --scan game.exe
gore extract game.pck -o ./raw
gore setup
gore recover game.exe -o ./game_project
```

7. `recover` invokes GDRE to rebuild an openable project; `extract` only unpacks raw files; `key` prints a candidate key for another tool.

## GBA (Game Boy Advance) binaries

**When to use:** Target is a GBA ROM.

1. Emulate/debug with no$gba (debug build — has a debugger UI) or mgba (CLI debugger).
2. Load in Ghidra via `gba-ghidra-loader` or `GhidraGBA`.
3. Map input: no$gba Options → Emulation Setup → Controls. Button values:

```
A = 1
B = 2
SELECT = 4
START = 8
RIGHT = 16
LEFT = 32
UP = 64
DOWN = 128
R = 256
L = 256
```

4. Read the key register at `0x4000130` (`KEYINPUT`).
5. In the input handler, `DAT_030004d8` holds current keys and `DAT_030004da` the last pressed key; the edge test is `(uVar1 & DAT_030004da & ~uVar4) != 0`, where `uVar1` is the currently held key.
6. Branch on the pressed key value: `4` (SELECT) clears the screen; `8` (START) validates the entered code.
7. In the challenge pattern, `DAT_030000d8` accumulates pressed-key values; if it equals `0xf3` the code is accepted, otherwise a counter `DAT_030000d4` is checked and incremented while below 8. So the solution is a combination shorter than 8 presses whose values sum to `0xf3`.

## Office document macro analysis

**When to use:** A suspicious `.doc/.docm/.xlsm` with macros or hidden UI.

1. Extract VBA macros (oletools `olevba`, or unzip the OOXML and read `vbaProject.bin`).
2. Read the junk/decompiler-noised macro code to recover real logic — ignore unused variable assignments and dead branches.
3. Enumerate hidden UserForm controls: they often hold action strings, URLs, or triggers not visible in the UI.
4. Compare form control names/defaults against macro references to find the invoked handler.

## WinDbg user-mode automation

**When to use:** You need repeatable, scripted user-mode debugging instead of manual WinDbg steps.

1. Drive WinDbg from the command line via `-c` command scripts (`.cmdtree`/`.cmd` files), or attach to a running process with `-p<pid>`.
2. Encode the session as a command file (breakpoints, `g`, symbol loads, `!analyze -v` on exception) and re-run it per target.
3. For DLL entry-point workflows see the IDA/WinDbg and x64dbg sections above.

## Windows exception-driven control flow and anti-debugging

**When to use:** The binary's behavior depends on structured exceptions or debugger detection rather than ordinary branches.

1. Set breakpoints on the exception-raising paths (`RaiseException`, `RtlRaiseException`, `ntdll!KiUserExceptionDispatcher`) and on the handler dispatch (`AddVectoredExceptionHandler` / `SetUnhandledExceptionFilter` targets).
2. In WinDbg use `sxe ld`, `sxe av`, `sxe bp` to break on exception events; `.lastevent` shows the last exception.
3. Detect debugger probes (IsDebuggerPresent, NtQueryInformationProcess, RDTSC timing, PEB->BeingDebugged, NtSetInformationThread ThreadHideFromDebugger) and patch or neuter them before trusting any dynamic result.
4. Where an anti-analysis check only mixes a sensor result into decoder state instead of branching, use environment-bound decoding analysis instead of patching visible branches.

## Windows kernel debugging

**When to use:** You need kernel-level visibility (callbacks, drivers, ring-0 persistence).

1. Attach WinDbg to the kernel (or a VM-hosted target) with kernel debugging enabled on the target.
2. Load KernelFlirt to resolve kernel structure offsets and identify tagged kernel objects/structures.
3. Correlate the Flirt-identified kernel symbols with driver objects and callback lists (PsSetCreateProcessNotifyRoutine, ObRegisterCallbacks, minifilter registrations) to spot the persistence mechanism.

## ARM / MIPS / PPC emulation

**When to use:** Target architecture is not your host and you need a quick runtime environment.

1. Use `arm_now` (QEMU-backed) for instant VMs on arm, mips, powerpc, nios2, x86 and others, for reversing, exploit, fuzzing, and programming: `https://github.com/nongiach/arm_now`.
2. Prefer user-mode QEMU for a single binary; use the full VM only when the sample needs a real OS.

## Game / GUI memory value analysis

**When to use:** You need to find and modify live values in a running game (score, health, flags).

1. Cheat Engine: scan for the value, change it, then narrow the scan by repeating the action in-game.
2. PiNCE: GDB front-end focused on games, usable for general reversing.
3. Decompiler Explorer: compare decompiler outputs for small executables across multiple engines.
4. For Unity/Godot asset extraction prefer the Godot PCK workflow above; for native game logic use an REA/IDA provider instead of memory scanning.

## ImGui-based reversing tooling

**When to use:** Target's UI is ImGui-rendered and you need to locate the widget/handler bindings.

1. Use ReverseKit for ImGui reverse work: `https://github.com/zer0condition/ReverseKit`.
2. Locate ImGui strings/marker calls (`ImGui::Begin`, widget labels), map them to the owning function, and hook the handler rather than the widget.

## Static Deobfuscation of Node.js / V8 cached bytecode

**When to use:** Target embeds V8 cached data (`.node` addon, SEA, or a cached-blob snapshot) rather than plain JS source.

1. Locate the V8 cached-data container in the binary (look for the magic header and the `crc32`/`flags` fields preceding the payload).
2. Determine the V8 version the snapshot was produced by — the cached-data format and instruction set are version-specific, so a mismatched decoder yields garbage.
3. Parse the container with a matching V8 `cache-data` reader, then decompile the resulting bytecode with the V8 disassembler (`node --print-bytecode` for matching runtime versions, or the `v8` bytecode printer from the corresponding V8 tree).
4. Rebuild source semantics from the disassembled handlers; use the recovered script's string pool and constant table to identify the payload.

## Virtualized payloads and custom VMs

**When to use:** The binary contains a custom VM/interpreter rather than native logic; a bytecode dispatcher dominates the code.

1. Identify the interpreter loop: the dispatch table, the opcode handlers, and the virtual register file.
2. Dump the dispatch table and derive opcode semantics by tracing one handler at a time with a debugger; record operand widths and stack effects.
3. Lift the bytecode to a readable form: write a translator that maps each opcode to its semantics and emit pseudo-C or an intermediate script.
4. Recover the plaintext generator by following the last writer of the output buffer, then reproduce only that slice (see the narrow execution-slice workflow).
5. Watch for environment-bound decoding inside the VM (sensors mixed into VM state) — a VM that runs fine in an emulator can still emit false plaintext.
]<]minimax[>[</content>]<]minimax[>[</invoke>
]<]minimax[>[</tool_call>
