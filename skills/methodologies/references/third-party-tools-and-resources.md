# Third-Party Tooling Field Playbook

**Authorization precondition (applies to every section below):** run only against assets you have written permission to assess. Each project referenced here is a third-party dependency: check upstream for last commit, release cadence, and known CVEs before trusting output, and pin versions where practical. Offensive tooling listed here fails loudly on patched targets — verify preconditions before executing.

---

## Preconditions and Target Scope

**When to use:** before any enumeration or scanning step, to produce a defensible scope list.

1. Write the authorized scope down: domains, IP ranges, wireless SSIDs, device serials, physical devices.
2. Record account credentials/roles you hold (unauthenticated, single authenticated user, domain admin) — many techniques below require one of these tiers.
3. Confirm tool installation state and version:
   ```bash
   git clone https://github.com/aboul3la/Sublist3r.git && cd Sublist3r && pip3 install -r requirements.txt
   sublist3r -d example.com -t 10 -o subs.txt
   ```
4. Confirm your resolver and rate budget; aggressive concurrency is the primary cause of dropped traffic and bans.
5. Keep a per-tool log of target, timestamp, and options for reproducibility.

---

## Subdomain and DNS Enumeration

**When to use:** you hold only a domain name and need reachable hostnames before web or port scanning.

1. Passive CT-log sweep (no DNS traffic to the target):
   ```bash
   curl -s "https://crt.sh/?q=%25.example.com&output=json" | jq -r '.[].name_value' | sort -u > ct.txt
   ```
2. Certificate-transparency brute force variants — query each label pattern against `crt.sh` until hits stop:
   ```bash
   for l in dev stage api admin mail vpn; do curl -s "https://crt.sh/?q=%25.$l.example.com&output=json"; done
   ```
3. Sublist3r — OSINT-only subdomain discovery, needs no DNS access to the target:
   ```bash
   sublist3r -d example.com -t 20 -o subs.txt
   ```
4. Amass — passive enumeration plus optional active DNS resolution (requires authoritative/permissive DNS):
   ```bash
   amass enum -passive -d example.com -o amass.txt
   amass enum -active -d example.com -o amass_active.txt
   ```
5. Multi-tool sweep — run 8 enumerators and diff the union against each result to find names only one source knows:
   ```bash
   cat amass.txt sublist3r.txt subfinder.txt assetfinder.txt | sort -u > all_subs.txt
   comm -23 all_subs.txt sublist3r.txt   # names sublist3r missed
   ```
6. GitHub-hosted subdomain lists and code search for internal hostnames leaked in source:
   ```bash
   python3 github-subdomains.py -t YOUR_GITHUB_TOKEN -d example.com
   ```
7. Async domain brute force for candidate labels (use a small wordlist and low rate):
   ```bash
   python3 aiodnsbrute.py -d example.com -w subdomains.txt -t 50 -o found.txt
   ```
8. De-duplicate and filter out wildcards before touching the target:
   ```bash
   dnsx -l all_subs.txt -silent -o live_subs.txt
   ```

---

## Search Engine and Public Data Recon

**When to use:** you need to expose-indexed pages, admin panels, exposed documents, and accidental credential leaks before active probing.

1. Load curated Google dork lists and adapt the site: operator to the target:
   ```bash
   git clone https://github.com/BullsEye0/google_dork_list.git
   ```
2. Run the dork set: `site:example.com inurl:admin`, `site:example.com ext:sql|db|bak|log`, `site:example.com intitle:"index of"`, `site:example.com inurl:"id="`.
3. Fetch the first pages of each dork and save the URLs for later verification.
4. Confirm every hit by requesting it directly; search-engine results may be stale or spoofed.

---

## Credential and Secret Leak Hunting

**When to use:** before authenticated testing — leaked keys often remove the need for any exploit.

1. Keyword list for manual search of paste sites and public repos:
   ```bash
   git clone https://github.com/random-robbie/keywords.git
   ```
