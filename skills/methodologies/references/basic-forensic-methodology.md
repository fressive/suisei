# Basic Forensic Methodology — Field Playbook

## Image Acquisition & Mounting

**When to use:** You need a bit-for-bit copy of a disk, an encrypted container, or a phone before any analysis. Never touch the original.

Preconditions: root on the acquisition host; block device path known; target write media ≥ source size; if the source is encrypted or live, either boot it into a trusted environment or image the RAM separately.

1. Record the chain of custody before imaging.
   ```bash
   date -u '+%Y-%m-%dT%H:%M:%SZ' | tee acquisition.log
   sha256sum /dev/sdX | tee -a acquisition.log
   lsblk -f /dev/sdX | tee -a acquisition.log
   dmesg | tail -50 | tee -a acquisition.log
   ```
2. Prefer a raw stream over a loop-mounted live mount; a live mount writes metadata.
   ```bash
   dcfldd if=/dev/sdX of=/mnt/evidence/sdX.img hash=sha256
   # fallback:
   dd if=/dev/sdX of=/mnt/evidence/sdX.img bs=4M status=progress conv=fsync
   ```
3. For a live/online host, capture RAM first (RAM is lost on power-off) and prefer `ewfacquire`/`liME` over a cold-boot approach.
   ```bash
   sudo ./ewfacquire -t /mnt/evidence/mem.dd -f /dev/mem
   # alternative:
   sudo ./lime -o /mnt/evidence/mem.lime /dev/mem
   ```
4. Verify the copy, then work only on the image.
   ```bash
   sha256sum -c acquisition.log
   ```
5. Mount read-only, auto-detecting the offset instead of guessing it.
   ```bash
   fdisk -l /mnt/evidence/sdX.img
   parted /mnt/evidence/sdX.img unit s print
   mount -o ro,loop,offset=2097152 /mnt/evidence/sdX.img /mnt/mnt
   ```
6. Confirm you did not trip auto-mount or write journal replay; re-check the image hash if in doubt.
   ```bash
   findmnt /mnt/mnt
   touch /mnt/mnt/.wtest 2>/dev/null && echo "MOUNTED RW — fix with -o ro,norecovery" && rm -f /mnt/mnt/.wtest
   ```

## Partitions, File Systems, and Carving

**When to use:** The image is mounted but you need partition layout, deleted-file recovery, or a filesystem other than the native one.

1. Enumerate partitions and identify gaps.
   ```bash
   fdisk -l /mnt/evidence/sdX.img
   parted -s /mnt/evidence/sdX.img unit B print
   sfdisk -d /mnt/evidence/sdX.img
   ```
2. Inspect filesystem superblocks without mounting (works on damaged/unknown FS).
   ```bash
   blkid /mnt/evidence/sdX.img
   dumpe2fs -h /mnt/evidence/sdX.img | head -40
   xfs_info /mnt/evidence/sdX.img
   ntfsinfo -m /mnt/evidence/sdX.img 2>/dev/null
   ```
3. Recover deleted files by carving when the FS table is unusable.
   ```bash
   photorec /mnt/evidence/sdX.img
   # scripted alternative:
   scalpel -c scalpel.conf -o /mnt/evidence/carved /mnt/evidence/sdX.img
   ```
4. Locate hidden/alternate volumes by signature scanning.
   ```bash
   binwalk /mnt/evidence/sdX.img
   testdisk /mnt/evidence/sdX.img
   ```
5. Extract a single partition or file range for faster iteration.
   ```bash
   dd if=/mnt/evidence/sdX.img of=/mnt/evidence/partition2.img bs=1M skip=2048 count=102400 status=progress
   ```
6. Reconstruct deleted directory entries from journal metadata (ext4).
   ```bash
   debugfs -R 'lsdel' /dev/loop0
   debugfs -R 'dump <inode> /mnt/evidence/out.bin' /dev/loop0
   ```

## OS Artifact Triage

**When to use:** You have an image of a real machine and need user activity, persistence, and credential artifacts.

### Windows

Preconditions: mounted image with SYSTEM/SOFTWARE hive; `ripgrep-all`/`reged` or `python-registry` available.

