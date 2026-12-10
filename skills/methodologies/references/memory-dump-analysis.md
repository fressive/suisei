# Memory Dump Analysis — Field Playbook

## Triage: identify what you actually have

**When to use:** first 5 minutes with any dump, before loading any framework.

1. Preserve and fingerprint the artifact.

```bash
sha256sum memory.dmp
ls -l memory.dmp
file memory.dmp
xxd -l 4 memory.dmp | head -1
```

2. Classify by magic and size.

| Magic (first 4 bytes) | Meaning | Tool path |
|---|---|---|
| `4d 44 4d 50` (`MDMP`) | Windows mini dump crash report | Mini dump section below |
| `50 45 00 00` / non-MDMP, large | Raw physical memory image | Volatility |
| `AFF4` | AFF4 container | Volatility 3 (native) |
| `EVF\x09` | E01/EWF (EnCase) | Mount to raw first |
| `HIVE` | Registry hive | `reged`/`reglookup`, not memory |

3. Size heuristics: < 1 KB is a header stub; KB-to-low-MB is almost certainly a mini dump (only stacks, registers, and a module list are captured); anything ≥ 100 MB is a full image worth handing to Volatility.

4. For E01 sets, verify then mount (requires libewf / ewf-tools).

```bash
ewfinfo image.E01
ewfverify image.E01
mkdir -p /mnt/ewf && ewfmount image.E01 /mnt/ewf
```

**Preconditions:** `ewf-mount`/`ewfverify` (libewf-tools) must be installed and you need read access to the E01 set (all segments present).

---

## PCAP-first malware hunt

**When to use:** the traffic capture holds the delivery vector; the memory dump usually holds the resident implant. Hunt the pcap first to learn what to search for in memory.

1. Enumerate protocol conversations and hosts.

```bash
tshark -r file.pcap -q -z conv,tcp
tshark -r file.pcap -Y "http.request" -T fields -e frame.time -e ip.src -e ip.dst -e http.host -e http.request.uri
tshark -r file.pcap -Y "tls.handshake" -T fields -e tls.handshake.extensions_server_name | sort -u
```

2. Export embedded objects.

```bash
mkdir -p http_obj dns_obj
tshark -r file.pcap --export-objects http,http_obj
tshark -r file.pcap --export-objects dns,dns_obj
ls -laR http_obj
```

3. Flag streams carrying an MZ/PE header or a PE trailer (`MZ`, `This program cannot be run in DOS mode`).

```bash
tshark -r file.pcap -Y "tcp contains 4d5a" -T fields -e frame.number -e ip.src -e ip.dst -e tcp.srcport -e tcp.dstport
strings -a file.pcap | grep -i "This program cannot be run in DOS mode"
```

4. Extract the payload from the flagged stream and identify it.

```bash
tshark -r file.pcap -q -z "follow,tcp,ascii,0" > stream.txt
file http_obj/*
sha256sum http_obj/*
yara -r http_obj/ rules.yar
python3 -c "import pefile,sys; p=pefile.PE(sys.argv[1]); print(p.Machine,p.TimeDateStamp,p.sections)" http_obj/evil.bin
```

5. Per-format triage of recovered documents.

```bash
oletools.olevba recovered.doc
pdfid recovered.pdf
strings -a -n 6 recovered.doc | head -50
```

6. If Zeek is available, generate logs for long-term querying.

```bash
zeek -C -r file.pcap
ls logs/
```

**Preconditions:** `tshark` (Wireshark CLI), `zeek` on PATH; `oletools`, `pdfid`, `yara`, `pefile` pip/apt packages for the format-specific steps.

7. Carry every recovered indicator into the memory phase: filenames, mutexes, registry keys, service names, PDB paths, C2 domains, and injected module names become your search terms.

---

## Volatility 3 — Windows triage

**When to use:** full Windows memory image (.raw, .aff4, or E01 mounted to raw).