2. Gitleaks — scan repositories and history for keys, tokens, and passwords:
   ```bash
   gitleaks detect --source ./repo --report-format json --report-path leaks.json --redact
   gitleaks detect --source ./repo --log-opts="-U"   # include full history
   ```
3. GitHub secret-search patterns for the target's org and staff names.
4. Check disclosed accounts for reused credentials — only with accounts you own or are authorized to test:
   ```bash
   python3 lil-pwny.py -d example.com
   ```
5. Rule of thumb: any recovered secret is reportable on its own; do not use it to access third-party systems.

---

## Internet-Wide Exposure Search

**When to use:** you need to confirm that a specific IP or service is externally reachable.

| Platform | Query type | Notes |
|---|---|---|
| Shodan | IP / domain / product filters | Free tier rate-limited; API key required for bulk |
| Censys | IP, cert, service fingerprints | Requires account |
| FOFA | `ip="x.x.x.x"`, `cert="example"` | Chinese-language UI, login required |
| ZoomEye | host/domain search | Account required |
| Onyphe | CVE/asset correlation | Account required |
| BinaryEdge | exposed services by IP | Account required |
| Hunter.io | email → domain/mail records | Verify mailbox existence |
| WiGLE | SSID/BSSID maps | Wireless inventory |
| WebMii / GhostProject | people/email search | OSINT, verify manually |
| GreyNoise | IP noise classification | Use to skip internet scanners |
| BuiltWith | technology fingerprint | Maps product stack |

1. Query the target IP across the platforms above and record the banners, ports, and product/version strings.
2. Cross-check `banner`, `product`, `version` fields against current CVE data — version banners are unverified and often wrong.
3. Use the results to pick a single confirmed port to probe locally rather than scanning blindly.

---

## Fast Port Scanning

**When to use:** a single host or small IP set needs a fast TCP sweep before service enumeration.

1. Masscan — requires a raw-socket-capable network interface (often needs `CAP_NET_RAW` or root) and a conservative `--max-rate`:
   ```bash
   sudo masscan -p1-65535 --max-rate 1000 10.0.0.0/24 --open -oL mass.txt
   ```
2. On shared or cloud networks prefer connection-based scanning:
   ```bash
   nmap -Pn -p- --min-rate 1000 -T4 10.0.0.5 -oN nmap_full.txt
   ```
3. Follow up with version detection only on confirmed open ports:
   ```bash
   nmap -sV -p 22,80,443,8080 10.0.0.5
   ```
4. Compare masscan results against `nmap` — masscan may report false positives on high-rate scans; re-verify every hit.

---

## Web Reachability and Asset Collection

**When to use:** you have a hostname list and need to know which hosts serve HTTP(S) and what tech they run.

1. httprobe — probe a list of hosts for live web servers:
   ```bash
   httprobe -l subs.txt -c 50 -o httprobe.txt
   ```
2. hakrawler — crawl live hosts to enumerate assets, endpoints, and JS files:
   ```bash
   echo "example.com" | hakrawler -subs -u -insecure
   ```
3. Technology fingerprinting per host, then store results as asset fields (`asset`, `product`, `version`, `banner`):
   ```bash
   whatweb -a 3 https://example.com
   ```
4. Crawl for authenticated routes once you hold a session cookie:
   ```bash
   hakrawler -u -auth "<SESSION_COOKIE>" https://example.com
   ```

---

## JavaScript Mining for Hidden Endpoints

**When to use:** you suspect undocumented API paths, keys, or admin routes hidden in client-side bundles.

1. Fetch all referenced JS files and extract URLs and routes:
   ```bash
   python3 JSFinder.py -u https://example.com -o js_found.txt
   ```
2. Grep the bundles for secrets and internal hostnames:
   ```bash
   grep -riE "(api[_-]?key|secret|token|password|internal|\.local)" js_found.txt
   ```
3. Extract endpoint paths for later authorization testing:
   ```bash
   cat js_found.txt | grep -oE '"/[A-Za-z0-9_/.-]+"' | sort -u > endpoints.txt
   ```
4. Test each discovered endpoint for missing auth, IDOR, and method restrictions.

