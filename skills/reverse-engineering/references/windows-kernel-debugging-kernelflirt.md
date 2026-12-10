# Windows Kernel Debugging with KernelFlirt — Field Playbook

## Lab prerequisites and toolchain

**When to use:** You need controlled, repeatable inspection of a Windows x64 user-mode target or an already-loaded kernel driver in a disposable VM, and you have the KernelFlirt driver/relay/console binaries available.

Requirements before anything else works:

| Item | Requirement |
|---|---|
| OS | Windows 10/11 x64 (guest), Windows 10/11 x64 (host for the UI) |
| Toolchain | Visual Studio 2022 with C++ workload, WDK 10.0.26100.0 or newer, .NET 9 |
| Privileges | Admin in the guest (driver load + SCM control), test-signing mode enabled in the guest |
| Network | Host-only / isolated segment for guest TCP 31337; no route from untrusted networks |
| Key safety | Snapshot the VM before every session; the driver installs an inline KdpStub/KdTrap hook on the kernel debug path |

Build the driver and relay from source with the stated toolchain. Treat the driver as test-signed code — it never leaves the isolated segment.

## Bringing up the driver, relay, and console

**When to use:** The guest is booted, the target binary or SYS file is staged, and you need the debugging channel live.

1. In the guest, load the driver and confirm the service state.
2. Start the relay so the host can reach the IOCTL channel.
3. On the host, launch the UI and point it at the relay endpoint.

```
:: VM
KfLoader.exe load
KfLoader.exe status
KfRelay.exe

:: Host
KernelFlirt.exe
:: Connect ->
```

4. When the session ends, unload the driver rather than leaving it resident.

```
:: VM
KfLoader.exe unload
```

## Selecting a console transport**When to use:** You want to drive the target from a scriptable REPL instead of the WPF UI, or you are debugging locally with no second machine.

1. Start an interactive REPL with no transport bound.
2. Use direct local device access when the console runs on the same machine as the driver.
3. Use relay access for a separate host against the guest.
4. Append `:31337` only when the relay listens on a non-default port.

```
KfConsole.exe
KfConsole.exe local
KfConsole.exe 10.100.102.6
KfConsole.exe 10.100.102.6:31337
```

Only the relay transport implements the deterministic open workflow below; local mode lacks relay-side entry patching, so start the process by hand and `attach <pid>` instead.

## Baseline console session

**When to use:** You have a live connection and want to confirm end-to-end control before deeper work.

```
connect 10.100.102.6:31337
open C:\Temp\target.exe
bp ntdll!NtCreateFile if rcx != 0
g
u rip 8
dq rsp 8
r
detach
```

## Address expressions and symbol resolution

**When to use:** You need to move around the target without recomputing absolute addresses by hand.

1. Treat every address argument as an expression, not a literal string.
2. Bare numbers are hexadecimal.
3. Build expressions from registers, arithmetic, and dereferences (`[rsp]`).
4. Resolve named symbols with `module!Function` once modules are enumerated.
5. Only place symbol breakpoints after `open` or `attach` has enumerated modules and pulled their PDBs.

## Deterministic entry-point trapping with EB FE

**When to use:** You need to stop the target exactly at its first instruction, or you must observe an early loader path before normal debugger setup completes. The relay implements this; local mode does not.

1. Create the target process suspended and resolve the mapped image's real entry point.
2. Save the original bytes that occupy the entry point.
3. Overwrite those bytes with the two-byte self-loop `EB FE` (a jump back to itself), so execution traps in place instead of depending on a user-mode debug exception being delivered.
4. Resume the entry thread.
5. Poll the thread instruction pointers until one reaches the patched address.
6. Suspend the target and restore the exact original bytes before resuming normal analysis.

Failure mode to plan for: if the relay or console dies before step 6, the target spins forever on the self-loop. Keep the console alive until restoration is confirmed, and use a VM snapshot so you can roll back.

## Choosing a breakpoint primitive

**When to use:** Packed or self-modifying code overwrites your breakpoint byte, a code page is read-only, or the target integrity-checks its `.text` section.

| Primitive | Command | Mechanism | Prefer when |
|---|---|---|---|
| Software | `bp` | MDL-backed INT3, RX `.text` instrumentation | Default; fast, unlimited count |
| Conditional software | `bp if` | Evaluated every hit, resumes silently when false | You only want to react to a specific argument/state |
| Hardware execute | `ba e1` | Occupies one of DR0–DR3, no code byte changed | Code integrity-checks the INT3 byte |
| Hardware data | `ba w4` / `ba r8` | Watches 1/2/4/8-byte writes or read/writes | Taint a value in memory instead of code |
| Guard page | `bm [size]` | PAGE_GUARD on a memory range | You need a range, not a single address, and can tolerate extra triggers |
| Temporary | `g`, `p`, `o` | Run-to-address, step-over, step-out helper breakpoints | Short-lived, single-use stops |

Selection notes:

1. Hardware registers are a fixed, small pool — reserve them for cases where code bytes cannot be touched.
2. Guard pages cover a wide range but also fire on unrelated accesses to the same page; expect noisy hits.
3. `ba` data watches support 1, 2, 4, and 8 byte widths.

