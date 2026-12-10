# Linux Forensics Field Playbook

Operational procedures for autonomous investigation of Linux hosts. Assume live-response unless stated. Record every command run and every artifact touched; the host is evidence.

## Trusted Binaries on USB (Pre-Response Baseline)

**When to use:** Before touching a suspect host, or when the host's own binaries may have been replaced by malware.

**Preconditions:** USB formatted with known-good Ubuntu `/bin`, `/sbin`, `/lib`, `/lib64`.

**Actions:**
1. Mount the USB read-only.
2. Point the shell at the trusted copies before any host command executes.
3. Re-export after every environment change.

```bash
export PATH=/mnt/usb/bin:/mnt/usb/sbin
export LD_LIBRARY_PATH=/mnt/usb/lib:/mnt/usb/lib64
```

## Initial Information Gathering

**When to use:** First pass on any Linux host, live or imaged.

**Preconditions:** Root or `sudo` for full visibility; `ifconfig` may be absent on modern distros (fall back to `ip a`).

**Actions:**
1. Capture clock, kernel, and uptime — a skewed clock invalidates all timeline work.
2. Enumerate interfaces, processes, sockets, open files, routes, mounts, memory.
3. Pull account databases.
4. Locate recently modified files as a change baseline.

```bash
date #Date and time (Clock may be skewed, Might be at a different timezone)
uname -a #OS info
ifconfig -a || ip a #Network interfaces (promiscuous mode?)
ps -ef #Running processes
netstat -anp #Proccess and ports
lsof -V #Open files
netstat -rn; route #Routing table
df; mount #Free space and mounted devices
free #Meam and swap space
w #Who is connected
last -Faiwx #Logins
lsmod #What is loaded
cat /etc/passwd #Unexpected data?
cat /etc/shadow #Unexpected data?
find /directory -type f -mtime -1 -print #Find modified files during the last minute in the directory
```

**Triage rules:**

| Signal | Interpretation |
|---|---|
| Root process with a large PID | Root processes normally hold low PIDs; a high PID root implies injection or PID namespace games |
| Account in `/etc/passwd` with a login shell but never used | Likely attacker-created |
| Account with no shell yet holding a `/etc/shadow` hash | Privilege-escalation staging |
| Promiscuous interface flag on `ifconfig -a` | Possible sniffing implant |

## Memory Dump (LiME)

**When to use:** Host is still running and you need in-memory-only artifacts (hashed passwords, injected code, network state).

**Preconditions:** LiME must be built against the **exact kernel of the victim**. Never install tooling on the victim — it mutates the filesystem. Requires `kernel-headers` matching `uname -r`.

**Actions:**
1. Identify the victim kernel version: `uname -r`.
2. Build a matching environment: copy `/lib/modules/<kernel version>` from the victim to your analysis box.
3. Build LiME against those headers.
4. Insert the module and write the dump to external storage.

```bash
make -C /lib/modules/ /build M=$PWD
sudo insmod lime.ko "path=/home/sansforensics/Desktop/mem_dump.bin format=lime"
```

**Format selection:**

| Format | Layout | Use |
|---|---|---|
| `raw` | Segments concatenated | Quick analysis only |
| `padded` | Raw + zero padding | Tools requiring aligned segments |
| `lime` | Metadata-bearing (recommended) | Full forensic tooling |

**Network exfil variant** (avoids writing to victim disk):

```
path=tcp:4444
```

**Ubuntu shortcut:** `apt-get install lime-forensics-dkms` — only valid when the analysis host runs the same Ubuntu/kernel as the victim.

## Disk Imaging

**When to use:** Memory has been captured and you need an offline, immutable copy.

**Preconditions:** Destination media must mount read-only. Choose shutdown mode deliberately before powering off.

**Shutdown decision:**

| Mode | Command | Evidence risk |
|---|---|---|
| Graceful | `shutdown -h now` | Processes flush and may destroy evidence |
| Plug-the-plug | `sync` then pull power | Minor information loss (memory already captured); malware gets no chance to react |

If malware presence is suspected, execute `sync` and pull the plug.

