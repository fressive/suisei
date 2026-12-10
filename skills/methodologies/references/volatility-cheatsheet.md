# Volatility Memory-Forensics Field Playbook

## Toolchain setup

**When to use:** Before any analysis — you need a working Volatility install and the right symbols/profile for the target image.

| Need | Volatility 3 | Volatility 2 |
|---|---|---|
| Install | `git clone https://github.com/volatilityfoundation/volatility3.git` → `cd volatility3` → `python3 setup.py install` | Standalone binary from volatilityfoundation.org, or `git clone https://github.com/volatilityfoundation/volatility.git` → `python setup.py install` |
| Verify | `python3 vol.py -h` | `./volatility_2.6_lin64_standalone --info` |
| Target model | Needs a symbol pack per OS | Needs a profile per OS/kernel build |

**Volatility 3 symbol packs** — place zips in `volatility3/symbols` or a `symbols/` dir beside the executable. Windows symbols can be auto-fetched/generated; Mac and Linux packs must be produced separately.

```
https://downloads.volatilityfoundation.org/volatility3/symbols/windows.zip
https://downloads.volatilityfoundation.org/volatility3/symbols/mac.zip
https://downloads.volatilityfoundation.org/volatility3/symbols/linux.zip
```

**Volatility 2 external profiles** — drop the profile zip into `plugins/overlays/<os>/`, then enumerate with `--plugins`:

```
./volatility_2.6_lin64_standalone --info | grep "Profile"
./vol --plugins=/path/to/plugins --info
./vol -f file.dmp --plugins=. --profile=LinuxCentOS7_3_10_0-123_el7_x86_64_profilex64 linux_netscan
```

Profile archives: `https://github.com/volatilityfoundation/profiles`

## Batch / parallel execution

**When to use:** Large images or wide sweeps where you want many plugins run unattended and outputs land in separate files.

```
# Volatility3 wrapper: -s = scan depth (minimal | normal | full)
python3 autovol3.py -f MEMFILE -o OUT_DIR -s full
python3 autovol3.py -f MEMFILE -o OUT_DIR -s minimal
python3 autovol3.py -f MEMFILE -o OUT_DIR -s normal

# Volatility2 wrapper, parallel plugin launcher
python autoVolatility.py -f MEMFILE -d OUT_DIRECTORY -e /path/to/volatility/vol.py
```

Preconditions: clone the wrapper repos first (`github.com/H3xKatana/autoVolatility3`, `github.com/carlospolop/autoVolatility`). The `full` profile can consume large disk volume proportional to image size.

## Image identification and profile selection

**When to use:** Always first — every subsequent plugin depends on the correct profile.

```
# Volatility3
python3 vol.py -f file.dmp windows.info.Info

# Volatility2 candidates
volatility imageinfo -f file.dmp
volatility kdbgscan -f file.dmp
```

`imageinfo` returns profile suggestions; `kdbgscan` locates KDBG signatures and sanity-checks candidates, and its output depends on whether a DTB was found — pass a known/suggested profile when running it.

**Candidate scoring:** when several candidates appear, compare their process and module counts. Zero processes or zero modules ⇒ reject that candidate.

```
# GOOD
PsActiveProcessHead : 0xfffff800011977f0 (37 processes)
PsLoadedModuleList : 0xfffff8000119aae0 (116 modules)

# BAD
PsActiveProcessHead : 0xfffff800011947f0 (0 processes)
PsLoadedModuleList : 0xfffff80001197ac0 (0 modules)
```

KDBG (`_KDDEBUGGER_DATA64`) contains `PsActiveProcessHead`, the anchor for process enumeration.

## list vs. scan plugins

**When to use:** Deciding whether a plugin result can be trusted for hidden-process or unlinked-object hunting.

| Class | Behaviour | Trade-off |
|---|---|---|
| list (`pslist`, `pstree`) | Walks kernel-maintained structures | Fast; misses unlinked objects |
| scan (`psscan`) | Searches memory for object signatures | Recovers terminated/unlinked processes; slower, possible false positives on damaged residues |

Always cross-check `pslist` against `psscan`.

## Process enumeration and tree

**When to use:** Baseline of what was running; spotting odd parent/child pairs (e.g. `cmd.exe` under `iexplorer.exe`).

```
python3 vol.py -f file.dmp windows.pstree.PsTree
python3 vol.py -f file.dmp windows.pslist.PsList
python3 vol.py -f file.dmp windows.psscan.PsScan
```

```
volatility --profile=PROFILE pstree -f file.dmp
volatility --profile=PROFILE pslist -f file.dmp
volatility --profile=PROFILE psscan -f file.dmp
volatility --profile=PROFILE psxview -f file.dmp
```