1. Pull registry hives and parse offline.
   ```bash
   ls /mnt/mnt/Windows/System32/config/{SYSTEM,SOFTWARE,SAM,SECURITY,NTUSER,UsrClass}*
   reged -x /mnt/evidence/hives /mnt/mnt/Windows/System32/config/SYSTEM
   reged -x /mnt/evidence/hives /mnt/mnt/Windows/System32/config/SOFTWARE
   ```
2. Extract run keys, services, and autoruns.
   ```bash
   grep -a -E 'Run|RunOnce|Explorer|Winlogon' /mnt/evidence/hives/SOFTWARE
   python3 -m Regipy.core --output /mnt/evidence/reg /mnt/mnt/Windows/System32/config/SYSTEM
   ```
3. Dump SAM hashes for offline cracking.
   ```bash
   secretsdump.py -n /mnt/mnt/Windows/System32/config/SAM LOCAL
   ```
4. Read the MFT and USN journal for file timeline.
   ```bash
   python3 MFT.py -f /mnt/mnt/\$MFT -o /mnt/evidence/mft.csv
   python3 UsnCarver.py -f /mnt/mnt/\$Extend/\$UsnJrnl:\$J -o /mnt/evidence/usn.csv
   ```
5. Collect scheduled tasks, prefetch, and ShimCache.
   ```bash
   ls /mnt/mnt/Windows/System32/Tasks/
   ls /mnt/mnt/Windows/Prefetch/
   python3 shimcachemem.py -f /mnt/mnt/Windows/System32/config/SYSTEM -o /mnt/evidence/shimcache.csv
   ```

### Linux

1. Identify the user timeline.
   ```bash
   cat /mnt/mnt/var/log/{auth.log,syslog,wtmp,btmp,lastlog} 2>/dev/null
   last -f /mnt/mnt/var/log/wtmp
   lastb -f /mnt/mnt/var/log/btmp
   ```
2. Recover shell and sudo history.
   ```bash
   find /mnt/mnt/home /mnt/mnt/root -name '.*history' -o -name '.bash_history' -o -name '.zsh_history'
   ```
3. Enumerate persistence (cron, systemd, profile scripts, SSH keys).
   ```bash
   find /mnt/mnt/etc/cron* -type f | xargs grep -a -v '^#'
   grep -a -r 'ExecStart\|WantedBy' /mnt/mnt/etc/systemd/system /mnt/mnt/lib/systemd/system
   cat /mnt/mnt/etc/profile /mnt/mnt/etc/profile.d/* /mnt/mnt/etc/bash.bashrc
   find /mnt/mnt/root /mnt/mnt/home -name 'authorized_keys' -exec cat {} \;
   ```
4. Extract package and process artifacts.
   ```bash
   grep -a 'install' /mnt/mnt/var/log/dpkg.log /mnt/mnt/var/log/yum.log 2>/dev/null
   cat /mnt/mnt/var/log/dmesg | grep -a -i 'segfault\|exec\|suid'
   ```
5. Look for deleted-but-open files and unusual mounts.
   ```bash
   grep -a ' /tmp\| /dev/shm\| /var/tmp' /mnt/mnt/etc/fstab
   find /mnt/mnt -xdev -perm -4000 -type f 2>/dev/null
   ```

### Docker

Preconditions: access to the host's `/var/lib/docker` or to a `docker save` tarball.

1. Inventory containers, images, and volumes from the host filesystem.
   ```bash
   ls /mnt/mnt/var/lib/docker/containers/
   cat /mnt/mnt/var/lib/docker/image/*/repositories.json 2>/dev/null
   docker --data-root /mnt/mnt/var/lib/docker ps -a
   ```
2. Diff a container filesystem against its base image to expose additions.
   ```bash
   docker export <container_id> > /mnt/evidence/container.tar
   tar -df /mnt/evidence/base_layer.tar -f /mnt/evidence/container.tar > /mnt/evidence/diff.txt
   ```
3. Recover container logs and inspect config (env, mounts, entrypoints).
   ```bash
   cat /mnt/mnt/var/lib/docker/containers/<id>/<id>-json.log
   cat /mnt/mnt/var/lib/docker/containers/<id>/config.v2.json | python3 -m json.tool
   ```
4. Search layers for secrets dropped into images.
   ```bash
   for l in /mnt/mnt/var/lib/docker/overlay2/*/diff; do grep -a -rl 'BEGIN.*PRIVATE KEY\|aws_secret' "$l" 2>/dev/null; done
   ```