**Actions:**
1. Ensure destination mounts read-only.
2. Image with `dd`, or preferably `dcfldd` (hashes while copying).
3. Record hashes and image source device.

```bash
#Create a raw copy of the disk
dd if= of= bs=512

#Raw copy with hashes along the way (more secure as it checks hashes while it's copying the data)
dcfldd if= of= bs=512 hash= hashwindow= hashlog=
dcfldd if=/dev/sdc of=/media/usb/pc.image hash=sha256 hashwindow=1M hashlog=/media/usb/pc.hashes
```

## Sleuth Kit Image Pre-Analysis

**When to use:** You have `evidence.img` and need filesystem type, structure, and file contents without mounting.

**Preconditions:** Sleuth Kit installed on the analysis host. Image format must be identified first.

**Actions:**
1. Identify the container type.
2. Enumerate supported image formats.
3. Read filesystem metadata.
4. Recurse directories and extract files by inode.

```bash
#Find out if it's a disk image using "file" command
file disk.img
disk.img: Linux rev 1.0 ext4 filesystem data, UUID=59e7a736-9c90-4fab-ae35-1d6a28e5de27 (extents) (64bit) (large files) (huge files)

#Check which type of disk image it's
img_stat -t evidence.img
raw
#You can list supported types with
img_stat -i list
Supported image format types:
raw (Single or split raw file (dd))
aff (Advanced Forensic Format)
afd (AFF Multiple File)
afm (AFF with external metadata)
afflib (All AFFLIB image formats (including beta ones))
ewf (Expert Witness Format (EnCase))

#Data of the image
fsstat -i raw -f ext4 disk.img
FILE SYSTEM INFORMATION
--------------------------------------------
File System Type: Ext4
Volume Name:
Volume ID: 162850f203fd75afab4f1e4736a7e776

Last Written at: 2020-02-06 06:22:48 (UTC)
Last Checked at: 2020-02-06 06:15:09 (UTC)

Last Mounted at: 2020-02-06 06:15:18 (UTC)
Unmounted properly
Last mounted on: /mnt/disk0

Source OS: Linux
[...]

#ls inside the image
fls -i raw -f ext4 disk.img
d/d 11: lost+found
d/d 12: Documents
d/d 8193: folder1
d/d 8194: folder2
V/V 65537: $OrphanFiles

#ls inside folder
fls -i raw -f ext4 disk.img 12
r/r 16: secret.txt

#cat file inside image
icat -i raw -f ext4 disk.img 16
ThisisTheMasterSecret
```

## Package Integrity Verification

**When to use:** Determine whether core system binaries or libraries were replaced.

**Preconditions:** None on a live host; on an image, mount read-only or point the tool at the mounted tree.

**Actions:**
1. Run the distro's built-in verifier.
2. On Debian, additionally cross-check every packaged file hash with `debsums`.

```bash
# RedHat-based systems
rpm -Va

# Debian-based systems
dpkg --verify
apt-get install debsums
debsums | grep -v "OK$"
```

## Installed Program Enumeration

**When to use:** Build a software inventory and find executables not owned by any package (droppers, implants).

**Preconditions:** Access to `/var/lib/dpkg/status`, `/var/log/dpkg.log` (Debian) or the RPM database (RedHat).

**Actions:**
1. Query the package database and the install log.
2. Query the RPM database at an offline mount path.
3. List standard binary directories for manual installs.
4. Find binaries belonging to no package.

```bash
# Debian package and log details
cat /var/lib/dpkg/status | grep -E "Package:|Status:"
cat /var/log/dpkg.log | grep installed
# RedHat RPM database query
rpm -qa --root=/mntpath/var/lib/rpm
# Listing directories for manual installations
ls /usr/sbin /usr/bin /bin /sbin
# Identifying non-package executables (Debian)
find /sbin/ -exec dpkg -S {} \; | grep "no path found"
# Identifying non-package executables (RedHat)
find /sbin/ –exec rpm -qf {} \; | grep "is not"
# Find exacuable files
find / -type f -executable | grep
```

**Also check for out-of-band installs:** `/usr/local`, `/opt`, `/usr/sbin`, `/usr/bin`, `/bin`, `/sbin`.

