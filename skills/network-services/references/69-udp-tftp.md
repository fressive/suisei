# Field Playbook: UDP TFTP (Port 69)

## TFTP Service Basics

TFTP is a minimal UDP file-transfer protocol. A client sends its first read/write request to UDP/69; the server then answers from a **different, negotiated source port** and the transfer runs on that UDP port pair.

Preconditions and constraints:

| Property | Value | Operational impact |
|---|---|---|
| Transport | UDP/69 (first packet only) | Port scans must use `-sU`; UDP scanning is slow and lossy |
| Authentication | None | Any host that can reach the port can request files |
| Directory listing | None | Enumeration requires guessing filenames |
| Path restrictions | Server-configured only | The only meaningful access control |
| Delete operation | Not defined | Uploaded artifacts cannot be removed via the protocol |

**When to use:** TFTP still appears on internal networks for VoIP handset/firmware provisioning, PXE-style boot bootstrapping, and pushing router/ROM images. Files pulled from a TFTP server routinely expose credentials, PSKs, VLAN topology, and device inventory. Test both readable and writable paths, within written scope.

Typical service fingerprint:

```
PORT   STATE SERVICE REASON
69/udp open  tftp    script-set
```

## Service Discovery

**When to use:** First action on any scoped network where firmware or config distribution is suspected. Establish whether 69/UDP is open before running deeper tooling.

1. Confirm the port with a UDP connect scan against the target. UDP scans can silently time out; treat "open|filtered" as "unresolved" until a live protocol exchange confirms it.
2. Get a service/banner version where possible.
3. Move to enumeration — do not attempt filename guessing until the port is confirmed responsive.

```
nmap -n -Pn -sU -p69 -sV
```

## Filename Enumeration (Guessing-Based)

**When to use:** After the port is confirmed open and no directory listing exists. TFTP has no `ls`; the only discovery method is requesting names and reading the error codes.

1. Run the Nmap `tftp-enum` script to request a list of common filenames.
2. Supply your own file list instead of relying on the script's generic list. Build it from observed boot filenames, device models, and provisioning conventions seen in the same environment.
3. **Precondition — authorization:** the script is categorized intrusive; run it only against systems you are explicitly authorized to test, and only inside the agreed scope and time window.
4. Preserve the raw responses. TFTP error codes differentiate conditions, and a policy rejection is far more informative than a timeout.

```
nmap -n -Pn -sU -p69 -sV --script tftp-enum
```

Target-specific wordlist:

```
nmap -n -Pn -sU -p69 --script tftp-enum \
--script-args tftp-enum.filelist=./tftp-files.txt
```

Note: the NSE script also derives Cisco-style `A.B.C.X-confg` candidates from the target IP address. Expect misses if the real naming convention differs.

## Error-Code Interpretation

**When to use:** While enumerating. Error codes let you distinguish "wrong path", "wrong permissions", and "server alive but policy-blocked" without guessing further.

| Code | Meaning | Follow-up action |
|---|---|---|
| 0 | OK / transfer acknowledged | File exists and is readable — capture it |
| 1 | File not found | Name is wrong or root differs — vary path format |
| 2 | Access violation | Path exists but permissions deny — try alternate path forms, not more names |
| 3 | Disk full / write error | Server writable but out of space — record, retry later |
| 4 | Illegal operation | Request shape rejected — re-check path syntax |
| 5 | Unknown transfer ID | Stale/incorrect TID — retransmit; may indicate a firewall interfering |
| 6 | File already exists | Path is writable and already present — overwrite attempt is meaningful |
| 7 | No such user | Auth-like rejection — rare; indicates proxying or ACL |

Codes are implementation-specific; treat the table as a working hypothesis and confirm against the observed server build.

## Negotiated-Port Troubleshooting

**When to use:** Port 69 answers, but `get`/`put` hangs or times out mid-transfer. The server replies from an ephemeral UDP port, and firewalls/NAT frequently drop exactly that negotiated flow.

1. Capture all UDP traffic to the target while repeating a single transfer attempt.
2. Identify the source port of the first reply and check whether subsequent packets to that port ever leave the host.
3. If only the port-69 packet leaves and nothing returns to the negotiated port, treat it as a mid-flow firewall drop — not a service defect.
4. Work around it by narrowing the client's source range/port (e.g. binding the local TID) or by having the network owner open the negotiated range.

```
sudo tcpdump -ni any "udp and host <target>"
```

## File Download (Read Testing)

**When to use:** A readable path is suspected or a filename is confirmed to exist. Use to retrieve boot/config/firmware artifacts for credential and topology analysis.

1. Choose the tool:
   - **Metasploit** for scripted, repeatable transfers in an existing session.
   - **Native `tftp` client** when you need exact remote path control and binary mode.
   - **tftpy** for automation across many filenames/hosts.