## Command line and console history

**When to use:** Confirming what was executed; recovering history after the attacker killed `cmd.exe`.

```
python3 vol.py -f file.dmp windows.cmdline.CmdLine
volatility --profile=PROFILE cmdline -f file.dmp
volatility --profile=PROFILE consoles -f file.dmp
```

Precondition / technique: command history lives in `conhost.exe` (or `csrss.exe` pre-Windows 7). If the console shows unusual activity, dump the associated `conhost.exe` process memory and search its strings for the session's command lines.

## Process environment variables

**When to use:** Hunting for injected paths, credentials, or config left in the environment of a running process.

```
python3 vol.py -f file.dmp windows.envars.Envars [--pid PID]
volatility --profile=PROFILE envars -f file.dmp [--pid PID]
volatility --profile=PROFILE -f file.dmp linux_psenv [-p PID]
```

Linux note: the `runlevel` variable shows the runlevel in which the process was initiated.

## Token privileges and SIDs

**When to use:** Finding services or processes holding dangerous privileges (impersonation, TCB, debug, driver load).

```
python3 vol.py -f file.dmp windows.privileges.Privs [--pid PID]
python3 vol.py -f file.dmp windows.privileges.Privs | grep "SeImpersonatePrivilege\|SeAssignPrimaryPrivilege\|SeTcbPrivilege\|SeBackupPrivilege\|SeRestorePrivilege\|SeCreateTokenPrivilege\|SeLoadDriverPrivilege\|SeTakeOwnershipPrivilege\|SeDebugPrivilege"
```

```
volatility --profile=PROFILE privs --pid=3152 -f file.dmp | grep Enabled
volatility --profile=PROFILE getsids -f file.dmp
volatility --profile=PROFILE getservicesids -f file.dmp
```

```
./vol.py -f file.dmp windows.getsids.GetSIDs [--pid PID]
./vol.py -f file.dmp windows.getservicesids.GetServiceSIDs
```

## Handles

**When to use:** Determining which files, registry keys, threads or processes a suspect process holds open.

```
vol.py -f file.dmp windows.handles.Handles [--pid PID]
volatility --profile=PROFILE -f file.dmp handles [--pid PID]
volatility --profile=PROFILE -f file.dmp handles -p -t mutant
```

## DLLs and module lists

**When to use:** Spotting injected or unexpected libraries in a process, then extracting them for offline analysis.

```
./vol.py -f file.dmp windows.dlllist.DllList [--pid PID]
./vol.py -f file.dmp windows.dumpfiles.DumpFiles --pid PID
```

```
volatility --profile=PROFILE dlllist --pid=3152 -f file.dmp
volatility --profile=PROFILE dlldump --pid=3152 --dump-dir=. -f file.dmp
```

## Memory dumping of a process

**When to use:** Extracting a single process's address space for deeper offline work (strings, YARA, manual triage).

```
# Volatility3: dumps code pages only
./vol.py -f file.dmp windows.memdump.Memdump --pid PID --dump-dir=conhost/
volatility --profile=PROFILE -f file.dmp memdump -p 3532 --dump-dir .
```

```
# Volatility2
volatility -f file.dmp --profile=Win7SP1x86 memdump -p 2168 -D conhost/
```

## Strings, per-process strings and YARA scanning

**When to use:** Locating the process that owns a suspicious string, or hunting indicators inside specific address spaces.

```
strings file.dmp > /tmp/strings.txt
./vol.py -f /tmp/file.dmp windows.strings.Strings --strings-file /tmp/strings.txt
```

```
strings file.dmp > /tmp/strings.txt
volatility -f /tmp/file.dmp windows.strings.Strings --string-file /tmp/strings.txt

volatility -f /tmp/file.dmp --profile=Win81U1x64 memdump -p 3532 --dump-dir .
strings 3532.dmp > strings_file
```

```
./vol.py -f file.dmp windows.vadyarascan.VadYaraScan --yara-rules "https://" --pid 3692 3840 3976 3312 3084 2784
./vol.py -f file.dmp yarascan.YaraScan --yara-rules "https://"
volatility --profile=PROFILE yarascan -Y "https://" -p 3692,3840,3976,3312,3084,2784
```

**Bulk YARA rules** — download and merge public malware rules, then scan:

```
wget https://gist.githubusercontent.com/andreafortuna/29c6ea48adf3d45a979a78763cdc7ce9/raw/4ec711d37f1b428b63bed1f786b26a0654aa2f31/malware_yara_rules.py
mkdir rules
python malware_yara_rules.py
./vol.py -f file.dmp windows.vadyarascan.VadYaraScan --yara-file /tmp/malware_rules.yar
./vol.py -f file.dmp yarascan.YaraScan --yara-file /tmp/malware_rules.yar
volatility --profile=PROFILE yarascan -y malware_rules.yar -f ch2.dmp | grep "Rule:" | grep -v "Str_Win32" | sort | uniq
```