## Recovering Deleted Running Binaries

**When to use:** A process is running from a file that was deleted from disk (classic fileless execution).

**Preconditions:** Live host, root access, target PID still running.

**Actions:**
1. Locate the PID whose `exe` link points to `(deleted)`.
2. Read `maps` for the file's mapped address range.
3. Carve the bytes out of process memory.

```bash
cd /proc/3746/ #PID with the exec file deleted
head -1 maps #Get address of the file. It was 08048000-08049000
dd if=mem bs=1 skip=08048000 count=1000 of=/tmp/exec2 #Recorver it
```

## Syscall Trace Capture and Triage (strace + SQLite FTS5)

**When to use:** Need behavioral ground truth for a suspect binary without kernel modules or full EDR telemetry.

**Preconditions:** `strace` and `sqlite3` (compiled with FTS5) on the analysis host. **Attaching to a live process changes its timing** — reproduce on a lab copy when the target is race-sensitive.

**Actions:**
1. Capture a new process or attach to a live one with the standard flag set.
2. Parse into SQLite: one row per syscall, one row per argument.
3. Build an FTS5 index over argument text.
4. Query narrow, high-signal subsets — never read the raw log directly.

**Capture:**

```bash
strace -ff -ttt -yy -s 4096 -o /tmp/trace.log
```

```bash
strace -ff -ttt -yy -s 4096 -o /tmp/trace.log -p
```

| Flag | Purpose |
|---|---|
| `-ff` | Follow forks/threads, keep per-process output files |
| `-ttt` | Epoch timestamps for timeline correlation |
| `-yy` | Resolve file descriptors to backing paths/sockets |
| `-s 4096` | Keep long paths and buffer arguments untruncated |

**Normalize:**

```sql
CREATE TABLE syscalls (
id INTEGER PRIMARY KEY,
pid INTEGER NOT NULL,
timestamp REAL NOT NULL,
name TEXT NOT NULL,
ret_val INTEGER,
errno TEXT
);

CREATE TABLE syscall_args (
id INTEGER PRIMARY KEY,
syscall_id INTEGER NOT NULL REFERENCES syscalls(id),
position INTEGER NOT NULL,
raw TEXT NOT NULL,
type INTEGER NOT NULL
);
```

**Index text-heavy arguments with FTS5:**

```sql
CREATE VIRTUAL TABLE syscall_args_fts
USING fts5(raw, content='syscall_args', content_rowid='id');

INSERT INTO syscall_args_fts(rowid, raw)
SELECT id, raw FROM syscall_args;
```

**Example query — file activity under /tmp:**

```sql
SELECT s.timestamp, s.pid, s.name, a.position, a.raw
FROM syscall_args_fts f
JOIN syscall_args a ON a.id = f.rowid
JOIN syscalls s ON s.id = a.syscall_id
WHERE syscall_args_fts MATCH 'tmp'
AND s.name IN ('openat', 'stat', 'lstat', 'rename', 'unlink', 'execve')
ORDER BY s.timestamp;
```

**High-signal investigations:**

| Goal | Syscalls to pivot on | Pattern to look for |
|---|---|---|
| PATH hijack / fake sudo | `openat`, `chmod`, `rename`, `execve` | Writes/chmods under `~/.local/bin/`, then `execve` of `sudo` |
| TOCTOU on temp files | `stat`, `access`, `openat`, `rename`, `unlink`, `link`, `symlink`, `execve` | Same `/tmp/...` path across check-then-use gap |
| Crash root cause | `mmap`, `write`, `ftruncate`, signal | `mmap` of a file then truncation by another process → `SIGBUS` |
| Network destination recovery | `connect`, `sendto`, `sendmsg`, `recvfrom`, socket args | Peer IPs and ports |

**LLM-assisted trace analysis:**
1. Expose a **read-only** SQLite handle with the full schema; let the model issue raw SQL rather than wrapper functions — joins, temporal correlation, and FTS lookups work better unwrapped.
2. Keep the handle read-only: `sqlite3 'file:trace.db?mode=ro'`.
3. Provide sample valid JOIN and FTS5 MATCH queries.
4. Never paste multi-GB raw strace logs into a prompt.
5. Ask focused questions: "List persistent files written by this program." / "Did it create or replace executables in user-controlled PATH directories?" / "Explain why this trace ends in SIGBUS."

