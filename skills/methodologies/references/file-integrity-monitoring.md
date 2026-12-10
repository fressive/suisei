# File Integrity Monitoring — Operational Field Playbook

## Baseline capture and comparison

**When to use:** You need a trustworthy "known good" snapshot of a host before/after an intrusion, or you must prove which files were altered when real-time telemetry is unavailable.

**Baseline contents** — record more than a digest:

| Field | Why it matters |
|---|---|
| SHA-256 content hash | Detects content tampering |
| Permissions (mode) | Permission-only privilege escalation |
| Owner / group | Detect chown-based escalation |
| Timestamps (mtime/ctime) | Detect timestomping |
| Inode | Detect atomic replacement |
| Symlink target | Detect link redirection |
| ACLs | Detect hidden access grants |
| Selected xattrs | Detect capability/extended attribute abuse |

**Actions**

1. Enumerate accounts, running processes, and enabled services alongside file hashes — these rarely change legitimately.
2. Initialize the baseline database.
3. Promote the new baseline into place only after review.
4. Run comparison on demand and on a schedule.

```bash
aide --init
mv /var/lib/aide/aide.db.new /var/lib/aide/aide.db
aide --check
```

5. For a suspected mature intrusion, compare against a **cold baseline read from trusted media**, not only the live database.
6. If the host may be under root/kernel control, treat the FIM agent and its database as untrusted: ship logs and baselines off-host or to read-only media.

```bash
aide --check --report-file=/var/log/aide/aide-report.txt
```

## Select high-value watch paths

**When to use:** Building or reviewing FIM policy — full-filesystem watches are noisy and exhaust limits.

**Actions**

1. Prioritize directories attackers need for persistence and privilege, not data exfiltration.
2. Watch **service/task definitions as carefully as binaries** — unit files, cron entries, and task XML are common persistence targets.
3. Include writable layers and mounted secrets for container hosts.
4. Confirm the watched path set still exists after upgrades; stale globs silently stop monitoring.

**Linux**

```
/etc
/boot
/usr/local/bin
/usr/local/sbin
/etc/systemd/system
/etc/cron.d
/etc/cron.daily
/etc/crontab
/root/.ssh
/home/*/.ssh
/etc/pam.d
/var/www
```

**Windows**

```
%SystemRoot%\System32\drivers\etc
C:\Windows\System32\config
C:\ProgramData\Microsoft\Windows\Start Menu\Programs\Startup
C:\Windows\Tasks
C:\Windows\Temp
HKLM\SYSTEM\CurrentControlSet\Services (service binary paths)
```

**Containers**

```
/var/lib/docker/overlay2 (writable upper layers)
/var/lib/containers (podman)
host bind-mount source paths
mounted Secret/ConfigMap volumes
```

## Real-time backends on Linux

**When to use:** You need to know *which file* changed, *when*, and ideally *which process and user* did it — not just that a hash differs.

**Actions**

1. Pick the backend by required attribution:
   - `inotify`/`fsnotify` — cheap, path-level only; loses the actor.
   - `auditd` — records login UID, PID, and process name; use when attribution matters.
   - `eBPF`/`kprobes` — modern enrichment; lower operational pain than plain inotify.
2. For path-level change events, configure osquery's FIM schedule with a 300s interval and the persistence path set.

```json
{
  "schedule": {
    "fim": {
      "query": "SELECT * FROM file_events;",
      "interval": 300,
      "removed": false
    }
  },
  "file_paths": {
    "etc": ["/etc/%%"],
    "systemd": ["/etc/systemd/system/%%", "/usr/lib/systemd/system/%%"],
    "ssh": ["/root/.ssh/%%", "/home/%/.ssh/%%"]
  }
}
```

3. For process attribution, prefer audit-backed telemetry over path-only FIM:
   - osquery `process_file_events` table.
   - Wazuh FIM **whodata** mode (audit-backed, adds user/process).
4. Add a periodic re-scan on top of real-time events to recover confidence after reboots, dropped events, or agent outages.

```bash
# osquery
osqueryi "SELECT * FROM file_events LIMIT 50;"
osqueryi "SELECT datetime,pid,uid,mode,path FROM process_file_events LIMIT 50;"

# auditd
ausearch -k fim -i | tail -100
systemctl status auditd
```

## inotify limits and blind spots

**When to use:** inotify-based collectors, or any FIM deployment where you suspect "monitoring silently stopped."

**Actions**