---

## Web Fuzzing and Dictionary Attacks

**When to use:** you need to discover hidden files, directories, and parameters on a single web root.

1. Choose a purpose-built dictionary for the stack (web files, backup extensions, framework defaults):
   ```bash
   git clone https://github.com/C1h2e1/MyFuzzingDict.git
   ```
2. ATSCAN — async directory/file brute forcer with extension and recursion options:
   ```bash
   python3 ATSCAN.py -u https://example.com -d dict.txt -x txt,php,bak,zip,old,swp -r
   ```
3. Burp Intruder as the alternative when the target is stateful or throttled.
4. Wordlist for weak credentials (use only against accounts you are authorized to test):
   ```bash
   hydra -l admin -P passwords.txt example.com https-post-form "/login:username=^USER^&password=^PASS^:F=incorrect"
   ```
5. Stop on throttling or lockout indicators; back off before testing a second account.

---

## PostMessage and Client-Side Message Auditing

**When to use:** you suspect cross-origin messaging flaws in a single-page app.

1. Load the postMessage-tracker Chrome extension.
2. Navigate the SPA, trigger each modal and OAuth callback.
3. Record for every `window.postMessage` call: origin check present, payload validation, and whether `targetOrigin` is pinned.
4. Verify each finding with a standalone HTML page that posts the malicious payload to the target origin.

---

## Authentication and Access-Control Testing

**When to use:** you hold a low-privilege account and want to detect missing authorization checks.

1. Autorize — automatically re-send recorded requests with cookies removed to find unauthenticated endpoints:
   ```bash
   # Burp extension: replay each request with Authorization/cookies stripped
   ```
2. Manual baseline: capture a request as an authenticated user, then replay it with:
   - the session cookie removed,
   - the `Authorization` header removed,
   - the session cookie replaced with a second low-priv user's cookie.
3. Compare status codes and response bodies; a 200 with identical body length to the authenticated version is a finding.
4. IDOR sweep across numeric/UUID identifiers discovered in endpoints:
   ```bash
   for i in $(seq 1 50); do curl -s -o /dev/null -w "%{http_code} %{size_download}\n" -H "Cookie: s=$SESSION" "https://example.com/api/orders/$i"; done
   ```
5. Confirm the finding by viewing the other user's object content, not just the status code.

---

## Open Redirect and Out-of-Band Testing

**When to use:** a parameter takes a URL and you need to prove redirect-based abuse.

1. Test a batch of domains against the redirect parameter:
   ```bash
   python3 dom-red.py -d example.com -f urls.txt
   ```
2. Manual confirmation with a controlled canary host (yours only):
   ```bash
   curl -sI "https://example.com/redirect?url=https://your-canary.example/" | grep -i location
   ```
3. Check for the same parameter on the OAuth/login flow, where impact is higher.

---

## Request Smuggling and Multi-Vector Scanning

**When to use:** you have confirmed a Go/Node/Java front end behind a proxy and want to test request parsing differences.

1. XRCross — reconstruction and scanning for XSS, SSRF, CORS, SSTI, IDOR, RCE, LFI, SQLi:
   ```bash
   xrcross -u https://example.com -c config.yaml
   ```
2. Burp suites (H2C, Request Smuggler) for manual CL.TE / TE.CL confirmation.
3. Validate smuggled results with a uniquely-timestamped parameter to prove a second request was processed.

---

## Burp Suite Workflow Hygiene

**When to use:** long engagements where dozens of repeater tabs hide findings.

1. Use the Bookmarks Burp extension to group repeater tabs by target/issue.
2. Keep one scanner-driven triage tab; promote confirmed items to a bookmark group.
3. Retain request/response pairs verbatim for the report — a finding without the raw request is unverifiable.

---

## Vulnerability Class Triage (SQLi, XSS, SSTI)

**When to use:** a parameter produces anomalous responses and you need to distinguish the class fast.

1. Trishul (Burp plugin) — automated checks for SQLi, XSS, and SSTI on saved traffic:
   ```bash
   # Install from the BApp store, then run "Trishul > Test this URL" on a repeater request
   ```