## Autostart: Scheduled Tasks

**When to use:** Establish persistence mechanism and periodic execution.

**Preconditions:** Root access to `/var/spool/cron` and `/etc`.

**Actions:**
1. Enumerate all cron/at/anacron/incron artifacts.
2. On macOS, enumerate launchd plists.

```bash
cat /var/spool/cron/crontabs/* \
/var/spool/cron/atjobs \
/var/spool/anacron \
/etc/cron* \
/etc/at* \
/etc/anacrontab \
/etc/incron.d/* \
/var/spool/incron/* \

#MacOS
ls -l /usr/lib/cron/tabs/ /Library/LaunchAgents/ /Library/LaunchDaemons/ ~/Library/LaunchAgents/
```

### Hunt: 0anacron stub tampering

**When to use:** Cron/anacron abuse; attackers rewrite `0anacron` stubs in each `/etc/cron.*/` directory to guarantee periodic execution.

**Actions:**
1. Stat every `0anacron` stub for timestamp/size anomalies.
2. Grep all cron stubs for downloader/shell invocation.

```bash
# List 0anacron files and their timestamps/sizes
for d in /etc/cron.*; do [ -f "$d/0anacron" ] && stat -c '%n %y %s' "$d/0anacron"; done

# Look for obvious execution of shells or downloaders embedded in cron stubs
grep -R --line-number -E 'curl|wget|/bin/sh|python|bash -c' /etc/cron.*/* 2>/dev/null
```

### Hunt: SSH hardening rollback and backdoor shells

**When to use:** Suspected post-exploitation preserving access via SSH.

**Actions:**
1. Check whether root login was re-enabled.
2. Detect system accounts granted interactive shells.

```bash
# Root login enablement (flag "yes" or lax values)
grep -E '^\s*PermitRootLogin' /etc/ssh/sshd_config

# System accounts with interactive shells (e.g., games → /bin/sh)
awk -F: '($7 ~ /bin\/(sh|bash|zsh)/ && $1 ~ /^(games|lp|sync|shutdown|halt|mail|operator)$/) {print}' /etc/passwd
```

### Hunt: Cloud C2 markers

**When to use:** Suspected cloud-hosted C2 channel.

| Marker | Detection |
|---|---|
| Dropbox API beacon | `api.dropboxapi.com` / `content.dropboxapi.com` over HTTPS with `Authorization: Bearer` — hunt in proxy/Zeek/NetFlow for unexpected Dropbox egress from servers |
| Cloudflare Tunnel (`cloudflared`) | Backup C2 over outbound 443 |

```bash
ps aux | grep -E '[c]loudflared|trycloudflare'
systemctl list-units | grep -i cloudflared
```

## Autostart: Services

**When to use:** Locate service-based persistence and startup abuse.

**Actions:**
1. Walk the service configuration paths per distro.
2. Enumerate systemd units including timers and transient units.
3. Pull execution history for suspicious units.

**Service installation paths:**

| Path | Role |
|---|---|
| `/etc/inittab` | Init script calls (`rc.sysinit`, startup scripts) |
| `/etc/rc.d/`, `/etc/rc.boot/` | Startup scripts (`rc.boot` = older Linux) |
| `/etc/init.d/` | Service scripts (Debian-style) |
| `/etc/inetd.conf`, `/etc/xinetd/` | Super-server activation |
| `/etc/systemd/system` | Custom system + service manager scripts |
| `/etc/systemd/system/multi-user.target.wants/` | Services enabled for multi-user runlevel |
| `/usr/local/etc/rc.d/` | Custom/third-party services |
| `~/.config/autostart/` | Per-user auto-start (user-targeted malware hiding spot) |
| `/lib/systemd/system` | Vendor-supplied unit files |

**Hunt: systemd timers and transient units**