### iOS Backup Forensics

Preconditions: an iTunes/Finder backup directory, or an encrypted backup requiring the passcode.

1. Inventory the backup structure.
   ```bash
   ls /mnt/evidence/backup/Manifest.db /mnt/evidence/backup/Info.plist
   sqlite3 /mnt/evidence/backup/Manifest.db '.tables'
   sqlite3 /mnt/evidence/backup/Manifest.db "select filename, domain from Files order by domain;"
   ```
2. Enumerate the device manifest for app and file inventory.
   ```bash
   plutil -p /mnt/evidence/backup/Manifest.plist | head -100
   ```
3. Extract message, call, and location databases.
   ```bash
   sqlite3 /mnt/evidence/backup/<hash>/Manifest.db "select real_path from Files where relative_path like '%sms.db%' or relative_path like '%call_history.db%' or relative_path like '%AddressBook.sqlitedb%';"
   ```
4. For encrypted backups, unlock with the passcode first.
   ```bash
   iprofiler2 -d /mnt/evidence/device -p /mnt/evidence/backup_enc
   # or
   iphone-dataprotection -d /mnt/evidence/device -p
   ```

### Android Forensics

Preconditions: for a locked device, an unlocked bootloader/boot image with `magiskboot`/`avb` handling, or a forensic-grade extraction (e.g., chip-off/UFS read) plus a known passcode for encrypted data.

1. Identify the extraction state and partition layout.
   ```bash
   adb shell getprop ro.build.version.release
   adb shell getprop ro.product.manufacturer
   ls /mnt/evidence/userdata.img /mnt/evidence/system.img /mnt/evidence/vendor_boot.img
   ```
2. Extract application data from an unlocked device.
   ```bash
   adb backup -f /mnt/evidence/ab.ab com.whatsapp
   adb pull /data/data/com.whatsapp /mnt/evidence/appdata   # requires root
   ```
3. For a locked device, boot a custom recovery and dump userdata.
   ```bash
   fastboot flash recovery /mnt/evidence/recovery.img
   fastboot boot /mnt/evidence/recovery.img
   # in recovery:
   adb pull /data /mnt/evidence/data
   ```
4. Analyse chats and databases from the dump.
   ```bash
   sqlite3 /mnt/evidence/data/data/com.whatsapp/databases/msgstore.db '.tables'
   python3 pysqlite3.py -i /mnt/evidence/data/data/com.whatsapp/databases/wa.db
   ```
5. Pull volatile data where the device is still powered.
   ```bash
   adb shell dumpsys meminfo > /mnt/evidence/meminfo.txt
   adb shell dumpsys activity processes > /mnt/evidence/processes.txt
   adb shell su -c 'cat /proc/net/tcp' > /mnt/evidence/tcp.txt
   ```

## Deep File-Type and Software Inspection

**When to use:** You have one suspicious file, or recovered artifacts, and need to know what created them or what is hidden inside.

1. Classify and triage the file before deep tooling.
   ```bash
   file suspicious.bin
   sha256sum suspicious.bin
   binwalk suspicious.bin
   strings -a -n 6 suspicious.bin | head -100
   ```
2. Extract embedded objects and archives.
   ```bash
   binwalk -e --run-as=root -D carved/ suspicious.bin
   foremost -t all -o carved/ suspicious.bin
   7z x suspicious.bin -oextracted -y
   ```
3. Extract metadata from documents and images.
   ```bash
   exiftool -a -u -g1 suspicious.jpg
   pdfinfo suspicious.pdf
   pdftotext suspicious.pdf out.txt
   ```
4. Detect macros and active content in Office files.
   ```bash
   olevba suspicious.docm
   oletools --deobf suspicious.xlsm
   unzip -l suspicious.docx | grep -a -i 'vbaProject'
   ```
5. Detect steganography before format-specific extraction.
   ```bash
   stegseek suspicious.jpg
   steghide info suspicious.jpg
   zsteg suspicious.png
   identify -verbose suspicious.png
   ```
6. Match against known malware signatures.
   ```bash
   clamscan -fd /mnt/evidence suspicious.bin
   yara -r /mnt/evidence/suspicious /rules/malware.yar
   ```