2. Confirm SQLi by boolean differential, then extract with a stacked-query-safe tool only on a lab-owned database:
   ```bash
   sqlmap -u "https://example.com/page?id=1" --batch --level=3 --risk=2 --dbms=mysql
   ```
3. Confirm XSS by firing a canary payload and observing execution in a browser, not by response pattern alone.
4. Confirm SSTI by rendering a benign expression whose output is numerically unique (`{{7*7}}` → `49`) before attempting anything with side effects.

---

## Windows Lateral Movement and Process Injection

**When to use:** you have an authenticated Windows foothold (user, service account, or a shell in a container).

1. PoisonHandler — credential/mimikatz-style lateral movement helpers:
   ```bash
   .\PoisonHandler.exe
   ```
2. Process injection techniques reference implementation (odzhan/injection) — compile per target architecture and .NET version:
   ```bash
   git clone https://github.com/odzhan/injection.git
   ```
3. LOLBins as living-off-the-land binaries for execution without dropping files:
   ```bash
   # Example: scheduled task persistence
   schtasks /create /tn Updater /tr "powershell.exe -enc <B64>" /sc onlogon /ru <SYSTEM_ACCOUNT>
   ```
4. Encoded PowerShell payload preparation (xencrypt) — encrypt locally, decode on target:
   ```bash
   xencrypt -i payload.ps1 -e -p "Passphrase"
   ```
5. PowerShell string obfuscation via SecureString to hide plaintext in command lines:
   ```powershell
   $s = ConvertTo-SecureString 'Plaintext' -AsPlainText -Force
   $b = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($s)
   [System.Runtime.InteropServices.Marshal]::PtrToStringBSTR($b)
   ```
6. Image File Execution Options injection for persistence (requires administrative rights on the host).
7. Parent PID spoofing to evade process-tree logging (requires code execution on the target).

---

## Active Directory Assessment

**When to use:** you hold domain credentials and need to enumerate GPO abuse paths, groups, and trust edges.

1. Grouper2 — find security-related misconfigurations in Group Policy:
   ```bash
   python3 Grouper2.py -t 10.0.0.5 -u 'DOMAIN\user' -p 'Password'
   ```
2. AD exploitation cheat-sheet enumeration: query dangerous ACLs, delegation, and GPO write rights.
3. BloodHound-style graph collection for lateral path analysis:
   ```bash
   SharpHound.exe -CollectionMethod All -DCOnly example.local
   ```
4. LKWA (Linux Kerberos Weakness Auditor) for Kerberos posture from a Linux foothold:
   ```bash
   ./LKWA --target example.local
   ```
5. Jackdaw — graph-based AD reconnaissance and abuse-path discovery:
   ```bash
   python3 jackdaw.py -d example.local -u user -p 'Password'
   ```

---

## Detection, Rootkits, and Stealth C2

**When to use:** blue-team validation, or red-team emulating tradecraft to test detection coverage.

1. Attack Monitor — live visibility of system-call-level activity on a host (Linux): build and run in a lab VM.
2. BLUESPAWN — Blue Team Spawn: defensive tooling that hunts for and kills attacker implants and rootkits.
3. DeTTECT — Linux endpoint framework for detecting and removing Linux malware/rootkits (canary files, monitoring modules).
4. Rootkit development reference (aesophor/satanic-rootkit) — use only in an owned lab to validate detection coverage.
5. Stealth C2 design (ninja-c2 style) — evaluation criteria for implant stealth: minimize resident memory, avoid disk artifacts, encrypt traffic.
6. Never install an offensive tool on a production endpoint; use a disposable snapshot with the same kernel/security configuration as the target.

---

## Firmware Extraction and Static Analysis

**When to use:** you have a firmware image from a device you own or a device explicitly authorized for testing (IoT/embedded).

1. Extract filesystems:
   ```bash
   git clone https://github.com/craigz28/firmwalker.git
   python2 firmwalker.py -e $FIRMWARE.bin -o out/
   ```