## Credentials: hashes, cached domain creds, LSA secrets

**When to use:** Account for credential reuse and lateral movement.

```
./vol.py -f file.dmp windows.hashdump.Hashdump
./vol.py -f file.dmp windows.cachedump.Cachedump
./vol.py -f file.dmp windows.lsadump.Lsadump
```

```
volatility --profile=PROFILE hashdump -f file.dmp
volatility --profile=PROFILE cachedump -f file.dmp
volatility --profile=PROFILE lsadump -f file.dmp
```

Note: `hashdump` reads SAM+SYSTEM hives; `cachedump` reads cached domain hashes in the registry; `lsadump` reads LSA secrets. Requires the correct profile for the image.

## UserAssist

**When to use:** Building a picture of GUI-launched tools by the user.

```
./vol.py -f file.dmp windows.registry.userassist.UserAssist
volatility --profile=PROFILE -f file.dmp userassist
```

Precondition: UserAssist registry values record programs launched through Windows Explorer, with execution counts and last-run timestamps; command-line launches are not recorded in these keys.

## Services

**When to use:** Enumerating persistence and discovering service binary paths and their SIDs.

```
./vol.py -f file.dmp windows.svcscan.SvcScan
./vol.py -f file.dmp windows.getservicesids.GetServiceSIDs
```

```
volatility --profile=PROFILE svcscan -f file.dmp
volatility --profile=PROFILE getservicesids -f file.dmp
```

`getservicesids` is slow.

## Network state

**When to use:** Identifying live connections, listeners and suspicious raw-socket users.

```
./vol.py -f file.dmp windows.netscan.NetScan
```

```
volatility --profile=PROFILE netscan -f file.dmp
volatility --profile=PROFILE connections -f file.dmp   # XP and 2003 only
volatility --profile=PROFILE connscan -f file.dmp     # TCP connections
volatility --profile=PROFILE sockscan -f file.dmp     # open sockets
volatility --profile=PROFILE sockets -f file.dmp     # TCP socket objects
```

Linux (Volatility 2 profiles):

```
volatility --profile=SomeLinux -f file.dmp linux_ifconfig
volatility --profile=SomeLinux -f file.dmp linux_netstat
volatility --profile=SomeLinux -f file.dmp linux_netfilter
volatility --profile=SomeLinux -f file.dmp linux_arp
volatility --profile=SomeLinux -f file.dmp linux_list_raw
volatility --profile=SomeLinux -f file.dmp linux_route_cache
```

## Registry hives

**When to use:** Persistence keys, Run/RunOnce entries, cached credentials, certificates.

```
./vol.py -f file.dmp windows.registry.hivelist.HiveList
./vol.py -f file.dmp windows.registry.printkey.PrintKey
./vol.py -f file.dmp windows.registry.printkey.PrintKey --key "Software\Microsoft\Windows NT\CurrentVersion"
```

```
volatility --profile=PROFILE hivelist -f file.dmp
volatility --profile=PROFILE printkey -f file.dmp
volatility --profile=PROFILE printkey -K "Software\Microsoft\Windows NT\CurrentVersion" -f file.dmp
volatility -f file.dmp --profile=Win7SP1x86 printkey -o 0x9670e9d0 -K 'Software\Microsoft\Windows\CurrentVersion\Run'
```

```
# Dump one hive (offset taken from hivelist output)
volatility --profile=PROFILE hivedump -o 0x9aad6148 -f file.dmp
# Dump all hives
volatility --profile=PROFILE hivedump -f file.dmp
```

## Filesystem reconstruction

**When to use:** Recovering deleted or injected files that never touched disk.

```
./vol.py -f file.dmp windows.filescan.FileScan
./vol.py -f file.dmp windows.dumpfiles.DumpFiles --physaddr
```

```
volatility --profile=PROFILE filescan -f file.dmp
volatility --profile=PROFILE dumpfiles -n --dump-dir=/tmp -f file.dmp
volatility --profile=PROFILE dumpfiles -n --dump-dir=/tmp -Q 0x000000007dcaa620 -f file.dmp
```

```
volatility --profile=SomeLinux -f file.dmp linux_mount
volatility --profile=SomeLinux -f file.dmp linux_recover_filesystem
volatility --profile=SomeLinux -f file.dmp linux_enumerate_files
volatility --profile=SomeLinux -f file.dmp linux_find_file -F /path/to/file
volatility --profile=SomeLinux -f file.dmp linux_find_file -i 0xINODENUMBER -O /path/to/dump/file
```

