# WinDbg Automation Field Playbook

## Command reference

| Need | Command | Notes |
|---|---|---|
| Run commands at startup | `-c "..."` | Initial debugger break; append `;g` to resume |
| Run commands on 2nd chance | `-c2 "..."` | `-c` is first-chance only |
| Log command window | `-logo <file>` | Classic; writes transcript |
| Skip workspace save | `-Q` | Unattended runs |
| Ignore final breakpoint | `-G` | Session ends when target exits |
| Break on first chance | `sxe <event>` | e.g. `sxe av` |
| Break on second chance | `sxd <event>` | e.g. `sxd av` |
| Ignore both chances | `sxi <event>` | |
| Show active filters | `sx` | Always confirm |
| Set / list / disable / enable BP | `bp` / `bl` / `bd <id>` / `be <id>` | IDs depend on creation order |
| Set BP on all matches | `bm <module>!<symbol>` | Wildcards allowed |
| Resolve module / offset | `lm a <symbol>` / `? <symbol> - <module>` | Verify image path first |
| Iterate tokens | `.foreach (var { cmd }) { ... }` | Whitespace-delimited only |
| Aliases | `as n v` / `al` / `ad n` / `${n}` | Textual, not typed |
| Command file | `$$><file>` | Joins lines into one block |

---

## Unattended session startup

**When to use:** You want a debugger session that runs without a human at the keyboard and records evidence only around an input-driven path instead of stopping on every event.

Preconditions:

- WinDbg Classic (`windbg.exe`) or WinDbgX (`windbgx.exe`); both accept `-c`, but WinDbgX runs its configured **Startup** commands *after* `-c`.
- Appropriate symbols loaded or a symbol server reachable; symbol-less work only yields raw addresses.
- Elevated rights if you intend to debug a protected/elevated target or kernel targets.
- Write access to the log directory.

Actions:

1. Build the command line: `-c "<setup commands>;g"` — `;g` resumes after setup so the target runs unattended.
2. Add `-logo <file>` to capture the command window to a log.
3. Add `-Q` to disable automatic workspace saving (prevents modal prompts in headless runs).
4. Add `-G` to ignore the final breakpoint, so the session terminates when the target exits instead of parking on it.
5. Use `-c2` (not `-c`) whenever the handler must fire on an unhandled/second-chance exception.
6. Keep the same command file usable from `-c` at startup (see **Command files**).

```
windbg.exe -c "sxd av;g" -logo C:\logs\triage.txt C:\path\target.exe
```

---

## Exception filters: first chance vs second chance

**When to use:** You want exception handling to fire only on the failure you care about, without drowning in first-chance noise.

| Filter | Meaning |
|---|---|
| `sxe av` | Break on **first** chance access violation |
| `sxd av` | Break on **second** chance (unhandled) access violation |
| `sxi av` | Ignore both chances |
| `sx` | List active filters (verify after every change) |

Actions:

1. Decide the target event: `av` (access violation), `ld` (module load), `bp` (breakpoint), plus `sxn`/`sxr`/`sx-` variants for the other Microsoft-defined exception filters.
2. Set the filter explicitly, then confirm with `sx`.
3. Attach the handler with `-c` for first chance, `-c2` for second chance. A first-chance `-c` handler does **not** become a second-chance handler merely because the filter is `sxd`.
4. Treat `bp`, `ld`, and `av` as separate lifecycles: do not globally ignore `bp` while relying on debugger breakpoints.

```
sxd -c2 "r;kv;!analyze -v" av
sxe -c "lm" ld
```

- First command: registers, stack trace, and exception analysis **only** for an unhandled access violation.
- Second command: `lm` whenever a module loads.

---

## Gating expensive breakpoints with a controlled trigger

**When to use:** A full-path trace is too slow or perturbs the target; you want cheap control points that arm expensive inspection only on the path of interest.

Preconditions: the target must expose a function that is called immediately before the path of interest and that you can trigger from the script/UI under test.

Actions:

1. Pick the input-controlled trigger function.
2. Install action breakpoints on the allocator, parser, or API calls you want to inspect.
3. Record the breakpoint IDs with `bl` — IDs depend on creation order; **never assume the ID is zero**.
4. Disable an ID with `bd <id>`; re-enable with `be <id>`.
5. Install a trigger breakpoint whose attached command enables the recorded IDs and then resumes with `g`.
6. Add a second trigger to disable them again if the path should fire only once.
7. Wire IDs into the trigger command only after `bl` confirms them.

```
bp "r;g"
bl
bd
bp "be ;g"
```

Extra capabilities and cautions:

- Action-breakpoint commands can print `@$ip` and `%y` (symbolized address), dump selected arguments or memory, then continue.
- If a conditional breakpoint logs only pointers inside a selected range, **first verify the range actually covers the test input** — a wrong condition silently loses evidence.

---

## Locating a trigger using symbols

**When to use:** The implementation module is unknown, or you need to confirm which exact function the test input reaches.

Actions:

1. Search all loaded modules with `x` using a wildcard pattern.
2. Set breakpoints on every match with `bm` and attach a print command; run the trigger and observe which breakpoint fires.
3. Drive the **specific** path — e.g. the source calls `Math.cos(0)` in the renderer under test, not just any browser process.
4. Resolve the containing image with `lm a <symbol>`.
5. Compute the module-relative offset with `? <symbol> - <module>`.
6. Verify the image path before reusing the offset in another process — WinDbg can display the same short module name for an executable and a DLL.
7. Narrow the wildcard breakpoints down to the verified symbol to avoid overhead.

```
x *!*math*cos*
bm *edge*!*math*cos* ".printf \"%y called\n\", @$ip;g"
g
```

---

## Locating a candidate without symbols (trigscan)

**When to use:** No symbols are available and you need to find instruction patterns (FP/SSE/AVX/trigonometric) that correlate with the target behavior.

Preconditions:

- Python 3.9 64-bit on the target host (`py -3.9-64`).
- `frida-tools` installed and usable against the target.
- **No other debugger attached** during the scan.
- Run the scan first, then attach WinDbg to the same process/module and load a manageable breakpoint batch.

Actions:

1. Scan the selected module with default thresholds.
2. Collect the emitted `corelan_trigscan.bps` and the smaller numbered `.bps` files.
3. Attach WinDbg to the same process/module and load only a manageable subset of the generated breakpoints.
4. If a known function was missed, re-run with `--check-offset` to inspect its prologue, density, counts, and indirect calls.
5. Lower thresholds for thin wrappers; a wrapper may have low density and no trig instruction.
6. Use `--min-icall 1` (the actual option name — not `--min-ical`) when searching for wrappers. Direct callees are analyzed; indirect targets cannot be followed reliably.
7. Use smaller `--splitsize` batches when many generated breakpoints slow WinDbg.
8. Do not consider a candidate validated until the intended input actually makes its breakpoint fire.

```
py -3.9-64 corelan_trigscan.py -p msedge.exe -m msedge.dll --min-density 0.5 --min-relevant 50 --min-total 20 --min-trig 1
```

```
py -3.9-64 corelan_trigscan.py -p msedge.exe -m msedge.dll --min-density 0.15 --min-relevant 8 --min-total 45 --check-offset 00e13dc0 --min-icall 1
```

| Option | Effect |
|---|---|
| `--min-density` | Minimum relevant-instruction density |
| `--min-relevant` | Floor on relevant instruction count |
| `--min-total` | Floor on total instruction count |
| `--min-trig` | Requires strong trig-like signals |
| `--min-icall` | Indirect-call threshold for wrapper hunting |
| `--check-offset` | Validate a known module-relative offset |
| `--splitsize` | Batch size for emitted breakpoints |

---

## Small debugger programs

**When to use:** You need conditional logic or iteration inside the debugger instead of a single canned command.

Actions:

1. Use `.if` when the condition is reliable.
2. Use `.foreach` to iterate over whitespace-delimited output.
3. Use `.for` with pseudo-registers to walk memory or structures.
4. Remember `.foreach` does not preserve columns: variable-width `lm` output is a poor input; `lm 1m` yields one module name per token.
5. Log unfiltered data first whenever a guessed condition could hide the failing path.

```
.foreach (mod { lm 1m }) { .echo ${mod} }
r $t0 = 0
.for ( ; @$t0
```

(The `.for` header above is a fragment — complete it with the comparison term and body.)

Aliases:

- `as name value` creates a **textual substitution**, not a typed variable.
- `al` lists aliases, `ad name` deletes one, `${name}` forces an unambiguous expansion.
- Never name an alias `bp`, `x`, or `r` — an alias can shadow a built-in command.
- Use MASM expressions for pointer arithmetic such as `poi(@$t0)`.
- Use `@@c++(...)` to access typed fields when symbols are present, avoiding hard-coded structure offsets.

---

## Command files

**When to use:** A command sequence is too long or too fragile to type at the prompt.

Actions:

1. Put the sequence in a file.
2. Invoke it with `$$><filename` — this joins lines into a single command block and permits a following semicolon-delimited debugger command.
3. Keep every `.if` or `.for` statement on one line; multiline control structures remain fragile.
4. Invoke the same file from `-c` at startup when the logic must run before the target resumes.

```
$$><C:\logs\setup.cmd
```

---

## PyKD scripting

**When to use:** The command language is awkward for typed structure access, memory reads, or parsing debugger output.

Preconditions: PyKD plugin installed in the WinDbg instance; Python bindings matching the debugger architecture.

Actions:

1. Access typed structures via `pykd.typedVar("ntdll!_PEB", pykd.getCurrentProcess())`.
2. Read memory with `pykd.loadBytes(address, size)`.
3. Capture debugger output for parsing via `pykd.dbgCommand("lm")`.
4. Prefer bounded `loadChars` / `loadWChars` over unbounded string reads for possibly unterminated data.
5. If using `pykd.disasm(address).asm(instruction)` to obtain opcodes, **preserve and restore the original memory** — the call writes assembled bytes at that address in the live process.

```
import pykd
peb = pykd.typedVar("ntdll!_PEB", pykd.getCurrentProcess())
data = pykd.loadBytes(addr, 0x20)
out = pykd.dbgCommand("lm")
```