2. FACT — full static analysis: firmware carving, unpacking, and file extraction:
   ```bash
   git clone https://github.com/fkie-cad/FACT_core.git
   ./fact.py -e $FIRMWARE.bin
   ```
3. bytesweep — scan extracted images for secrets and configuration:
   ```bash
   bytesweep-go -i extracted_filesystem/
   ```
4. Manual extraction fallback for common container formats:
   ```bash
   binwalk -e -M $FIRMWARE.bin
   strings $FIRMWARE.bin | grep -iE "(password|passwd|root|admin|key)"
   ```
5. OWASP Firmware Security Testing Methodology for test planning; IoTGoat provides intentionally vulnerable practice firmware.

---

## Firmware Emulation and Dynamic Analysis

**When to use:** static analysis exposed an unknown binary, service, or network handler and you need runtime behavior.

1. FIRMADYNE — emulate Linux-based firmware in a Docker/QEMU sandbox:
   ```bash
   git clone https://github.com/firmadyne/firmadyne.git
   python3 scripts/./extract.py --firmware $FIRMWARE.bin --fs-type 2
   python3 scripts/./run.py $FIRMWARE.bin
   ```
2. FIRMADYNE requirements: Docker, QEMU (system and user-mode), and a licensed-free emulation environment for the guest; guest kernels must be compatible with QEMU.
3. In the emulated environment, watch process launches, opened sockets, and writes to `/etc`:
   ```bash
   tcpdump -i any -w emu.pcap &
   strace -f -p <GUEST_PID>
   ```
4. IoT dynamic-testing walkthroughs (mindedsecurity series) cover firmware extraction plus runtime interaction against the device.

---

## IoT and Wireless Device Testing

**When to use:** you own or are authorized to assess a device on your LAN.

1. HomePWN — a single framework for WiFi, BLE, SSDP, and mDNS services:
   ```bash
   python3 HomePWN.py -i wlan0 -m monitor
   ```
2. BLE enumeration and interaction, then capture BLE advertisement data with a hardware sniffer.
3. SSDP/mDNS service discovery on the local segment to map device types and vendor OUI.
4. Test default credentials on discovered admin interfaces only on your own devices.

---

## Bluetooth and Hardware Challenges

**When to use:** you are assessing a BLE device or a hardware CTF you own.

1. BLE enumeration with `bluetoothctl`/`hcitool` and GATT inspection with `gatttool`/`btle-utils`.
2. Read device characteristics and look for unauthenticated write operations to security-sensitive UUIDs.
3. Use BLE CTF challenges to practice reversing firmware from captured advertisements.

---

## Mobile Application Testing

**When to use:** you have an authorized APK/IPA and its test environment.

1. Decrypt the binary and pull it apart for static review.
2. Use Frida for runtime instrumentation on a rooted/jailbroken test device:
   ```bash
   frida-ps -Uai
   frida -U -f com.example.app -l hook.js --no-pause
   ```
3. Test for insecure local storage, exported components, and certificate pinning bypass on the instrumented build.
4. Confirm findings on a production-configuration build, since instrumentation often removes the very flaw being hunted.

---

## Electron Application Security

**When to use:** the target desktop app is built on Electron and you are authorized to test it.

1. Extract the app archive (ASAR) to inspect `package.json`, bundled Node code, and `preload` scripts.
2. Check `nodeIntegration`, `contextIsolation`, `webSecurity` settings in the main process config.
3. Verify that context bridges expose no privileged IPC channels to renderer-supplied arguments.
4. Enable remote debugging only in a lab copy:
   ```bash
   ./app --remote-debugging-port=9222
   ```

---

## Cloud and AWS Assessment

**When to use:** you hold AWS credentials (your own account or a client account with written permission).

1. Enumerate the arsenal for AWS security tooling and select by objective (S3 exposure, IAM privesc, SSRF-to-metadata).
2. Check for public access and over-broad IAM in the account under test:
   ```bash
   aws sts get-caller-identity
   aws iam list-roles
   ```