1. **Watch the parent directory, not just the file.** A `write temp → rename` replacement breaks a file-level watch; the directory watch survives the swap.
2. Check and raise kernel watch limits before large recursive sets.

```bash
sysctl fs.inotify.max_user_watches
sysctl fs.inotify.max_user_instances
sysctl fs.inotify.max_queued_events
sysctl -w fs.inotify.max_user_watches=524288
sysctl -w fs.inotify.max_user_instances=1024
sysctl -w fs.inotify.max_queued_events=32768
```

3. Verify queued events are not dropping under load (compare event volume to expected).
4. Treat **network filesystems as a blind spot** — remote changes are not reported by inotify; use the server-side agent or auditd instead.
5. Expect degradation on very large directory trees, hard-link activity, and after a watched file is deleted; re-create the watch or re-scan.
6. Confirm the collector's watch set is actually established (count active watches per mount).

```bash
inotifywait -m -e attrib,close_write,moved_to,moved_from,create,delete --timefmt '%T' -r /etc
find /proc/*/fd -lname 'anon_inode:inotify' | wc -l
```

## Validate sensors against alternate write paths

**When to use:** You are testing a FIM sensor, or a syscall-scoped policy (eBPF/LSM/audit) and need to know whether it can be blind.

**Key fact:** Watching `openat(2)`, `write(2)`, or similar syscall entry points is **not** equivalent to monitoring the resulting filesystem operation. The 2025 *Curing* proof of concept queued file and network requests through `io_uring`, so policies attached only to per-operation syscall entries lost process telemetry. A path-scoped FIM component still observed the modifications — a **hook-placement blind spot**, not a permission bypass and not a universal FIM defeat.

**Actions**

1. Modify the same canary through every path below.
2. For each attempt, record: was a real-time event raised? was the responsible process preserved? was container/cgroup, namespace-visible path, inode, and rename pair preserved?
3. Treat "no real-time event but a periodic-scan mismatch" as **telemetry loss**, not a routine unexplained change. Alert on it as such.

| # | Write path | Typical syscall-level hook gap |
|---|---|---|
| 1 | Normal `write()` to open fd | usually covered |
| 2 | `mmap()` + `msync()` | often uncovered by write-entry probes |
| 3 | `ftruncate()` / `truncate()` size change | needs truncate-specific hook |
| 4 | `sendfile()` / `copy_file_range()` | zero-copy path, no `write()` entry |
| 5 | Atomic replace (temp file + `rename()`) | needs dir watch / rename pair |
| 6 | `io_uring` queued ops | bypasses per-op syscall entry probes |
| 7 | AIO (`io_submit`) | async path |

```bash
# canary write variants for sensor validation
printf 'test' > /tmp/canary.bin                      # normal write
python3 -c "f=open('/tmp/canary.bin','r+b'); f.truncate(0); f.close()"   # truncate
cp /bin/true /tmp/canary.tmp && mv /tmp/canary.tmp /tmp/canary.bin     # atomic replace
```

## eBPF hook placement

**When to use:** Deploying or reviewing a kernel-level FIM sensor; choosing which LSM/eBPF enforcement points to bind.

**Actions**

1. Prefer **common kernel enforcement points** over a list of syscall-entry probes.
2. Use `security_file_permission` to cover ordinary I/O plus `sendfile`, `copy_file_range`, AIO, and `io_uring`.
3. Use `security_mmap_file` separately to cover memory mappings.
4. Use `security_path_truncate` separately to cover size changes.
5. Assume no single hook is complete coverage — layer the paths and validate with the table above.

```yaml
# Tetragon-style policy sketch: filename access
- match:
    syscall: false
    kernel:
      - security_file_permission
  ...
- match:
    kernel:
      - security_mmap_file
  ...
- match:
    kernel:
      - security_path_truncate
  ...
```

## Windows: USN Journal and Sysmon

**When to use:** Windows hosts — FIM is strongest when the change journal is combined with process/file telemetry.

**Actions**

1. Confirm the USN Journal exists, is enabled, and has sufficient size/retention for your window.
2. Triage recent journal activity.
3. Read the journal records for a specific file.
4. Layer Sysmon on top for actor and technique coverage:
   - Event ID 11 — file creation/overwrite.
   - Event ID 2 — timestomping detection.
   - Event ID 15 — named alternate data streams (e.g. `Zone.Identifier`, hidden payload streams).
5. Watch scheduled task files and startup folders as first-class targets.