```bash
# Enumerate timers and inspect referenced services
systemctl list-timers --all
systemctl cat .timer
systemctl cat .service

# Search common system and user paths
find /etc/systemd/system /run/systemd/system /usr/lib/systemd/system -maxdepth 3 \( -name '*.service' -o -name '*.timer' \) -ls
find /home -path '*/.config/systemd/user/*' -type f \( -name '*.service' -o -name '*.timer' \) -ls

# Transient units created via systemd-run often land here
find /run/systemd/transient -maxdepth 2 -type f -ls 2>/dev/null

# Pull execution history for a suspicious unit
journalctl -u .service
journalctl _SYSTEMD_UNIT= .service
```

**Ordering requirement:** `/run/systemd/transient/` is non-persistent — capture it *before* shutting the host down.

## Autostart: Kernel Modules and Other Login Triggers

**When to use:** Rootkit-style persistence and login-triggered execution.

**Actions:**
1. Inspect module directories and modprobe configuration.
2. Inspect login-time script hooks.

```bash
lsmod
cat /etc/modprobe.d/*
cat /etc/modprobe.conf2>/dev/null
ls -la /lib/modules/$(uname -r)
```

| Path | Trigger |
|---|---|
| `/etc/profile.d/*`, `/etc/profile`, `/etc/bash.bashrc` | Any user login |
| `~/.bashrc`, `~/.bash_profile`, `~/.profile`, `~/.config/autostart` | That user's login |
| `/etc/rc.local` | After all services start (end of multiuser transition) |

## Journald Triage (journalctl)

**When to use:** Modern systemd host — highest-value source for service execution, auth events, package operations, kernel messages.

**Preconditions:** Preserve **both** `/var/log/journal/` (persistent) and `/run/log/journal/` (runtime). Short-lived attacker activity often exists only in the runtime journal. If journald was configured without persistent storage, expect only recent data under `/run/log/journal/`.

**Actions:**
1. List boots; pivot to the suspicious one.
2. Read an offline journal directory from an image.
3. Verify single journal files for integrity.
4. Filter by unit, UID, and executable.

```bash
# List available boots and pivot around the suspicious one
journalctl --list-boots
journalctl -b -1

# Review a mounted image or copied journal directory offline
journalctl --directory /mnt/image/var/log/journal --list-boots
journalctl --directory /mnt/image/var/log/journal -b -1

# Inspect a single journal file and check integrity/corruption
journalctl --file system.journal --header
journalctl --file system.journal --verify

# High-signal filters
journalctl -u ssh.service
journalctl _SYSTEMD_UNIT=cron.service
journalctl _UID=0
journalctl _EXE=/usr/sbin/useradd
```

**Triage fields:** `_SYSTEMD_UNIT`, `_EXE`, `_COMM`, `_CMDLINE`, `_UID`, `_GID`, `_PID`, `_BOOT_ID`, `MESSAGE`.

## Audit Framework Triage (auditd)

**When to use:** auditd enabled — prefer it over logs for process attribution of file changes, command execution, logins, and package installs.

**Preconditions:** auditd running; rules with keys deployed (keys enable targeted pivots).

**Actions:**
1. Run summary reports.
2. Search raw events by message type and user.
3. Pivot on rule keys rather than grepping raw logs.

```bash
# Fast summaries
aureport --start today --summary -i
aureport --start today --login --failed -i
aureport --start today --executable -i

# Search raw events
ausearch --start today -m EXECVE -i
ausearch --start today -ua 1000 -m USER_CMD,EXECVE -i
ausearch --start today -m SERVICE_START,SERVICE_STOP -i

# Software installation/update events (especially useful on RHEL-like systems)
ausearch -m SOFTWARE_UPDATE -i
```

```bash
ausearch --start this-week -k --raw | aureport --file --summary -i
ausearch --start this-week -k --raw | aureport --user --summary -i
```

## Log File Review

**When to use:** Traditional syslog-based hosts, or to corroborate journald.

**Preconditions:** Root access; log files may have been truncated or deleted.

**Actions:**
1. Read the high-value logs.
2. Filter authentication events.
3. Detect gaps and out-of-order entries — deliberate tampering or deletion indicator.

