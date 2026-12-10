# BlobRunner — Shellcode Loader Field Playbook

## Overview

BlobRunner is a minimal Windows shellcode loader: it allocates RWX memory, copies a raw blob in, prints the base address and entry point, then transfers execution. Use it for position-independent shellcode, decrypted stages dumped from malware, or blobs with no PE header.

Behavior differences matter when scripting:

| Mode | Transfer mechanism | Debugger implication |
|---|---|---|
| x86 build | Direct `jmp` to blob entry | Cannot set a breakpoint before the first instruction; use `--jit` or single-step |
| x64 build | `CreateThread` with `CREATE_SUSPENDED` (`0x4`), then `ResumeThread` | Thread start address is printed — set a breakpoint on it before resuming |

## Preconditions

- Windows host, x86 or x64. Build both if unsure which architecture the blob is.
- MSVC C/C++ toolchain (Visual Studio Developer Command Prompt), or any Windows C compiler that supports `VirtualAlloc`/`CreateThread`.
- Windows SDK headers available (`windows.h`) — required.
- Debugger: x64dbg (recommended for JIT flow), WinDbg, or a TTD-capable setup.
- Blob must be raw bytes (flat file), not a PE.

## Build

**When to use:** you need a loader on a clean analysis host and the original binary's address printing truncates pointers in 64-bit.

Compile from a Visual Studio Developer Command Prompt:

```
cl blobrunner.c
cl /Feblobrunner64.exe /Foblobrunner64.out blobrunner.c
```

Alternative: create a C/C++ project in Visual Studio / VS Code, paste the source, build.

Requirements if you write your own loader:

- Allocate with `VirtualAlloc(NULL, size, 0x3000 /* MEM_COMMIT|MEM_RESERVE */, 0x40 /* PAGE_EXECUTE_READWRITE */)`.
- Copy the file in with `CopyMemory`.
- Print pointers with `%p` — do **not** cast to `int`/`(int)(size_t)` and format with `%08x`/`%016x`; that truncates the high half of a 64-bit pointer and breaks rebasing and breakpoint placement.
- x64: create the thread suspended and print the thread entry address before resuming.
- x86: `__asm jmp shell_entry` after the pause.

## Usage patterns

**When to use:** loading a blob for the first time and controlling where and when execution starts.

Execute from the beginning of the blob:

```
BlobRunner.exe shellcode.bin
```

Start at a known offset inside the blob (e.g. blob begins with a decoder stub and you know the real entry):

```
BlobRunner.exe shellcode.bin --offset 0x100
```

Skip the interactive pause and transfer immediately:

```
BlobRunner.exe shellcode.bin --nopause
```

Trigger an access violation at the first instruction so the JIT debugger catches it:

```
BlobRunner.exe shellcode.bin --jit
```

Flags:

| Flag | Effect |
|---|---|
| `--offset <n>` | Jump entry = base + n (hex accepted) |
| `--nopause` | Do not wait for a keypress before transferring execution |
| `--jit` | Clear EXECUTE on the first byte to raise an access violation at first execution |
| `--debug` | Verbose logging |
| `--version` | Print version and exit |

Captured stdout of interest:

- `[*] |-Base: %p` — allocation base address (rebasing anchor).
- `[*] Thread Entry: %p` — x64 thread start (breakpoint target).
- `[*] Entry: %p` — x86 jump target.

## JIT first-instruction breakpoint (x64dbg)

**When to use:** the blob self-modifies or decrypts on entry, so you cannot single-step from the start; you want the debugger attached before the first instruction executes.

`--jit` removes execute access from the blob's first byte, causing an access violation when the blob starts running. The configured JIT debugger catches it; after the break, restore execute rights and continue.

1. Register x64dbg as the JIT debugger.
2. Enable auto-resume for JIT-raised exceptions.
3. Launch the loader with `--jit`.
4. When the debugger breaks, restore execute rights on the region printed by BlobRunner (use the printed base address).

```
setjit
setjitauto on
BlobRunner.exe shellcode.bin --jit
setpagerights , ExecuteReadWrite
```

Note: `setpagerights` in the last command takes the base address that BlobRunner printed — substitute it before running.

## Pausing and breakpointing the x64 suspended thread

**When to use:** you want a normal breakpoint rather than an exception-based stop.

1. Run without `--nopause` and without `--jit`.
2. Read the printed `Thread Entry` address.
3. Attach/control the debugger, set a breakpoint at that address.
4. Press a key in the BlobRunner console to resume the thread and hit the breakpoint.

x86 equivalent: run without `--nopause`, set a breakpoint at the printed `Entry` address, then press a key to perform the direct jump.

## Time-travel debugging with TTD

**When to use:** the blob decrypts itself, resolves APIs dynamically, or runs several short-lived stages — recording once and replaying is cheaper than live stepping.

1. Record the loader with the blob under TTD (run from an elevated prompt).
2. Note the base address BlobRunner printed.
3. Open the trace in Binary Ninja or WinDbg and rebase the shellcode view to that base address before replaying.

```
TTD.exe .\blobrunner.exe .\shellcode.bin
```

Caveats: recording is invasive — noticeable slowdown and large trace files, so keep the recording window short.

## When the blob needs companion data

**When to use:** the shellcode expects a second blob, a mapped file, or other structured content in memory; BlobRunner deliberately loads one flat file only.

Switch to SCLauncher, which can pause before execution, insert an INT3 breakpoint, load additional content into memory, memory-map that extra content, or wrap the shellcode in a temporary PE.

```
SCLauncher.exe -f=shellcode.bin -pause -d=config.bin -mm
SCLauncher.exe -f=shellcode.bin -pe -64 -ep=0x120
```

| SCLauncher flag | Purpose |
|---|---|
| `-f=<file>` | Shellcode blob |
| `-d=<file>` | Companion data file |
| `-pause` | Stop before execution |
| `-mm` | Memory-map the extra content |
| `-pe` | Wrap shellcode in a temporary PE |
| `-64` | 64-bit mode |
| `-ep=<addr>` | Set the entry point offset |

## Operational checklist

| Step | Action | Success signal |
|---|---|---|
| 1 | Identify blob architecture (x86 vs x64) | Disassembly header / entry heuristic |
| 2 | Build matching BlobRunner (x86 and x64) | `blobrunner.exe`, `blobrunner64.exe` |
| 3 | Run with `--offset` if a decoder stub precedes the entry | `Entry`/`Thread Entry` matches expected RVA |
| 4 | Capture printed base address | `[*] |-Base: 0x...` |
| 5 | Rebase your RE tool view to that base | Symbols/strings resolve |
| 6 | Break before first instruction (suspended thread, or `--jit` + `setpagerights`) | Breakpoint hit at entry |
| 7 | If multi-stage/self-decrypting, record under TTD and replay | Trace shows decrypted stages |
| 8 | If the blob needs extra data, re-run under SCLauncher | Companion data mapped in memory |