**Preconditions:** Python 3.8+, `pip install volatility3` (provides `vol`/`vol.py`), and — for most Windows plugins — outbound network access to the symbol server, or a pre-seeded symbol pack at `~/.cache/volatility3/symbols/<isotype>/<symbolpack>`. Symbol tables are matched by exact OS build; if `windows.info` fails you are usually offline or the build is unsupported.

1. Confirm the image loads and pin the build.

```bash
vol -f memory.dmp windows.info
```

2. Process inventory and tree.

```bash
vol -f memory.dmp windows.pslist
vol -f memory.dmp windows.pstree
vol -f memory.dmp windows.cmdline
vol -f memory.dmp windows.envars
vol -f memory.dmp windows.getsids --pid 4242
```

3. Cross-view the process list and hunt injected code.

```bash
vol -f memory.dmp windows.psxview
vol -f memory.dmp windows.malfind
vol -f memory.dmp windows.inject --pid 4242
vol -f memory.dmp windows.vadinfo --pid 4242
vol -f memory.dmp windows.thrdscan --pid 4242
```

4. Scan for known malware signatures and YARA rules.

```bash
vol -f memory.dmp windows.vadyarascan --yara-file rules.yar
vol -f memory.dmp windows.yarascan --yara-file rules.yar
```

5. Offline mode (no symbol server).

```bash
vol -f memory.dmp --offline windows.info
```

**Notes:** `windows.malfind` flags VADs with `PAGE_EXECUTE_READWRITE` — a strong but noisy indicator. `windows.inject` lists threads whose start address is outside any mapped image, a cleaner injection signal.

---

## Volatility 3 — persistence, services, drivers

**When to use:** establishing how the implant survives and what it registered.

```bash
vol -f memory.dmp windows.registry.printkey --key "Software\Microsoft\Windows\CurrentVersion\Run"
vol -f memory.dmp windows.registry.printkey --key "Software\Microsoft\Windows NT\CurrentVersion\Winlogon"
vol -f memory.dmp windows.registry.printkey --key "System\CurrentControlSet\Services"
vol -f memory.dmp windows.registry.hivelist
vol -f memory.dmp windows.svcscan
vol -f memory.dmp windows.driverscan
vol -f memory.dmp windows.lsmod --pid 4242
vol -f memory.dmp windows.modscan --pid 4242
vol -f memory.dmp windows.modules
```

| Signal | Where to look | Interpretation |
|---|---|---|
| `Run` / `RunOnce` value pointing outside `Program Files` | registry printkey | autorun persistence |
| Service with random name, `ImagePath` in `%TEMP%` | `svcscan` | service persistence |
| Driver not in the loaded-module list but present in memory | `lsmod` vs `modscan` | hidden/rootkit driver |
| `Winlogon` shell/userinit override | registry printkey | logon hijack |

---

## Volatility 3 — network state and C2

**When to use:** confirming live C2 and matching it to the pcap.

```bash
vol -f memory.dmp windows.netscan
vol -f memory.dmp windows.netstat
vol -f memory.dmp windows.getsids --pid 4242
vol -f memory.dmp windows.handles --pid 4242
```

Correlate by: remote IP + port matching pcap flows, owning PID matching a suspicious process, and the socket's creation time preceding the first packet.

---

## Volatility 3 — credentials

**When to use:** lateral movement / account takeover evidence.

```bash
vol -f memory.dmp windows.hashdump
vol -f memory.dmp windows.credmap
vol -f memory.dmp windows.vadinfo --pid 4242
```

**Preconditions and limits:** `hashdump` reads cached SAM/registry secrets and generally requires a SYSTEM-level dump (or a live SYSTEM context); NTDS.dit hashes are **not** recoverable from memory on modern systems. Treat missing output as "not extractable", not "no credentials".

---

## Volatility 3 — file carving from memory

**When to use:** recovering a dropped implant, config, or exfiltrated archive without disk access.

```bash
vol -f memory.dmp windows.filescan
vol -f memory.dmp windows.filescan | grep -i "config\|update\|stage\|\\\\Temp\\\\"
vol -f memory.dmp windows.dumpfiles --pid 4242 --virtaddr 0x1a2b3c40
vol -f memory.dmp windows.dumpfiles --pid 4242
```