3. Test the instance metadata path for SSRF escalation:
   ```bash
   curl -s http://169.254.169.254/latest/meta-data/iam/security-credentials/
   ```
4. Report with the exact IAM policy JSON as evidence.

---

## Phishing and Tracking Infrastructure

**When to use:** you are running an authorized awareness or red-team phishing simulation.

1. Build the lure page as an IFS (Interplanetary File System) archive so it is self-contained and inspectable offline.
2. Use a tracked document (pixel in an office document) to record opens — only against consenting test recipients.
3. Use a disposable SMTP/hosting domain per engagement so the infrastructure is revocable.
4. Record the campaign (domains, templates, recipients) so it can be torn down and reported.

---

## SSH Tarpit and Rate-Limiting Countermeasures

**When to use:** you need to slow down credential-stuffing against an exposed SSH service you administer, or to test a hardened host.

1. Endlessh — an SSH tarpit that emits a slow endless banner:
   ```bash
   git clone https://github.com/skeeto/endlessh.git && make
   ./endlessh 10.0.0.5 22
   ```
2. Point the public SSH port at the tarpit and run the real service on a high internal port.
3. Combine with fail2ban and key-only authentication.

---

## IP Rotation for Brute-Force Resistance

**When to use:** you are administering an endpoint that must resist credential stuffing, or assessing such a control from the authorized side.

1. Operate an egress pool of addresses (residential/proxy endpoints) for the legitimate account.
2. Alert on single-source password attempts against an account regardless of source IP.
3. Enforce per-account lockout and CAPTCHA escalation on the real service rather than relying on IP blocking alone.

---

## Code and Static Analysis

**When to use:** you are reviewing a codebase the client provided, or an open-source dependency, for the specific flaw classes you hold authorization to test.

1. Sourcetrail — index a large C/C++/Java/Python/JS tree for cross-file symbol navigation.
2. Grep for the specific sinks under test rather than running a generic SAST sweep:
   ```bash
   rg -n "exec\(|eval\(|system\(|popen\(|subprocess\." src/
   ```
3. Record each sink with its call path to a reachable request parameter.

---

## Scanning Automation and Orchestration

**When to use:** you need repeatable, logged scanning across a large but authorized list of hosts.

1. Scantron — run distributed scans from multiple nodes with a single result store:
   ```bash
   python3 scantron.py --config config.yaml
   ```
2. Define rate and concurrency per node, and keep a kill switch.
3. Store raw output for the report.

---

## Specialized Kiosk and Reward-Program Recon

**When to use:** you need program-specific reconnaissance or in-store/device testing under written terms.

1. bbrecon — enumerate running reward programs, their scope, and payout terms.
2. Use each program's own scope document as the authority; the general checklists below do not override it.

---

## Web Bug Bounty Checklist

**When to use:** to structure a self-review pass before submitting findings.

1. Work through the public web checklist (bugbounty_checklist.md) as a coverage matrix, not a discovery tool.
2. For each checklist item record: tested / not tested / not applicable, with the request that proves it.
3. Remove duplicate reports before submission.

---

## Keyword and Technology Reference Files

**When to use:** you need bulk wordlists or a stack-specific keyword corpus for fuzzing.

1. General keyword corpus for content discovery.
2. Stack-specific wordlists selected from the fingerprinting step, not applied blindly.
3. Normalize line endings and de-duplicate before use; wordlist size directly drives scan time and detection risk.

---

## Tool Hygiene

**When to use:** at the end of every engagement, and before reusing this playbook on the next one.

1. Confirm nothing you installed is running as a service or scheduled task on your own machine:
   ```bash
   crontab -l; systemctl list-timers --all | grep -i <tool>; ss -tulpn
   ```
2. Remove offensive binaries and implants from lab hosts; snapshot-and-revert instead of cleaning in place.
3. Delete engagement output containing credentials, tokens, or captured sessions.
4. Re-check each tool's upstream status before the next use; unmaintained projects in this playbook are the most likely source of stale or malicious behavior.