7. Decrypt protected archives and documents when creds or keys are known.
   ```bash
   7z x -p'PASSWORD' suspicious.7z
   office2john suspicious.docx > hashes.txt
   john --wordlist=/usr/share/wordlists/rockyou.txt hashes.txt
   ```

## Browser Artifacts

**When to use:** You need to reconstruct the user's browsing, downloads, or extension state.

1. Locate the profile directories.
   ```bash
   find /mnt/mnt/Users -maxdepth 4 -type d -name 'Default' -o -name 'Profile *'
   find /mnt/mnt/home -maxdepth 4 -type d -name '*.default-release'
   ```
2. Parse history, downloads, and cookies with a browser-specific parser (paths vary per browser/version — use the tool matching the observed profile layout).
   ```bash
   sqlite3 /mnt/mnt/Users/*/AppData/Local/Google/Chrome/User\ Data/Default/History 'select url,title,last_visit_time from urls order by last_visit_time desc limit 100;'
   python3 chrome_history.py -i "/mnt/mnt/Users/user/AppData/Local/Google/Chrome/User Data/Default" -o chrome.csv
   ```
3. Extract saved credentials and autofill data (decrypt with the DPAPI key or the browser's local state on Linux).
   ```bash
   ls /mnt/mnt/Users/*/AppData/Local/Google/Chrome/User\ Data/Default/Login\ Data
   ls /mnt/mnt/Users/*/AppData/Local/Google/Chrome/User\ Data/Local\ State
   ```
4. Recover cookies and session tokens (session hijack assessment).
   ```bash
   python3 chrome_cookie.py -i "/mnt/mnt/Users/user/AppData/Local/Google/Chrome/User Data/Default" -c cookies.csv
   ```
5. Check extension lists for data-exfiltration tools.
   ```bash
   sqlite3 /mnt/mnt/Users/*/AppData/Local/Google/Chrome/User\ Data/Default/Preferences "select path from json_each($$$$extensions.settings$$$$);"
   ```

## Memory Dump Inspection

**When to use:** You need live process state, injected code, or network artifacts that never touched disk.

Preconditions: Volatility 3 installed; dump format matching the tool (raw, LiME, EWF, crash dump).

1. Identify and triage the image.
   ```bash
   file mem.dd
   strings -a mem.dd | grep -a -i 'Linux version\|Windows\|Darwin' | head
   ```
2. List plugins and run the triage set.
   ```bash
   vol -f mem.dd windows.info
   vol -f mem.dd windows.pstree
   vol -f mem.dd windows.cmdline
   vol -f mem.dd linux.psaux
   vol -f mem.dd linux.bash
   ```
3. Hunt for injection and rootkit indicators.
   ```bash
   vol -f mem.dd windows.malfind
   vol -f mem.dd windows.dlllist
   vol -f mem.dd windows.netscan
   vol -f mem.dd linux.check_modules
   vol -f mem.dd linux.check_creds
   ```
4. Dump suspicious memory regions and carve them.
   ```bash
   vol -f mem.dd windows.dumpfiles --pid 1234 --dump-dir /mnt/evidence/memdump
   strings -a /mnt/evidence/memdump/* | grep -a -i 'password\|token\|BEGIN.*KEY'
   ```
5. Extract network state and injected code from memory.
   ```bash
   vol -f mem.dd windows.netstat
   vol -f mem.dd linux.lsof
   vol -f mem.dd windows.vadinfo --pid 1234
   ```

## PCAP Inspection

**When to use:** You have captured traffic and need to find C2, exfiltration, or credential leakage.

Preconditions: `tshark`/`zeek` installed; capture file readable.

1. Triage the capture.
   ```bash
   capinfos capture.pcap
   tshark -r capture.pcap -q -z io,phs
   tshark -r capture.pcap -q -z conv,tcp | head -30
   ```
2. List conversations, DNS, and TLS metadata.
   ```bash
   tshark -r capture.pcap -Y 'dns' -T fields -e ip.src -e dns.qry.name
   tshark -r capture.pcap -Y 'tls.handshake.extensions_server_name' -T fields -e ip.dst -e tls.handshake.extensions_server_name
   ```
3. Hunt for cleartext credential and data-exfil patterns.
   ```bash
   tshark -r capture.pcap -Y 'http.request.method == "POST"' -T fields -e http.host -e http.request.uri
   tshark -r capture.pcap -Y 'ftp.command == "PASS" || ftp.command == "USER"' -T fields -e ftp.request.command -e ftp.request.arg
   tshark -r capture.pcap -Y 'http contains "password"' -T fields -e ip.src -e http.file_data
   ```
4. Detect beaconing and long-lived flows.
   ```bash
   tshark -r capture.pcap -q -z endpoints,ip
   tshark -r capture.pcap -Y 'frame.time_relative > 300' -T fields -e frame.time_relative -e ip.dst | head -50
   zeek -r capture.pcap
   ```
5. Extract transferred objects for malware analysis.
   ```bash
   tshark -r capture.pcap --export-objects http,/mnt/evidence/extracted
   ```

## Anti-Forensic Techniques

**When to use:** Evidence appears incomplete, timestamps are inconsistent, or an image is deliberately damaged.

| Technique | Indicator | Countermeasure |
|---|---|---|
| Timestomping | File times cluster around install time; `$STANDARD_INFORMATION` ≠ `$FILE_NAME` times | Compare MFT/registry against USN journal; look for `timestomp` in memory |
| Secure deletion | Zero-filled or random gaps; journal entries missing | Carve raw sectors (`photorec`, `binwalk`) before parsing the FS |
| Anti-disk wipe | Sparse regions, LBA gaps | `blkls`/`dd` the whole device and diff against image size |
| Hidden partitions | Partitions not in the MBR/GPT table | `binwalk`, `testdisk`, `fls -r -o <offset>` |
| RAM-only malware | No on-disk artifacts; network-only callbacks | Memory forensics + PCAP correlation |
| Log wiping | Rotated logs, empty auth logs, gaps in sequence numbers | Recover from journal/unallocated space; check backup collectors |
| Steganography | High entropy with normal header | `steghide`, `zsteg`, `binwalk`, entropy histograms |
| Encryption of user data | Large encrypted blobs, ransomware notes | Identify the crypto implementation; check for keys in memory |

1. Detect tampering in the Windows timeline.
   ```bash
   python3 mfttimestomp.py -f /mnt/mnt/\$MFT
   python3 RegRipper -r /mnt/evidence/hives/SYSTEM -p timeline
   ```
2. Look for anti-forensic tooling artifacts in memory.
   ```bash
   vol -f mem.dd windows.filescan | grep -a -i 'sdelete\|wiper\|wipe\|cleanmgr\|CCleaner'
   ```
3. Recover deleted logs by carving raw regions.
   ```bash
   foremost -t gzip -t bzip2 -t zip -o carved/ /mnt/evidence/partition2.img
   zcat carved/*.gzip 2>/dev/null | grep -a -i 'sudo\|login\|session'
   ```
4. Verify integrity where a baseline exists.
   ```bash
   sha256sum -c /mnt/evidence/baseline.sha256
   ```

## Threat Hunting and Baseline Monitoring

**When to use:** You are not hunting a single host but validating whether the environment shows signs of ongoing compromise.

Preconditions: a known-good baseline (image, file hashes, network flow summary) and a log source covering the same period.

1. Establish the baseline first — never hunt without it.
   ```bash
   sha256sum -c /mnt/evidence/baseline.sha256 | grep -a FAILED
   ```
2. Hunt for persistence across the estate.
   ```bash
   grep -a -r 'authorized_keys\|/etc/cron' /var/log/audit/ 2>/dev/null
   ```
3. Correlate authentication failures with successful logins to find brute force.
   ```bash
   grep -a 'Failed password' /var/log/auth.log | awk '{print $9}' | sort | uniq -c | sort -rn | head
   grep -a 'Accepted' /var/log/auth.log
   ```
4. Hunt for anomalous outbound destinations and beacon intervals.
   ```bash
   conntrack -L 2>/dev/null | awk '{print $6}' | sort | uniq -c | sort -rn | head
   ss -tunap
   ```
5. Sweep for known-bad indicators in logs and files.
   ```bash
   grep -a -r -i -E 'mimikatz|Invoke-Mimikatz|cobaltstrike' /var/log/ /mnt/evidence/ 2>/dev/null
   ```
6. Record findings as reproducible commands and retain the tooling versions used.
   ```bash
   vol --version; tshark --version | head -1; yara --version
   sha256sum /mnt/evidence/*.img > /mnt/evidence/final_hashes.txt
   ```