The `dumpfiles` plugin writes recovered file objects into the working directory (use `--dump-dir` where the installed version supports it). Verify each carve:

```bash
file carved.* ; sha256sum carved.*
yara -r carved.* rules.yar
```

**Preconditions:** file objects may be truncated, fragmentary, or unallocated — always validate by magic bytes and hash before reporting.

---

## Volatility 3 — console, mutex, and lateral-movement artifacts

**When to use:** reconstructing operator actions from the host.

```bash
vol -f memory.dmp windows.consoles --pid 4242
vol -f memory.dmp windows.mutantscan --pid 4242
vol -f memory.dmp windows.shimcachemem --pid 4242
vol -f memory.dmp windows.memmap --pid 4242
vol -f memory.dmp windows.ntobjinfo --pid 4242
```

---

## Volatility 2 fallback

**When to use:** you have a Volatility 2 plugin that has no Volatility 3 equivalent, or the symbol pack only exists for v2.

**Preconditions:** Python 2.7, `git clone https://github.com/volatilityfoundation/volatility`, install the matching framework for the target build.

```bash
python2 vol.py -f memory.dmp imageinfo
python2 vol.py -f memory.dmp --profile=Win7SP1x64 pstree
python2 vol.py -f memory.dmp --profile=Win7SP1x64 malfind
python2 vol.py -f memory.dmp --profile=Win7SP1x64 netscan
python2 vol.py -f memory.dmp --profile=Win7SP1x64 yarascan --yara-file rules.yar
python2 vol.py -f memory.dmp --profile=Win7SP1x64 filescan
python2 vol.py -f memory.dmp --profile=Win7SP1x64 dumpfiles --pid 4242
```

Always read the exact build string from `imageinfo` and use it as `--profile`; mismatched profiles produce silent garbage.

---

## Linux memory analysis

**When to use:** the host is Linux and the dump is a raw/aff4 image of it.

**Preconditions:** matching kernel debug symbols (from the exact distro kernel build, e.g. `/usr/lib/debug/boot/vmlinux-<ver>`) placed in the symbol cache; without them most Linux plugins fail or return empty. Requires `dwarf`/`elf` symbol packages.

```bash
vol -f memory.aff4 linux.pslist
vol -f memory.aff4 linux.pstree
vol -f memory.aff4 linux.psxview
vol -f memory.aff4 linux.bash
vol -f memory.aff4 linux.proc.Maps
vol -f memory.aff4 linux.lsof
vol -f memory.aff4 linux.hidden_modules
vol -f memory.aff4 linux.check_syscall
```

## macOS memory analysis

**When to use:** host is macOS.

**Preconditions:** matching kernel symbols and a Mach-O symbol table; Volatility 3's macOS plugin coverage is limited.

```bash
vol -f memory.dmp mac.pslist
vol -f memory.dmp mac.proc.Maps
```

If plugins fail, fall back to raw extraction:

```bash
strings -a -n 8 memory.dmp | grep -iE "suspicious_pattern|http|agent"
```

---

## Mini dump crash report triage

**When to use:** the file is a few KB to a few MB and starts with `MDMP` — it is a crash dump, not a memory image, and full-image plugins will not apply.

**Preconditions:** Debugging Tools for Windows (Windows SDK) gives `dumpchk.exe` and `cdb.exe`; Visual Studio or WinDbg gives the graphical view.

1. Confirm the format and size.

```bash
file dump.dmp
ls -l dump.dmp
xxd -l 4 dump.dmp | head -1
```

2. Run the SDK checker for the module list, thread count, and stream inventory.

```bash
dumpchk.exe dump.dmp
```

3. Extract the process name, architecture, exception, and loaded modules in a debugger.

```bash
cdb -z dump.dmp -c ".symfix; .reload; .ecxr; r; k; lm; !analyze -v; q"
```

Key commands inside `cdb`:

| Command | Purpose |
|---|---|
| `.ecxr` | move context to the exception record |
| `r` | registers at crash time |
| `k` / `kb` | call stack, with and without arguments |
| `lm` | loaded modules with base addresses |
| `!analyze -v` | exception summary, stack, and probable cause |
| `!heap -p -a` | heap blocks in the current process |

4. GUI path (Visual Studio): File → Open → File → select the `.dmp`; then use Debug → Windows for the thread/module windows, the disassembly pane for the faulting module, and the Exception/registers windows.

5. GUI path (WinDbg): File → Open → Crash Dump; run `!analyze -v` in the command window.

---

## Mini dump deep analysis with IDA / Radare2

**When to use:** you need the actual instructions of the crashing or malicious module, not just the summary.

**Preconditions:** a disassembler able to read the MDMP container; IDA Pro's loader set includes minidump support, Radare2's `mdmp` binary plugin ships with the standard build.

1. Enumerate the minidump module list (base address, size, path) with the community `minidump` Python package.

```bash
pip install minidump
python3 - <<'PY'
from minidump.minidumpfile import MinidumpFile
md = MinidumpFile.parse("dump.dmp")
for m in md.modules:
    print(hex(m.baseaddress), hex(m.size), m.name)
PY
```

2. IDA: File → Open → select `dump.dmp`; let IDA select the MDMP/minidump loader, then use the Modules list (Segment → Modules) to map virtual addresses to images, and navigate to the exception address from `!analyze -v`.

3. Radare2: open the dump and let the analysis run.

```bash
r2 -A dump.dmp
```

Then inside `r2`:

| Command | Purpose |
|---|---|
| `iI` | binary info (format, arch, bits, timestamps) |
| `iS` | sections |
| `iE` | entrypoints |
| `iSe` | exports of the embedded module |
| `iz` | printable strings in the data sections |
| `izz` | strings across the whole file |
| `afl` | function list (needs `aaa`) |
| `s <addr>` / `pdf` | seek to the exception address and disassemble the function |
| `axt` / `axtj` | cross-references to the current address |

4. If `r2`/`rabin2` do not recognize the container, confirm the magic and fall back to raw string/byte analysis.

```bash
rabin2 -I dump.dmp
strings -a -n 6 dump.dmp > dump_strings.txt
grep -iE "http|\.dll|\.exe|mutex|cmd\.exe|powershell" dump_strings.txt
```

5. Scan the mini dump for malware signatures and carve any embedded files.

```bash
yara -r dump.dmp rules.yar
foremost -i dump.dmp -o carved_files/
binwalk dump.dmp
```

---

## Limitations to state in your report

| Limitation | Impact |
|---|---|
| Mini dumps contain only stacks, registers, and a module list | Little heap/process visibility; no full process list, no network state |
| Volatility 3 needs the exact OS build's symbol table | `windows.info` and downstream plugins fail offline or on custom builds |
| `windows.hashdump` needs a SYSTEM-level capture | No credential output on non-SYSTEM dumps; NTDS.dit hashes are unobtainable from memory |
| `malfind` / `inject` are heuristics | False positives from JIT engines, AV hooks, and .NET |
| Carved files from `filescan`/`dumpfiles` are often partial | Validate magic bytes and hashes before reporting as evidence |
| Memory is destroyed by reboot or hibernation | Preserve the raw image read-only and hash it before any tool writes to disk |

---

## Recommended execution order

1. Hash and identify the artifact.
2. Convert E01 → raw or use the `.aff4` directly.
3. If mini dump: `dumpchk.exe` → `cdb` `!analyze -v` → IDA/Radare2 for the module.
4. If full image: `windows.info` → `pstree`/`pslist` → `malfind`/`inject` → `netscan` → persistence → `filescan`/`dumpfiles` → `hashdump`.
5. If Linux/macOS: matching symbols, then `pslist`/`bash`/`lsof`.
6. Run `vol.py`/`vol` and the pcap extraction side by side; correlate by PID, IP:port, and filenames.
7. Re-run every artifact-yielding command with explicit `--pid`/`--virtaddr` so the output is attributable.