```bash
grep -iE "session opened for|accepted password|new session|not in sudoers" /var/log/auth.log
```

| Log | Content |
|---|---|
| `/var/log/syslog` (Debian) / `/var/log/messages` (RedHat) | System-wide messages |
| `/var/log/auth.log` (Debian) / `/var/log/secure` (RedHat) | Auth attempts, successful/failed logins |
| `/var/log/boot.log` | Startup messages |
| `/var/log/maillog` / `/var/log/mail.log` | Mail server activity |
| `/var/log/kern.log` | Kernel messages and errors |
| `/var/log/dmesg` | Device driver messages |
| `/var/log/faillog` | Failed login attempts |
| `/var/log/cron` | Cron executions |
| `/var/log/daemon.log` | Background service activity |
| `/var/log/btmp` | Failed login attempts |
| `/var/log/httpd/` | Apache error and access logs |
| `/var/log/mysqld.log` / `/var/log/mysql.log` | MySQL activity |
| `/var/log/xferlog` | FTP transfers |

**Gap detection:** Compare timestamps across `/var/log/syslog*` and `/var/log/auth.log*`; a hole where entries stop and resume with a clean rotation boundary suggests deletion rather than natural rotation.

## Shell and Application History

**When to use:** Reconstruct attacker commands and operator activity.

**Actions:**
1. Collect per-user shell and interpreter histories.
2. Correlate with login times from `last -Faiwx`.

```bash
ls -la ~/.bash_history ~/.zsh_history ~/.python_history
ls -la ~/.zsh_sessions/* ~/.*_history
last -Faiwx
```

**Application artifacts:**

| App | Path |
|---|---|
| SSH | `~/.ssh/authorized_keys`, `~/.ssh/known_hosts` |
| GNOME | `~/.recently-used.xbel` |
| Firefox | `~/.mozilla/firefox` |
| Chrome | `~/.config/google-chrome` |
| VIM | `~/.viminfo` |
| OpenOffice | recent-document registry entries |
| FTP/SFTP | `~/.ftp_history`, `~/.sftp_history` |
| MySQL | `~/.mysql_history` |
| Less | `~/.lesshst` |
| Git | `~/.gitconfig`, project `.git/logs` |

## Privilege Review

**When to use:** Identify escalated or attacker-granted privileges.

**Actions:**
1. Review sudoers files for unexpected grants.
2. Review group memberships.
3. Look for passwordless or empty-password accounts.

```bash
cat /etc/sudoers
cat /etc/sudoers.d/*
cat /etc/groups
cat /etc/passwd
awk -F: '($2 == "" ) || ($2 ~ /^[*!]/) {print}' /etc/shadow
```

## USB Device History (usbrip)

**When to use:** Reconstruct USB insert events and detect unauthorized storage devices.

**Preconditions:** `usbrip` installed; USB ID database downloaded. Parses `/var/log/syslog*` or `/var/log/messages*` depending on distro.

**Actions:**
1. Install and fetch the USB ID database.
2. Build the USB event history.
3. Filter by vendor/product ID or by user.

```bash
pip3 install usbrip
usbrip ids download #Download USB ID database
```

```bash
usbrip events history #Get USB history of your curent linux machine
usbrip events history --pid 0002 --vid 0e0f --user kali #Search by pid OR vid OR user
#Search for vid and/or pid
usbrip ids download #Downlaod database
usbrip ids search --pid 0002 --vid 0e0f #Search for pid AND vid
```

Cross-reference every device against the authorized-device inventory; anything absent is a violation event.

## File System Structure and Timestamp Analysis

**When to use:** Malware investigation where the attacker may have manipulated timestamps.

**Preconditions:** Tools: Sleuth Kit `mactime` or Autopsy for timeline; `debugfs` for ext inode metadata.

**Actions:**
1. Build a full timeline.
2. Hunt for scripts planted in `$PATH`.
3. Inspect `/dev` for atypical regular files.
4. Hunt hidden-dot variants and setuid-root files.
5. Sort directories by time and by inode.

```bash
# List recent files in a directory:
ls -laR --sort=time /bin```