## Master File Table

**When to use:** Full NTFS metadata/contents recovery. Volatility 3 has no MFT plugin; use Volatility 2.

```
volatility --profile=PROFILE mftparser -f file.dmp
```

On NTFS the MFT holds at least one entry per file on the volume, including itself; file metadata and contents live in MFT entries or in locations those entries describe.

## SSL keys and certificates

**When to use:** Recovering private keys/certs left in memory or the registry.

```
./vol.py -f file.dmp windows.registry.certificates.Certificates
```

```
# Volatility2 only: search and dump certs; options --pid, --name, --ssl
volatility --profile=PROFILE dumpcerts --dump-dir=. -f file.dmp
```

## Malware / rootkit indicators

**When to use:** Confirming injection, hooking or hidden kernel-level persistence.

```
./vol.py -f file.dmp windows.malfind.Malfind [--dump]
./vol.py -f file.dmp windows.driverirp.DriverIrp
./vol.py -f file.dmp windows.ssdt.SSDT
```

```
volatility --profile=PROFILE -f file.dmp malfind [-D /tmp]
volatility --profile=PROFILE -f file.dmp apihooks
volatility --profile=PROFILE -f file.dmp driverirp
volatility --profile=PROFILE -f file.dmp ssdt
```

Linux integrity checks (Volatility 2 profiles):

```
./vol.py -f file.dmp linux.check_afinfo.Check_afinfo
./vol.py -f file.dmp linux.check_creds.Check_creds
./vol.py -f file.dmp linux.check_idt.Check_idt
./vol.py -f file.dmp linux.check_syscall.Check_syscall
./vol.py -f file.dmp linux.check_modules.Check_modules
./vol.py -f file.dmp linux.tty_check.tty_check
```

```
volatility --profile=SomeLinux -f file.dmp linux_check_afinfo
volatility --profile=SomeLinux -f file.dmp linux_check_creds
volatility --profile=SomeLinux -f file.dmp linux_check_fop
volatility --profile=SomeLinux -f file.dmp linux_check_idt
volatility --profile=SomeLinux -f file.dmp linux_check_syscall
volatility --profile=SomeLinux -f file.dmp linux_check_modules
volatility --profile=SomeLinux -f file.dmp linux_check_tty
volatility --profile=SomeLinux -f file.dmp linux_keyboard_notifiers
```

## Mutexes and symlinks

**When to use:** Malware mutex artifacts and odd reparse points.

```
./vol.py -f file.dmp windows.mutantscan.MutantScan
./vol.py -f file.dmp windows.symlinkscan.SymlinkScan
```

```
volatility --profile=PROFILE mutantscan -f file.dmp
volatility --profile=PROFILE symlinkscan -f file.dmp
```

## Autoruns persistence view

**When to use:** One-shot view of autostart entries across registry, WMI and scheduled tasks.

Precondition: external plugin package `github.com/tomchop/volatility-autoruns`; plugin dirs must be the first parameter.

```
volatility --plugins=volatility-autoruns/ --profile=WinXPSP2x86 -f file.dmp autoruns
```

```
./vol.py --plugin-dirs "/tmp/plugins/" [...]
volatilitye --plugins="/tmp/plugins/" [...]
```

## Bash history

**When to use:** When `.bash_history` was wiped but the shell process memory survives.

```
./vol.py -f file.dmp linux.bash.Bash
volatility --profile=PROFILE -f file.dmp linux_bash
```

## Timeline

**When to use:** Reconstructing an ordered sequence of activity across plugins.

```
./vol.py -f file.dmp timeLiner.TimeLiner
volatility --profile=PROFILE -f file.dmp timeliner
```

## Drivers

**When to use:** Identifying unsigned or suspicious kernel drivers.

```
./vol.py -f file.dmp windows.driverscan.DriverScan
volatility --profile=PROFILE -f file.dmp driverscan
```

## Clipboard, IE history, notepad text, screenshot

**When to use:** Volatility 2 only — reconstructing user-visible artefacts.

```
volatility --profile=PROFILE clipboard -f file.dmp
volatility --profile=PROFILE iehistory -f file.dmp
volatility --profile=PROFILE notepad -f file.dmp
volatility --profile=PROFILE screenshot -f file.dmp
```

## Master Boot Record

**When to use:** Boot-sector tampering / partition table check on BIOS systems.

```
volatility --profile=PROFILE mbrparser -f file.dmp
```

Precondition: BIOS-based systems. At sector 0 the MBR holds master boot code plus the partition table; `bootsect /mbr` rewrites the code without altering that table.
