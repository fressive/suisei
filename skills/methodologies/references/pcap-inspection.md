# PCAP Inspection Field Playbook

Scope: analyze a captured packet file, extract credentials/files/host artifacts, detect exploits and malware, and pivot from raw packets to structured traffic metadata.

## Format Handling and Repair (PCAP vs PCAPNG)

**When to use:** First action on any new capture file — determine whether the file is classic PCAP or PCAPNG, and repair it if the header is broken.

| Condition | Action | Precondition |
|---|---|---|
| Tool errors on open | Check format; convert PCAPNG → PCAP | Wireshark / `editcap` |
| Header corrupt | Repair before parsing | Online repair service |
| Capture is PCAPNG | Convert to PCAP for legacy tools | `editcap` from Wireshark |

1. Identify the format and test openability.

```bash
file capture.pcap
capinfos capture.pcap
```

2. Convert PCAPNG to PCAP (Wireshark's `editcap`):

```bash
editcap -F pcap capture.pcapng capture.pcap
```

3. If the pcap header is broken, repair it with the online pcapfix service: `http://f00l.de/hacking/pcapfix.php` — upload the file, retrieve the fixed version, re-test with `capinfos`.

## Capture Metadata (capinfos)

**When to use:** Before deep analysis — get packet counts, time span, capture duration, and file size to scope the investigation.

```bash
capinfos capture.pcap
```

## Payload Search with ngrep

**When to use:** Fast regex sweep of packet payloads across a capture, e.g. finding HTTP requests to a specific host.

Preconditions: `ngrep` installed; `-I` requires a pcap-compatible capture file (use a converted PCAP).

```bash
ngrep -I packets.pcap "^GET" "port 80 and tcp and host 192.168 and dst host 192.168 and src host 192.168"
```

Pattern is a POSIX regex; the second argument is a BPF filter applied before matching.

## Browser-Based Analysis (A-Packets)

**When to use:** No local tooling available, or you need a quick independent view of the capture contents.

1. Open `https://apackets.com/`.
2. Upload the capture; review protocol breakdown, sessions, and extracted artifacts in-browser.
3. Export anything of interest locally for deeper offline analysis.

## Online Reputation Triage

**When to use:** You need to know whether IPs/domains/hashes seen in the capture are known-bad, before spending time on manual triage.

1. Submit the capture (or the extracted IOCs) to a multi-engine sandbox for verdict and detections:
   - `www.virustotal.com`
   - `www.hybrid-analysis.com`
2. For IOC lookups across historical corpora, use `PacketTotal` — upload the pcap or query the indicators it exposes.
3. Record the verdicts as leads only; confirm with local signatures (§Suricata) and manual analysis.

## Xplico Framework

**When to use:** Server-side bulk extraction of mail, HTTP, VoIP, FTP, TFTP payloads from a capture, on a Unix host.

Preconditions: Ubuntu/Debian, `apt-key` available (older releases only — modern distros need the keyring file), root.

Install:

```
sudo bash -c 'echo "deb http://repo.xplico.org/ $(lsb_release -s -c) main" /etc/apt/sources.list'
sudo apt-key adv --keyserver keyserver.ubuntu.com --recv-keys 791C25CE
sudo apt-get update
sudo apt-get install xplico
```

Run:

```
/etc/init.d/apache2 restart
/etc/init.d/xplico start
```

Operate:

1. Access `127.0.0.1:9876` with credentials `xplico:xplico`.
2. Create a new **case**.
3. Create a new **session** inside that case.
4. Upload the pcap file to the session; extract artifacts per source IP.

## NetworkMiner

**When to use:** Windows workstation triage — reassemble extracted files, images, email, and plaintext passwords from a capture, plus host/asset aggregation.

Preconditions: Windows host. Free edition is Windows-only; extract the download and run the GUI, then load the pcap.

## NetWitness Investigator

**When to use:** Interactive network-session triage of suspected malicious activity, Windows environment.

Preconditions: Windows; vendor freeware obtained through the vendor's contact form.

1. Download and install the freeware build.
2. Load the capture, build sessions, pivot on hosts/users to spot anomalous flows.

## BruteShark

**When to use:** Bulk credential and session extraction across many protocols from a single capture.

Preconditions: BruteShark installed (Python-based tool; use the release build matching your OS).

Capabilities to drive:

| Module | Output |
|---|---|
| HTTP, FTP, Telnet, IMAP, SMTP | Plaintext credentials |
| Kerberos, NTLM, CRAM-MD5, HTTP-Digest | Auth hashes exported for Hashcat |
| Network mapper | Node/user relationship graph |
| DNS | Query extraction |
| TCP/UDP reconstruction | Rebuilt streams |
| File extraction | Carved files from streams |

1. Import the pcap into the BruteShark GUI.
2. Run the credential modules; export hash lists for offline cracking.
3. Review the network mapper output to enumerate hosts and users.

## PCredz

**When to use:** Targeted credential extraction from a stored pcap or a live interface when you only need creds, not a full session graph.

Preconditions: `pip install pcredz`.

```bash
pcredz -l <capture-file>
```

## File Carving from Streams

**When to use:** The capture contains transferred binaries/documents (HTTP, FTP, TFTP) and you need them on disk for malware analysis.

1. Extract embedded transfers with a carving toolset (e.g. foremost/scalpel/binwalk) over the reassembled traffic.
2. Hash every recovered file (`md5sum`, `sha256sum`) and record source 5-tuple.
3. Submit recovered files to a sandbox for detonation; correlate hash with network IOCs.

## Suricata Offline Detection

**When to use:** Run an IDS ruleset against a capture to find exploits, C2, and malware signatures.

Preconditions: Suricata ≥ 4.x; Emerging Threats open ruleset; checksum validation disabled for offline replays with `-k none`.

Install and rule setup:

```
apt-get install suricata
apt-get install oinkmaster
echo "url = http://rules.emergingthreats.net/open/suricata/emerging.rules.tar.gz" >> /etc/oinkmaster.conf
oinkmaster -C /etc/oinkmaster.conf -o /etc/suricata/rules
```

Replay the capture:

```
suricata -r packets.pcap -c /etc/suricata/suricata.yaml -k none -v -l log
```

Flags: `-r` offline pcap replay, `-k none` skip checksum validation, `-v` verbose, `-l` log directory. Read alerts from `log/eve.json` / `log/fast.log`.

## YaraPCAP (YARA over HTTP streams)

**When to use:** The capture carries HTTP-downloaded files and you need content-based (YARA) classification rather than network signatures.

Preconditions: `yara` installed, YaraPCAP tool available, a rules file.

1. Point YaraPCAP at the pcap; it extracts HTTP streams, optionally decompresses gzip bodies, and scans the recovered files with YARA.
2. Read `report.txt` for rule hits.
3. Save matching files to the output directory for triage.

## Zeek Log Analysis

**When to use:** You have (or can produce) Zeek structured logs — needed for beaconing, long-connection, and DNS-tunneling analysis that raw packet tools cannot express.

Preconditions: Zeek to produce logs (`conn.log`, `dns.log`, ...) or a converted pcap; `zeek-cut` for field extraction; RITA for statistical analysis.

| Question | Log | Tool |
|---|---|---|
| Longest / heaviest connections | `conn.log` | zeek-cut + sort/awk |
| Beaconing | `conn.log` | RITA |
| DNS queries / tunneling | `dns.log` | zeek-cut, RITA |

### Connection statistics with zeek-cut

```bash
#Get info about longest connections (add "grep udp" to see only udp traffic)
#The longest connection might be of malware (constant reverse shell?)
cat conn.log | zeek-cut id.orig_h id.orig_p id.resp_h id.resp_p proto service duration | sort -nrk 7 | head -n 10

10.55.100.100 49778 65.52.108.225 443 tcp - 86222.365445
10.55.100.107 56099 111.221.29.113 443 tcp - 86220.126151
10.55.100.110 60168 40.77.229.82 443 tcp - 86160.119664

#Improve the metrics by summing up the total duration time for connections that have the same destination IP and Port.
cat conn.log | zeek-cut id.orig_h id.resp_h id.resp_p proto duration | awk 'BEGIN{ FS="\t" } { arr[$1 FS $2 FS $3 FS $4] += $5 } END{ for (key in arr) printf "%s%s%s\n", key, FS, arr[key] }' | sort -nrk 5 | head -n 10

10.55.100.100 65.52.108.225 443 tcp 86222.4
10.55.100.107 111.221.29.113 443 tcp 86220.1
10.55.100.110 40.77.229.82 443 tcp 86160.1

#Get the number of connections summed up per each line
cat conn.log | zeek-cut id.orig_h id.resp_h duration | awk 'BEGIN{ FS="\t" } { arr[$1 FS $2] += $3; count[$1 FS $2] += 1 } END{ for (key in arr) printf "%s%s%s%s%s\n", key, FS, count[key], FS, arr[key] }' | sort -nrk 4 | head -n 10

10.55.100.100 65.52.108.225 1 86222.4
10.55.100.107 111.221.29.113 1 86220.1
10.55.100.110 40.77.229.82 134 86160.1

#Check if any IP is connecting to 1.1.1.1
cat conn.log | zeek-cut id.orig_h id.resp_h id.resp_p proto service | grep '1.1.1.1' | sort | uniq -c

#Get number of connections per source IP, dest IP and dest Port
cat conn.log | zeek-cut id.orig_h id.resp_h id.resp_p proto | awk 'BEGIN{ FS="\t" } { arr[$1 FS $2 FS $3 FS $4] += 1 } END{ for (key in arr) printf "%s%s%s\n", key, FS, arr[key] }' | sort -nrk 5 | head -n 10
```

### Beaconing and long connections with RITA

```bash
# RITA
#Something similar can be done with the tool rita
rita show-long-connections -H --limit 10 zeek_logs

+---------------+----------------+--------------------------+----------------+
| SOURCE IP | DESTINATION IP | DSTPORT:PROTOCOL:SERVICE | DURATION |
+---------------+----------------+--------------------------+----------------+
| 10.55.100.100 | 65.52.108.225 | 443:tcp:- | 23h57m2.3655s |
| 10.55.100.107 | 111.221.29.113 | 443:tcp:- | 23h57m0.1262s |
| 10.55.100.110 | 40.77.229.82 | 443:tcp:- | 23h56m0.1197s |

#Get connections info from rita
rita show-beacons zeek_logs | head -n 10
Score,Source IP,Destination IP,Connections,Avg Bytes,Intvl Range,Size Range,Top Intvl,Top Size,Top Intvl Count,Top Size Count,Intvl Skew,Size Skew,Intvl Dispersion,Size Dispersion
1,192.168.88.2,165.227.88.15,108858,197,860,182,1,89,53341,108319,0,0,0,0
1,10.55.100.111,165.227.216.194,20054,92,29,52,1,52,7774,20053,0,0,0,0
0.838,10.55.200.10,205.251.194.64,210,69,29398,4,300,70,109,205,0,0,0,0
```

### DNS analysis

```bash
#Get info about each DNS request performed
cat dns.log | zeek-cut -c id.orig_h query qtype_name answers

#Get the number of times each domain was requested and get the top 10
cat dns.log | zeek-cut query | sort | uniq | rev | cut -d '.' -f 1-2 | rev | sort | uniq -c | sort -nr | head -n 10

#Get all the IPs
cat dns.log | zeek-cut id.orig_h query | grep 'example\.com' | cut -f 1 | sort | uniq -c

#Sort the most common DNS record request (should be A)
cat dns.log | zeek-cut qtype_name | sort | uniq -c | sort -nr

#See top DNS domain requested with rita
rita show-exploded-dns -H --limit 10 zeek_logs
```

## Specialized Capture Triage

**When to use:** The capture's protocol dictates a dedicated workflow.

| Capture content | Focus |
|---|---|
| DNS C2 traffic (DNSCat pattern) | Query/response length and timing regularity, tunneling indicators |
| 802.11 (monitor mode) | Per-packet radiotap headers, SSID/BSSID, management-frame replay, deauth floods |
| USB HID traffic | Keystroke reconstruction from HID reports |

1. DNS C2: pull `dns.log` fields per domain; high-entropy subdomain labels + fixed request size → tunneling. Cross-check with `rita show-exploded-dns`.
2. WiFi: convert to PCAP if needed, then filter on the radiotap/wlan layer in Wireshark; enumerate APs, clients, and injected frames.
3. USB keystrokes: decode HID report descriptors from the captured payload, map report bytes to keycodes, reconstruct typed text.

## Wireshark Operational Notes

**When to use:** Default interactive analyzer for any capture; use display filters and follow-stream features as the primary manual technique.

1. Open the capture; check for malformed/short frames and checksum errors before trusting content.
2. Use `tshark`/`wireshark` display filters for protocol pivoting (e.g. `http.request`, `tls.handshake.extensions_server_name`, `dns.qry.name`).
3. Follow TCP/UDP and TLS streams to reconstruct transferred objects.
4. Export objects/files from the stream dissection pane for further carving or malware analysis.
