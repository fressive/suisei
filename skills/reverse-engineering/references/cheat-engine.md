# Cheat Engine Field Playbook

Local, in-process memory inspection and modification of a running target process. All techniques assume a local or lab-authorized target you can attach to.

## Preconditions

| Requirement | Detail |
|---|---|
| Cheat Engine 7.x | 64-bit builds for 64-bit targets; matching architecture for 32-bit targets |
| OS privileges | Elevated rights (admin/root) to `OpenProcess` on protected targets |
| Optional driver | Kernel-mode helper for anti-debug/hardened targets; signed driver required |
| Target attached | `Ctrl+Alt+G` "Attach to process" and confirm the PID matches the intended target |
| Symbols | For module-relative offsets, the module base must be resolvable (Debug > Modules list) |
| Anti-cheat | Commercial anti-cheat may detect the debugger/scan activity; expect process termination |

Confirm attachment before scanning: the process list must show the target's memory column and the status bar must report a successful attach. A failed attach yields a zero-size memory region and empty scan results.

## Choosing the scan type

**When to use:** first decision of every scan — the data type determines which register/memory region matches.

1. Open `Memory Scan > New Scan`.
2. Pick the data type before entering a value.

| Scan type | Use when | Notes |
|---|---|---|
| `Int 4 Bytes` | Health, money, ammo, counters, score | Default; covers the common case |
| `Int 8 Bytes` / `Int 2 Bytes` | Large counters, 16-bit flags | Only if 4-byte scan yields nothing |
| `Float` / `Double` | Damage multipliers, positions, ratios | Order-of-magnitude noise is common |
| `All` | Value not observed as a plain integer | Slow; broadens the candidate set |
| `String` | Names, flags, messages | Select encoding (ASCII/Unicode) |
| `Array of Byte` | Structured blobs, keys, hashes | Hex entry, `??` wildcards allowed |
| `Pointer` | Static base address of the value | Use after you know the module base |
| `Time` | Timestamps, timers | Rarely the direct write target |

3. Enable `Pause the game while scanning` when the target mutates the region too fast for repeated scans.
4. Enter the value and press `Scan`.

Hotkey setup (`Edit > Settings > Hotkeys`) — bind scan-control keys so you can freeze and re-scan without touching the mouse:

| Action | Suggested key |
|---|---|
| Pause game | `Ctrl+Alt+P` |
| Unpause game | `Ctrl+Alt+U` |
| Toggle scan dialog | `Ctrl+Alt+M` |
| Attach to process | `Ctrl+Alt+G` |

## Editing a value

**When to use:** once a scan has isolated the live address.

1. Double-click the result row to open the value editor.
2. Double-click the `Value` cell, type the new value, press `Enter`.
3. Tick the `Active` checkbox in the results list to write the value into the target's memory.
4. Verify in-game; the display updates only when the target re-reads the field.

If the value snaps back, the target re-derives it every frame. Find the writer (below) rather than fighting the game loop.

## Narrowing a scan by known change

**When to use:** you know the current value and can force it to change — the fastest convergence path.

1. `Scan for` the known current value (e.g. `100`), press `Scan`.
2. Expect many hits; this is normal.
3. Change the value in the target (take damage, spend money).
4. Freeze the target (hotkey) to make the new state stable.
5. Switch the scan mode to `Next Scan` and press `Next Scan`.
6. Repeat step 3–5 as many times as needed; each pass removes non-participating addresses.
7. When one row remains, edit it as described above.

Alternate path: instead of `Next Scan`, use `Scan for` the *new* value with `Scan again` — useful when the target writes the value many times per second.

## Narrowing a scan by unknown value, known delta

**When to use:** you can trigger a change but cannot read the current number (hidden HUD, server-authoritative display).

1. `Scan for` with type `Unknown initial value`, press `Scan`.
2. Trigger the change.
3. In `Next Scan` choose the comparison: `Changed`, `Decreased by`, `Increased by`, `Unchanged`, `Decreased by X`, `Increased by X`.
4. For `Decreased by`, enter the exact delta (e.g. `1`).
5. Press `Next Scan`, then repeat 2–4 for further filtering.
6. When a single candidate remains, read its current value and write to it.