# Sort files in a directory by inode:
ls -lai /bin | sort -n```
```

```bash
# List recent files in a directory:
ls -laR --sort=time /bin

# Sort files in a directory by inode:
ls -lai /bin | sort -n
```

**Hidden-name artifacts to check:** `.. ` (dot-dot-space), `..^G` (dot-dot control-G).

**Setuid root enumeration:**

```bash
find / -user root -perm -04000 -print
```

**Timestamp-tampering heuristic:** timestamps are writable, inodes are not. A file whose mtime/ctime matches the bulk of its directory but whose **inode number is unexpectedly large** was timestamp-modified.

### Inode-Focused Quick Triage

**When to use:** Early anti-forensics suspicion — run before deep content analysis.

**Actions:**
1. Check inode pressure (inode-exhaustion DoS).
2. Find all names pointing to one inode (hard links).
3. Find deleted-but-open files.
4. Read ext inode metadata directly.

```bash
# Filesystem inode pressure (possible inode exhaustion DoS)
df -i

# Identify all names that point to one inode
find / -xdev -inum 2>/dev/null

# Find deleted files still open by running processes
lsof +L1
lsof | grep '(deleted)'
```

```bash
sudo debugfs -R "stat " /dev/sdX
```

| Field | Meaning |
|---|---|
| `Links` | `0` = no directory entry currently references the inode |
| `dtime` | Deletion timestamp set at unlink — anchors mass-deletion events |
| `ctime`/`mtime` | Correlate metadata/content changes to the incident timeline |

Also inspect consecutive inodes near a confirmed malicious file — dropped artifacts are often written in sequence.

## Capabilities, xattrs, and LD_PRELOAD Rootkits

**When to use:** Modern userland rootkits that avoid setuid entirely.

**Preconditions:** `libcap2-bin` (`getcap`) and `attr` (`getfattr`) installed.

**Actions:**
1. Enumerate file capabilities.
2. Inspect xattrs on suspicious binaries and libraries.
3. Check the global preload hook.
4. Inspect library directories for writable or odd-path `.so` files.
5. Resolve the dynamic loader graph of a trusted binary.

```bash
# Enumerate file capabilities (think cap_setuid, cap_sys_admin, cap_dac_override)
getcap -r / 2>/dev/null

# Inspect extended attributes on suspicious binaries and libraries
getfattr -d -m - /path/to/suspicious/file 2>/dev/null

# Global preload hook affecting every dynamically linked binary
cat /etc/ld.so.preload 2>/dev/null
stat /etc/ld.so.preload 2>/dev/null

# If a suspicious library is referenced, inspect its metadata and links
ls -lah /lib /lib64 /usr/lib /usr/lib64 /usr/local/lib 2>/dev/null | grep -E '\.so(\.|$)'
ldd /bin/ls
```

**Prioritize libraries loaded from writable paths:** `/tmp`, `/dev/shm`, `/var/tmp`, or unusual locations under `/usr/local/lib`. Correlate capability-bearing binaries with package ownership and `rpm -Va` / `dpkg --verify` / `debsums` output.

## Filesystem Version Comparison

**When to use:** Diff two filesystem snapshots (e.g. clean vs. compromised image, or before/after snapshot) to pinpoint attacker-introduced changes.

**Preconditions:** `git` available for `git diff --no-index`; both trees present as directories.

**Actions:**
1. Diff for added, modified, and deleted files.
2. Filter modified output to added lines, excluding volatile fields.

```bash
# To find new files , compare two directories:
git diff --no-index --diff-filter=A path/to/old_version/ path/to/new_version/

# For modified content , list changes while ignoring specific lines:
git diff --no-index --diff-filter=M path/to/old_version/ path/to/new_version/ | grep -E "^\+" | grep -v "Installed-Time"

# To detect deleted files :
git diff --no-index --diff-filter=D path/to/old_version/ path/to/new_version/
```

**`--diff-filter` values:** `A` Added · `C` Copied · `D` Deleted · `M` Modified · `R` Renamed · `T` Type change (file↔symlink) · `U` Unmerged · `X` Unknown · `B` Broken.