```cmd
fsutil usn queryjournal C:
fsutil usn readjournal C:
fsutil usn readdata C:\Windows\Temp\sample.bin
```

```powershell
# Sysmon config toggle (Event IDs 2, 11, 15)
.\Sysmon64.exe -c sysmon.xml
Get-WinEvent -FilterHashtable @{LogName='Microsoft-Windows-Sysmon/Operational'; Id=11} -MaxEvents 50
Get-WinEvent -FilterHashtable @{LogName='Microsoft-Windows-Sysmon/Operational'; Id=2}  -MaxEvents 50
Get-WinEvent -FilterHashtable @{LogName='Microsoft-Windows-Sysmon/Operational'; Id=15} -MaxEvents 50
```

## Containers: monitor the writable layer

**When to use:** Docker `overlay2` or Podman hosts. FIM inside the container often misses the real write path.

**Key fact:** With `overlay2`, the container filesystem is read-only image *lowerdir* layers plus a writable *upperdir* (`diff`). Writes to image files are **copied up** into the upper layer.

**Actions**

1. Identify the container's `upperdir` and `lowerdir` on the host.
2. Monitor the **host path backing the writable layer** and any bind-mounted volumes — not only in-container paths.
3. Remember that FIM on image layers ≠ FIM on the running container filesystem; a container recreated after the fact loses the in-container view of prior changes.
4. Reconcile against the orchestrator's own record of image digests.

```bash
docker inspect -f '{{.GraphDriver.Data.UpperDir}} {{.GraphDriver.Data.LowerDir}}' <container>
docker inspect -f '{{range .Mounts}}{{.Source}} -> {{.Destination}}{{"\n"}}{{end}}' <container>
podman inspect -f '{{.GraphDriver.Data.UpperDir}}' <container>
```

## Attacker-oriented hunting rules

**When to use:** Building detections and triage order for a suspected compromise.

**Actions**

1. **Hash alone is insufficient.** Many compromises first appear as owner / mode / xattr / ACL drift — alert on metadata changes, not just content changes.
2. Diff **service definitions, cron, task XML, unit files** as aggressively as binaries. Attackers commonly achieve persistence by editing a unit file, cron entry, or task XML rather than patching `/bin/sshd`.
3. Run **both** channels: real-time FIM for fresh activity, plus a cold baseline comparison from trusted media.
4. Detect permission-only tampering, atomic file replacement, and persistence via modified unit files even when the content hash is not the first thing to change.
5. If the attacker holds root or kernel execution, assume the FIM agent and its DB are attacker-controlled — corroborate every finding from an independent channel.
6. Prioritize these alert classes:
   - Change in `/etc/systemd/system/**`, `/etc/cron.*`, `/etc/sudoers*`, `/etc/pam.d/**`.
   - Change in `authorized_keys`, `known_hosts`, `~/.ssh/config`.
   - New or modified file in a world-writable dir (e.g. `/tmp`, `/dev/shm`, `C:\Windows\Temp`).
   - New setuid/setgid bit on a non-package file.
   - New ADS on an executable or script.
   - Modification of the FIM agent's own config/database.

```bash
# new/modified persistence artifacts in the last 24h
find /etc/systemd /etc/cron.d /etc/cron.daily /var/spool/cron -mtime -1 -ls 2>/dev/null
find /usr/local/bin /usr/local/sbin /tmp /dev/shm -mtime -1 -perm /6000 -ls 2>/dev/null
stat -c '%n %U:%G %a %y %i' /etc/passwd /etc/shadow /etc/sudoers
getfacl -p /etc/passwd 2>/dev/null
```

## Tooling matrix

| Tool | Role | Notes |
|---|---|---|
| AIDE | Baseline + scheduled comparison | Offline checksums/metadata; DB must be protected |
| osquery | Scheduled FIM + SQL hunting | `file_events`, `process_file_events` |
| Wazuh FIM (Syscheck) | Centralized FIM + alerting | `whodata` mode for audit-backed attribution |
| Elastic Auditbeat FIM | Fleet-wide collection | Pairs with Elastic stack |
| Sysmon | Windows file/process telemetry | Event IDs 2 / 11 / 15 |
| Auditd | Linux change attribution | UID, PID, process name |
| inotifywait | Manual/CLI watching | `inotify(7)` limits apply |
| fsutil usn | Windows change journal | Per-volume persistent log |
| Tetragon (eBPF) | Kernel-level file access | LSM enforcement points, not syscall entries |