## Locating the code that writes the address

**When to use:** you have the address and need the instruction that produced it — required for pointer hunting and for injection.

1. Right-click the result row in the scan results.
2. Choose `Find out what writes to this address` (specific) or `Find out what accesses this address` (reads only; broader, useful for mapping code paths that consume the value).
3. Cheat Engine attaches its debugger and opens an empty hits window.
4. Resume the target and trigger the change **without restarting it**.
5. The window fills with instruction addresses; double-click an entry to open the disassembler at that instruction.
6. Read the registers displayed beside the hit — the bracketed register (e.g. `[edx]`) holds the value that was written.

Use `Find out what accesses` when you only need to know which subsystem reads the value; use `writes` when you need the exact producer.

## Resolving a static (ASLR-stable) pointer

**When to use:** the value's address changes between executions — you need an expression that resolves at runtime.

### Manual chain method

1. Complete the "locating the code that writes" workflow and note the writing instruction.
2. Read the register that supplied the value. If the disassembly shows a memory operand such as `[edx]`, the register holds the *pointer* to your value, not the value itself.
3. Open `Memory Scan > New Scan`, type `4 Bytes` (matching pointer width), and `Scan for` the register's hex value.
4. If several hits appear, prefer the smallest address — static data usually sits at a lower address than heap.
5. Verify the candidate is module-relative: in the results list, add the `Module` / `Relative` columns (`View > Show columns`) and confirm the hit resolves inside the target's main module.
6. `Add Address Manually`. In the new row, tick `Pointer` and enter the module-relative base, e.g. `Tutorial-i386.exe+2426B0`.
7. The `Address` field auto-populates with the dereference expression.
8. Press `OK`; the pointer resolves on the next scan pass.

### Pointer scanner method

1. Right-click the address row > `Pointer scan for this address`.
2. Set `Maximum level` to the number of dereferences (3–5 is typical), `Maximum offset` to the largest plausible displacement, and enable `Only find paths with fixed addresses` for stability.
3. Start `Rescan Memory` and let the scanner converge.
4. Filter results by `Show only pointers that resolve to a module address`.
5. Double-click a result to test resolution; a working pointer shows the live value.
6. Save the working chain with `File > Pointer scan > Save pointer list` or copy the `Pointer` expression.

Reuse across runs in the address table: `Add Address Manually`, tick `Pointer`, and paste the saved expression (e.g. `game.exe+2426B0->offset->offset`).

### Verification of the pointer chain

```
game.exe+2426B0 -> [pointer table entry] -> [value]
```

Restart the target and confirm the resolved value still tracks the field; a chain that resolves once but drifts after a map load indicates an unstable intermediate pointer.

## Code injection

**When to use:** you need to change behaviour, not just a value — e.g. grant a bonus instead of subtracting, or bypass a check.

1. Find the writing instruction (see above) and open the disassembler view (`Show disassembler`).
2. Select the instruction to replace.
3. Press `Ctrl+A` to open Auto Assemble, then `Template > Code Injection`.
4. The template opens with the target address autofilled. Keep the generated structure; only edit the `newmem` body and the `originalcode` section.
5. Write your assembly into the `newmem` block. Omit the original instruction from `originalcode` if it must not execute.
6. Press `Execute`, then `OK` on the allocation prompt.
7. Confirm the jump is in place in the disassembler.

Reference template (adapt registers and the preserved-flag handling to the instruction you replaced):

```
[ENABLE]
alloc(newmem,$1000)
label(originalcode)
label(return)
registersymbol(newmem)
newmem:
  ; your replacement logic here
  ; example intent: add 2 instead of subtracting 1
originalcode:
  ; the replaced instruction(s) that must still execute
  jmp return
return:
[DISABLE]
unregistersymbol(newmem)
dealloc(newmem)
```

Injection checklist:

- Preserve `flags` if the replaced instruction affects condition codes the following code reads.
- Save/restore any register you clobber that the original code expected intact.
- `alloc` size must exceed your code plus any trampoline; use `$1000` as a safe default.
- `jmp return` must be the last thing in `originalcode`; `return:` must be reachable.

## Relocation-safe injection with AOB signatures