## Listing and clearing breakpoints

**When to use:** You need to know what is armed, or you need to tear down breakpoints before changing primitives.

1. Run `bl` to enumerate; it labels each entry as software, hardware, memory, or temporary.
2. Remove one by address, by handle, or wholesale with `bc <address|handle|all>`.
3. Clear stale breakpoints before re-arming the same location with a different primitive, otherwise the old entry keeps firing.

## Native x64 stepping versus WoW64 stepping

**When to use:** You need single-instruction granularity and the target is either a native x64 process or a 32-bit process running under WoW64.

Native x64:

1. Single-step is driven by the processor trap flag via the single-step IOCTL.
2. Step Over decodes the current instruction and sets temporary breakpoints at each possible next address.
3. Step Out pops the return address off the current stack — at a function prologue that stack assumption is wrong, so prefer a breakpoint at a known internal address instead.

WoW64:

1. The KdTrap hook does not intercept 32-bit exceptions the way native exceptions are handled.
2. The debugger instead decodes the instruction, computes the next EIP, writes `EB FE` there, and polls thread instruction pointers.
3. Consequence: run-to-address is unavailable for WoW64 targets.
4. Consequence: a plain `g` blocks the console until a breakpoint fires, and `Ctrl+C` kills the console instead of cancelling the poll — so always arm a reachable breakpoint before running.

## Memory inspection, search, and controlled patching

**When to use:** You need to locate code or data in a module, dump context, read registers, or nudge a single byte to change behaviour.

1. Search accepts byte wildcards (`??`), ASCII, and UTF-16 patterns.
2. Search is capped at a 4 MB range and reports at most 256 matches — narrow the range if you expect more.
3. Dump memory with `d`, read registers with `r`, and write a register with `r <reg>=<expression>`.
4. Patch with `e <address> <bytes>` when a one-byte change is enough; otherwise use `.alloc`/`.protect` for a scratch buffer.

```
s 7ff700000000 100000 48 8b ?? c3
s 7ff700000000 100000 "MZ"
d rip 40
r rax
r rip=module!Function+5
e rip 90 90
```

## Allocating and protecting scratch memory

**When to use:** You need a writable/executable region to stage a payload, shellcode stub, or unpacked code.

1. Allocate a region with `.alloc <size> <rwx>` — the size and protection map to the driver's allocate IOCTL.
2. Narrow the protection once the region is populated: `.protect <size> rx` for code, or `rw` for data.
3. Release it with `.free` when the session ends; leaked regions persist in the guest.

```
.alloc 1000 rwx
.protect 1000 rx
.free
```

## Resolving symbols and PDBs

**When to use:** Breakpoints or memory reads need module-relative symbols and the remote modules do not resolve cleanly.

Resolution path:

1. The debugger reads each remote module's PE debug directory.
2. It extracts the RSDS identifier (GUID + age).
3. It searches for the matching PDB through DbgHelp/SymSrv.
4. It verifies the file actually loaded as a PDB rather than an unrelated match.

Deployment options:

1. Copy private PDBs onto the relay machine alongside the target binary.
2. Or add the PDB directory to `_NT_SYMBOL_PATH` on the host.
3. Re-run module enumeration after placing PDBs so the symbols attach.

## Kernel-backed anti-debug state changes

**When to use:** The target refuses to run or behaves differently because it detects a debugger, and user-mode hiding is insufficient.

Operating rules:

1. Apply exactly one change per iteration.
2. Confirm the target's own check after each change.
3. Revert the matching hook before you end the session — a stale inline hook or a bad structure offset destabilizes the VM.
4. Snapshot before starting; keep the guest isolated and test-signed.

Kernel-backed options:

| Command | Effect |
|---|---|
| `ad clr_debug_port` | Clears `EPROCESS.DebugPort` |
| `ad clr_thread_hide` | Removes `HideFromDebugger` from the target's threads |
| `ad ntqsi on` | Spoofs `NtQuerySystemInformation` class `0x23` (`SystemKernelDebuggerInformation`) |
| `ad spoof on` | Makes user-mode reads of `KUSER_SHARED_DATA.KdDebuggerEnabled` report false while preserving the kernel state the trap mechanism depends on |
| `ad spoof off` | Reverts the `KdDebuggerEnabled` spoof |
| `ad ntqsi off` | Reverts the `NtQuerySystemInformation` spoof |
| `stats` | Shows hook counters plus recorded `KiDebugRoutine`, `KdpStub`, `KdTrap` state |
| `!peb` | Dumps the Process Environment Block |

```
!peb
ad clr_debug_port
ad clr_thread_hide
ad ntqsi on
ad spoof on
stats
ad spoof off
ad ntqsi off
```

Crash sources to watch: stale inline hooks, incorrect structure offsets, and unfinished patch restoration.

## Session teardown

**When to use:** Analysis is complete and you want the VM returned to a clean state.

1. Restore any patched bytes (entry-point `EB FE` in particular).
2. Revert every `ad` hook you enabled.
3. `detach` from the target and close the console.
4. Stop the relay.
5. `KfLoader.exe unload` in the guest.
6. Roll back to the pre-session snapshot if the guest shows instability.

```
KfLoader.exe unload
```