2. Always use binary (`octet`) mode for firmware, archives, ROM images, and other non-text payloads. Text mode corrupts binary files and can hide content.
3. Hash the retrieved file locally before analysis so you can prove the copy is unmodified.
4. **Precondition — authorization:** confirm the path is inside the approved scope; treat the retrieved content as sensitive evidence and store it accordingly.

Metasploit:

```
msfconsole -q
use auxiliary/admin/tftp/tftp_transfer_util
set ACTION Download
set RHOST <target>
set REMOTE_FILENAME <remote path>
run
```

Native client:

```
tftp
tftp> mode binary
tftp> verbose
tftp> get /tmp/downloaded-file
tftp> quit
```

tftpy:

```
import tftpy
client = tftpy.TftpClient("192.0.2.10", 69)
client.download("filename in server", "/tmp/filename", timeout=5)
```

## File Upload (Write Testing)

**When to use:** Only to validate whether writable paths exist in scope. Uploads are the highest-impact action against TFTP — treat as an explicit, separately-authorized step, not a default part of enumeration.

1. First test a **unique, new filename**. Success proves write capability broadly.
2. Then, and only with the system owner's coordination, test overwriting an **existing, disposable** canary.
3. **Precondition — `tftpd-hpa` behavior:** the default `tftpd-hpa` permits writes only to files that already exist and are publicly writable. The `--create` option is required to create new files. A failed new-file upload therefore does **not** mean the server is read-only — re-test an existing writable path before concluding.
4. **Precondition — no cleanup primitive:** TFTP has no delete request. Plan artifact removal out-of-band (SSH/SMB/console) before uploading anything, or do not upload.
5. Before modifying any writable provisioning, boot, or firmware file, identify which client consumes it and whether that client verifies authenticity (signature/hash). Unsigned firmware replacement is a persistence risk; signed image replacement is a boot-loop risk.

```
tftp
tftp> mode binary
tftp> put /tmp/local-canary
tftp> quit
```

tftpy:

```
import tftpy
client = tftpy.TftpClient("192.0.2.10", 69)
client.upload("remote-filename", "/local/path/file", timeout=5)
```

## Path Traversal / Root Confinement Testing

**When to use:** Whenever a TFTP service is in scope and any file has been retrieved successfully. Do **not** assume the configured TFTP root is a security boundary — test it with harmless, known files.

Preconditions and method:

1. Use only a benign, known file outside the intended root (for example `/etc/hostname` on a Linux host, `C:\Windows\win.ini` on a Windows host). Do not target credentials or keys in a traversal probe.
2. Test **all four path forms**: relative with `../`, relative with `..\`, absolute (`/etc/hostname`), and drive/absolute Windows style. Server implementations differ in separator handling and canonicalization.
3. Test **both read and write** traversal. Many servers confine reads but not writes, or vice versa.
4. **Version caveat:** the 2026 Erlang/OTP advisory is a recent example of a server whose `root_dir` handling concatenated attacker-controlled filenames without stripping `..` components, enabling unauthenticated read or write with the privileges of the TFTP process. This behavior is patched in fixed Erlang/OTP releases — confirm the target's version before classifying a traversal failure as a vulnerability.
5. Confirm the boundary honestly: a secure implementation canonicalizes the requested path and rejects any result outside its export.

```
tftp
tftp> mode binary
tftp> get ../../etc/hostname /tmp/tftp-hostname
```

## Hardening Assessment

**When to use:** After testing, when producing the remediation section of the report. Evaluate each layer independently — a single layer is usually the only thing standing between you and a traversal.

| Control | What to verify | Hardening action |
|---|---|---|
| Root confinement | Requests escaping the export are rejected | chroot to the export directory (`tftpd-hpa --secure`) or equivalent |
| Service account | Process runs unprivileged | Run as a dedicated low-privilege account, never root |
| Write scope | Only intended paths writable | Read-only exports for read paths; write allowlist for provisioning paths |
| Network reachability | Only provisioning clients connect | Firewall/ACL allowlist of authorized subnets |
| Directory permissions | Only required files readable | Remove world-readable files unrelated to provisioning |
| Logging | Access is auditable | Enable TFTP request logging for retrieval and write events |

## Shodan / External Exposure Check

**When to use:** When validating the external attack surface, or to confirm that an internet-reachable host matches the scoped target.

1. Query the exposed service by port.
2. Correlate banner, hostname, and network range against the authorized scope before touching anything.

```
port:69
```

## Pivot Routes from Retrieved Files

**When to use:** After retrieving config/firmware artifacts, to convert content access into broader access.

1. Extract embedded credentials, PSKs, SNMP community strings, and management IPs from the files.
2. Map each discovered credential to the device it unlocks, and test reuse across the environment.
3. For writable provisioning or boot files, determine the consuming client and whether it authenticates the image.
4. Route protocol-specific follow-ups through the matching playbooks: Cisco SNMP configuration copy abuse, SCCM PXE boot artifacts, and bootloader testing.