**When to use:** a `game.exe+123456` hook breaks under ASLR or after a patch — anchor on surrounding machine code instead of an absolute offset.

1. Identify the instruction bytes to match. Include enough surrounding context to be unique.
2. Wildcard the bytes that move or change: relocated addresses, absolute offsets, jump targets, embedded constants that vary per build.
3. Do **not** wildcard the instruction you intend to overwrite or restore — you must restore exact bytes on disable.
4. Restrict the search to one module with `aobscanmodule` so you do not match an identical sequence in a third-party DLL or the engine's own copy.
5. In Memory View, select the instruction, then `Tools > Auto Assemble > Template > AOB Injection`.
6. Execute the generated script and verify the hook fires.
7. On `[DISABLE]`, confirm every overwritten byte is restored and the allocation is freed.

```
[ENABLE]
aobscanmodule(game.exe,48 8B 05 ?? ?? ?? ?? 48 85 C0 74 ?? 0F 1F 44 00 00,game.exe+2426B0)
alloc(newmem,$1000)
label(code)
label(return)
registersymbol(newmem)
newmem:
  ; replacement logic
  jmp return
code:
  ; original bytes here
  jmp newmem
  return:
[DISABLE]
{ restore every byte overwritten by `jmp newmem` }
dealloc(newmem)
unregistersymbol(newmem)
```

Signature-writing rules:

| Rule | Reason |
|---|---|
| Unique match required | Two matches means the hook lands unpredictably |
| Wildcard only unstable bytes | Keeps the match anchored on stable code |
| Keep the exact `originalcode` bytes | Needed for a byte-accurate restore |
| Never wildcard the overwritten instruction | Restore becomes impossible |
| Prefer `aobscanmodule` over `aobscan` | Avoids matching unrelated modules |

`aobscanmodule` syntax: `aobscanmodule(<module>,<pattern>,<symbol>)`. If the pattern fails to match, the script aborts with a "not found" error — treat that as a signature defect, not a target failure.

## Debugger workflow notes

**When to use:** any time the debugger view is involved in the chain.

1. `Debug > View Dissassembler` for the current code location; `Debug > Show Modules` for base addresses.
2. Step with `F8` (step over), `F7` (step into), `Shift+F8` (step out), `F9` (set/clear breakpoint).
3. Breakpoints on the writing instruction let you inspect the register state at the exact moment of the write.
4. `Debug > Find out what accesses/writes` populates a live hit list; clear it between triggers to isolate one event.
5. Kernel-level breakpoint issues (hardware breakpoints) if the target detects software breakpoints — clear the `int 3` byte before resuming.

## Scripted resolution via the Lua engine

**When to use:** you need repeatable, non-interactive resolution for automation or multi-target sweeps.

```lua
-- Resolve a module-relative pointer and read/write the value
local base = getAddress("game.exe")
local val = readInteger(base + 0x2426B0)
print(string.format("value=%d", val))
writeInteger(base + 0x2426B0, 999)

-- AOB scan restricted to a module
local hits = {}
local r = AOBScan("game.exe", "48 8B 05 ?? ?? ?? ?? 48 85 C0", false)
for i = 0, r.Count - 1 do
  local a = r[i]
  table.insert(hits, string.format("%X", a))
end
r.destroy()
```

Keep Lua resolution inside the target's own address space; a wrong base produces garbage values rather than an error.

## Operational pitfalls

| Symptom | Cause | Fix |
|---|---|---|
| Scan returns nothing | Wrong data type | Retry with `All`, then `Float`/`Double` |
| Value snaps back | Target rewrites the field each frame | Patch the writing instruction, not the value |
| Multiple hits persist | Change not triggered between scans | Freeze the target, then re-scan |
| Pointer resolves once, fails later | Unstable intermediate pointer | Increase chain level; prefer module-relative offsets |
| Hook works then dies | ASLR or patch moved the target | Switch to AOB injection |
| Target crashes on injection | Wrong byte count restored or clobbered register | Restore exact original bytes; save/restore flags |
| Attach denied | Insufficient rights | Elevate; consider kernel helper |
| Process exits on scan | Anti-cheat detection | Attach early, scan in pauses, minimize scan passes |
