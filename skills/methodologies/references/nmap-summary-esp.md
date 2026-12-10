# Nmap Field Playbook — Network Enumeration

## Baseline reconnaissance sweep

**When to use:** First action on any assigned range; establishes live hosts, open ports, service versions, and OS in one pass.

**Preconditions:** Raw sockets need root or `CAP_NET_RAW` (`sudo` / `setcap cap_net_raw+ep $(which nmap)`). `-sS`, `-O`, `-sn`, `-sU` need privileges; `-sT` does not.

```bash
nmap -sV -sC -O -n -oA nmapscan 192.168.0.1/24
```

Actions:
1. Run the sweep with `-n` first when names add no value — it removes DNS latency and avoids leaking lookups to third-party resolvers.
2. Keep `-oA` (all formats) so results are parseable and resumable later.
3. Add `-p-` only after the fast pass; full port range on a /24 is slow.

---

## Target specification

**When to use:** You have a list of hosts from a ticket, an asset tracker, or a prior enumeration step.

1. Explicit hosts or CIDR:

```bash
nmap -sS -sV 10.10.10.10 10.10.10.0/24
```

2. File of IPs:

```bash
nmap -sS -sV -iL list_IPs
```

3. Random hosts (noise generation for a range):

```bash
nmap -sS -iR 50 --exclude 10.10.10.5 --excludefile excluded.txt 10.10.10.0/24
```

4. Resolver caveat: `-n` disables resolution, `-R` forces it always. `--system-dns` uses the OS resolver instead of Nmap's stub resolver — reach for it when `/etc/hosts`, split-DNS, or resolver plugins disagree with Nmap's own queries. It is slower; since Nmap 7.96 forward lookups are parallel anyway, so treat it as a compatibility switch, not a speed switch.

```bash
nmap -sV --system-dns 10.10.10.10
nmap -sV --dns-servers 10.10.10.2 -sL 10.10.10.0/24
```

---

## Host discovery phase

**When to use:** You need to know which addresses are live before spending scan time on ports.

**Precondition:** Nmap's default discovery probes are `-PA80 -PS443 -PE -PP`.

| Flag | Behavior | Use when |
|---|---|---|
| `-sL` | DNS-only, no packets | Confirm whether a /24 belongs to you |
| `-Pn` | Skip discovery entirely | You know every host is up; risks false "closed" reads |
| `-sn` | Host discovery only, no port scan | Enumerate a /24 stealthily; needs root for raw SYN/ARP |
| `-PR` | ARP ping (default on local LAN) | Fastest liveness check in your own subnet |
| `-PS` | TCP SYN probe, port 80 default | Firewalled hosts that drop ICMP |
| `-PA` | TCP ACK probe, port 80 default | Combine with `-PS` for better coverage |
| `-PU` | UDP probe to a normally-closed port | Hosts where only UDP is answered |
| `-PE` / `-PP` / `-PM` | ICMP echo / timestamp / address-mask | General liveness |
| `-PY` | SCTP INIT, port 80 default | SCTP-based services |
| `-PO` | IP protocol ping (1, 2, 4 default) | Targets that respond to odd protocol headers |

```bash
nmap -sn 192.168.0.0/24
nmap -Pn -sS -sV 10.10.10.0/24
```

---

## Port selection

**When to use:** Every scan. Default is the top 1000 ports; `-F` is the top 100.

| Syntax | Meaning |
|---|---|
| `-p-` | Ports 1-65535 |
| `-p 20-30,80,443,1024-` | Explicit list and ranges |
| `-p U:53,T:21-25,80,139,S:9` | Protocol-qualified ports |
| `--top-ports <n>` | N highest-frequency ports from nmap-services |
| `--port-ratio <r>` | Ports whose frequency ratio exceeds r (0-1) |
| `-F` | Top 100 ports |
| `-r` | Ascending port order instead of random |

Note: `-p all` is **not** documented syntax — use `-p-`.

```bash
nmap -sS -p 22,80,443,3389 10.10.10.10
nmap -sS --top-ports 100 10.10.10.10
nmap -sS --port-ratio 0.001 10.10.10.10
nmap -sS -p '[-1024]' 10.10.10.10
```

Precondition for the bracketed form: it selects ports ≤1024 that are listed in `nmap-services`; quote it in the shell.

---

## Service and version detection

**When to use:** After open ports are known, to map services, versions, and likely vulns.

**Preconditions:** `-sV` intensity default 7; `--version-intensity` accepts 0-9.

| Flag | Effect |
|---|---|
| `--version-intensity <0-9>` | Probe intensity; lower = fewer, likelier probes |
| `--version-light` | Alias for intensity 2; use on large or slow UDP ranges |
| `--version-all` | Alias for intensity 9; for services answering only rare probes |
| `--allports` | Version-detect ports excluded from nmap-service-probes (notably TCP/9100) — printers or raw listeners may print the probe payload |

```bash
nmap -sV --version-light -sU -p 53,161,162,67,68 10.10.10.0/24
nmap -sV --version-all -p 9100 10.10.10.20
```

Since Nmap 7.94, `-sU` and `-sV` share the same `nmap-service-probes` payload source, so a UDP reply from the scan phase feeds version matching directly — `-sU -sV --version-light` is a good first pass against large or lossy ranges. Since 7.94, `-sV` also probes UDP services hidden behind DTLS (modern ICS/management gear).

---

## OS detection

**When to use:** You need to target exploits or hardening advice by platform.

**Preconditions:** Best results need at least one open and one closed port on the host.

```bash
nmap -O 10.10.10.10
nmap -O --osscan-limit 10.10.10.0/24
nmap -O --osscan-guess 10.10.10.10
```

`--osscan-limit` skips prediction when the open+closed condition is unmet (saves time). `--osscan-guess` pushes harder when detection is imperfect.

---

## TCP scan techniques

**When to use:** Choosing how the TCP handshake is performed depends on firewall posture and desired stealth.

| Flag | Behavior | Notes |
|---|---|---|
| `-sS` | SYN, no connection completed | Default when privileged; minimal trace |
| `-sT` | Full TCP connect | Works unprivileged; leaves trace in logs |
| `-sN` / `-sX` / `-sF` | Null / Xmas / FIN | Stealthy FIN-based; unreliable on Windows, Cisco, BSDI, OS/400 |
| `-sM` | Maimon (FIN+ACK) | Historically for BSD; often returns all closed |
| `-sA` | ACK | Firewall detection; open/closed both answer RST |
| `-sW` | Window | Distinguishes open vs closed by window value (open = non-zero window) |
| `-sY` | SCTP "leaves no log" | SCTP equivalent of SYN scan |
| `-sZ` | SCTP cookie-echo | Passes some firewalls INIT fails; cannot separate filtered from open |
| `-sO` | IP protocol scan | Sends malformed/empty headers to infer state |

Responses for FIN-family scans: open|filtered = no reply, closed = RST, filtered = ICMP unreachable.

```bash
nmap -sS -p- 10.10.10.10
nmap -sT -sV 10.10.10.10
nmap -sF -p 1-1024 10.10.10.10
nmap -sA -p 1-1024 10.10.10.10
```

`-sW` sanity check: all-closed means it is not working; a few open means it works; many open and few closed means it is inverted.

---

## UDP scanning

**When to use:** DNS, SNMP, DHCP, and other UDP services; often the highest-yield but slowest phase.

**Preconditions:** Root for `-sU`. Expect long runtimes; filtered ports consume the timeout budget.

State meanings: open = reply, closed = ICMP port unreachable, filtered = other ICMP, open|filtered = no reply.

```bash
nmap -sU -sV --version-light -p 53,161,162,67,68 10.10.10.0/24
```

---

## Miscellaneous scan modes

**When to use:** Specific protocol or routing requirements.

```bash
nmap -sO -p- 10.10.10.10
nmap -6 -sS -sV 10.10.10.0/64
nmap -A 10.10.10.10
```

`-A` = `-O -sV -sC --traceroute` in one shot.

### FTP bounce scan

**When to use:** Rarely; scanning a host through a third-party FTP server.

**Preconditions:** The relay FTP server must still allow `PORT` command bounce — nearly all modern FTP servers block this, so expect no practical use.

```bash
nmap -b <ftp-relay-host> 10.10.10.10
```

### Idle scan

**When to use:** You want the source IP hidden and you know the target's firewall does not block a specific "zombie" IP.

**Preconditions:** A host on the same network as the target that increments IP IDs and is reachable; only works against a target that is not too busy.

```bash
nmap -sI <zombie-ip> 10.10.10.10
```

Find candidates with the `ipidseq` script:

```bash
nmap -p 80 --script=auxiliary/scanner/ip/ipidseq 192.168.0.0/24
```

### Bad checksum scan

**When to use:** Detecting firewalls that respond to malformed packets.

```bash
nmap --badsum -p 80 10.10.10.10
```

---

## NSE scripts

**When to use:** Post-port-scan enrichment — auth checks, discovery, and known-vuln probing.

**Preconditions:** `-sC` runs the `default` category. Script execution is a network action; intrusive categories may alter target state.

Categories: `auth`, `broadcast`, `default`, `discovery`, `dos`, `exploit`, `external`, `fuzzer`, `intrusive`, `malware`, `safe`, `version`, `vuln`.

```bash
nmap -sC -sV 10.10.10.10
nmap --script vuln -sV 10.10.10.10
nmap --script safe -p 80 10.10.10.10
nmap --script=http-*,ssl-cert -sV 10.10.10.10
nmap --script "default or safe" -sV 10.10.10.10
nmap --script "(default or safe or intrusive) and not http-*" -sV 10.10.10.10
nmap --script=vulscan --script-args vulscandb=cve.csv 10.10.10.10
nmap --script=vulscan --script-args vulscandb=cve.csv -sV 10.10.10.10
```

Script selection and arguments:

| Flag | Purpose |
|---|---|
| `--script <file\|category\|dir\|expr>[,...]` | Choose scripts |
| `--script-args <n1>=<v1>,<n2>={<v3>=<v3>}` | Pass arguments |
| `--script-args-file <file>` | Read args from file |
| `--script-help <expr>` | Preview matching scripts, e.g. `--script-help="http-*"` |
| `--script-trace` | Show script progress |

Operator habit: run `--script-help` before any non-default category, and treat `dos`, `exploit`, `fuzzer`, `malware`, and `intrusive` as authorized-only.

---

## Timing and rate control

**When to use:** Tuning for unstable networks, IDS thresholds, or large address spaces.

| Flag | Effect |
|---|---|
| `-T0`..`-T5` | Overall aggression preset (paranisy → insane) |
| `--min-hostgroup` / `--max-hostgroup` | Hosts per parallel scan block (default 256 on a class C) |
| `--min-parallelism` / `--max-parallelism` | Probe parallelism; Nmap auto-controls, so only intervene when needed |
| `--min-rtt-timeout` / `--max-rtt-timeout` / `--initial-rtt-timeout` | RTT assumptions |
| `--max-retries <n>` | Retry count |
| `--host-timeout <time>` | Per-host time budget (`900000ms`, `900`, `900s`, `15m` all equivalent) |
| `--scan-delay` / `--max-scan-delay` | Delay between probes per host |
| `--min-rate` / `--max-rate` | Packets per second |
| `--defeat-rst-ratelimit` | Faster on filtered/closed ports whose RSTs are rate-limited |

```bash
nmap -sS -T4 -p- --max-retries 2 --host-timeout 15m 10.10.10.0/24
nmap -sS --scan-delay 100ms --max-scan-delay 500ms 10.10.10.0/24
```

Preset internals:

| Preset | Values |
|---|---|
| `-T0` | 1 port at a time, 5-minute wait |
| `-T1` / `-T2` | ~15s / ~0.4s between tests |
| `-T3` | Default (parallel) |
| `-T4` | max-rtt 1250ms, min-rtt 100ms, initial-rtt 500ms, retries 6, max-delay 10ms |
| `-T5` | max-rtt 300ms, min-rtt 50ms, initial-rtt 250ms, retries 2, host-timeout 15m, max-delay 5ms |

Note: the `-T4`/`-T5` scan-delay caps apply to TCP and SCTP scans, not UDP scans.

---

## Firewall and IDS evasion

**When to use:** The target filters your probes, or you need to hide the scan origin.

| Flag | Effect | Precondition |
|---|---|---|
| `-f` | Fragment packets into 8-byte pieces after the header | Version scanning and NSE scripts do not support fragmentation; do not combine with `--mtu` |
| `--mtu <n>` | Custom fragment size, offset multiple of 8 | Same as `-f`; mutually exclusive with it |
| `-D <decoys>` | Decoy source IPs, `ME` for your real IP | Decoys do not work with TCP version detection without a completed connection; on a LAN use genuinely live IPs |
| `-S <ip>` | Force source IP | Use when Nmap mis-detects your address |
| `-e <iface>` | Bind to an interface | Multiple NICs / VPN interfaces |
| `--source-port <port>` / `-g <port>` | Fixed source port | Some firewalls trust traffic by source port (53, 20) |
| `--randomize-hosts` | Randomize host ordering | Makes the sweep less patterned |
| `--spoof-mac <mac\|prefix\|vendor>` | Spoof source MAC (Apple, 0020F2, deadbeefcafe) | L2-only contexts |

```bash
nmap -D RND:10 10.10.10.10
nmap -D 10.10.10.200,10.10.10.201,ME 10.10.10.10
nmap -e eth0 -S 10.10.10.5 10.10.10.10
nmap --source-port 53 10.10.10.10
nmap -f -p 80 10.10.10.10
```

Put 5-6 decoys before `ME` to fully mask your real address.

---

## Packet payload crafting

**When to use:** You need a specific byte sequence or length on the wire to trigger a service response.

| Flag | Effect |
|---|---|
| `--data <hex>` | Hex payload, e.g. `0xdeadbeef` |
| `--data-string <str>` | Literal string payload |
| `--data-length <n>` | Send headers plus N random bytes |
| `--ip-options` | Craft the IP header options field |
| `--ttl <value>` | Set IP TTL |
| `--packet-trace` | Dump sent/received packets (also `--version-trace`, `--script-trace`) |

```bash
nmap --data 0xdeadbeef -p 80 10.10.10.10
nmap --data \xCA\xFE\x09 -p 80 10.10.10.10
nmap --data-string "Scan conducted by Security Ops, extension 7192" -p 80 10.10.10.10
nmap --data-length 64 -p 80 10.10.10.10
```

---

## Output formats and parsing

**When to use:** Every scan — decide the sink before you start.

| Flag | Output | Use for |
|---|---|---|
| `-oN <file>` | Normal text | Human reading; required for `--resume` |
| `-oX <file>` | XML | Machine parsing; new features land here first |
| `-oG <file>` | Greppable | Deprecated; keep only if a legacy parser needs it |
| `-oA <file>` | All except `-oS` | Default choice for a general sweep |
| `-oS <file>` | Script kiddie output | Avoid |
| `--webxml` | XML styled with the hosted nmap.xsl | Open scan.xml as HTML on another host |
| `--stylesheet <path\|url>` | Custom XSL stylesheet | `--webxml` is just a shortcut to the official one |
| `--resume <file>` | Resume an interrupted scan from `-oN`/`-oG` | Requires `-oN`; not usable with `-oX` |

```bash
nmap -sV -oX - 10.10.10.0/24
nmap -sV --webxml -oX scan.xml 10.10.10.10
nmap -sV -oA scan 10.10.10.0/24
```

---

## Reporting and runtime control

**When to use:** Interpreting results and steering a long-running scan.

1. Verbosity and debugging: `-v` (level), `-d` (level), `--reason` (why a host/state is reported), `--stats-every <time>` (progress), `--open` (only open, open|filtered, unfiltered).
2. Live keys while a scan runs: `v`/`V` adjust verbosity, `d`/`D` adjust debug level, `p`/`P` toggle packet tracing, `?` prints the interaction help screen.

```bash
nmap -sV --reason --stats-every 10s -oA scan 10.10.10.0/24
nmap -sS --open -p- 10.10.10.10
```

---

## Version-to-vulnerability enrichment

**When to use:** Turning a version banner into a shortlist of likely CVEs.

**Preconditions:** Vulscan needs its databases downloaded into the Nmap scripts folder. Official `vulners` needs internet access. Hits inherit the accuracy of `-sV` — validate manually when the banner is generic or proxied.

Vulscan install:

```bash
wget http://www.computec.ch/projekte/vulscan/download/nmap_nse_vulscan-2.0.tar.gz
tar -xzvf nmap_nse_vulscan-2.0.tar.gz
sudo cp -r vulscan/ /usr/share/nmap/scripts/
```

Place the CSV databases in `/usr/share/nmap/scripts/vulscan/` (scipvuldb.csv, cve.csv, osvdb.csv, securityfocus.csv, securitytracker.csv, xforce.csv, exploitdb.csv, openvas.csv).

Usage:

```bash
sudo nmap -sV --script=vulscan
sudo nmap -sV --script=vulscan --script-args vulscandb=cve.csv
nmap -sV --script vulners --script-args mincvss=7.0
```

`vulners` is categorized `safe`, `external`, `vuln`.

---

## Tuning service-probe timeouts

**When to use:** Version detection dominates scan time on lossy or filtered ports.

**Preconditions:** Write access to `/usr/share/nmap/nmap-service-probes` (or a rebuilt Nmap). Probes without an explicit `servicewaitms` use a 5000 ms default in `service_scan.h`.

1. Set all `totalwaitms` to 300 and `tcpwrappedms` to 200 in `/usr/share/nmap/nmap-service-probes`.
2. Alternatively, add explicit `servicewaitms` per probe, or patch the `service_scan.h` default.
3. Or make Nmap ignore the file's values entirely by editing the parsing code.

This trades accuracy for speed — re-run important hosts at default timing before reporting.

---

## Building a static Nmap

**When to use:** Hardened/minimal hosts — containers, appliances — where a dynamic Nmap fails on missing loaders (`/lib64/ld-linux-x86-64.so.2`, `libc.so`) and package installs are not allowed.

**Preconditions:** Docker available; amd64 target; ~15 min build time; egress to nmap.org, openssl.org, github.com. Producing your own binary is preferable to pulling opaque third-party "static" builds.

1. Confirm architecture and pin the builder platform:

```bash
uname -a
docker run --rm --platform=linux/amd64 -v "$(pwd)":/out -w /tmp ubuntu:22.04 bash -lc 'echo ok'
```

2. Toolchain:

```bash
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
apt-get update && apt-get install -y --no-install-recommends \
build-essential ca-certificates curl bzip2 xz-utils pkg-config perl python3 file git \
automake autoconf libtool m4 zlib1g-dev
```

3. Static OpenSSL (1.1.1w):

```bash
OSSL="1.1.1w"
curl -fsSLO "https://www.openssl.org/source/openssl-$OSSL.tar.gz"
tar xzf "openssl-$OSSL.tar.gz" && cd "openssl-$OSSL"
./Configure no-shared no-zlib linux-x86_64 -static --prefix=/opt/ossl
make -j"$(nproc)" && make install_sw
cd /tmp
```

4. Static PCRE2 (10.43):

```bash
PCRE2=10.43
curl -fsSLO "https://github.com/PCRE2Project/pcre2/releases/download/pcre2-$PCRE2/pcre2-$PCRE2.tar.bz2"
tar xjf "pcre2-$PCRE2.tar.bz2" && cd "pcre2-$PCRE2"
./configure --disable-shared --enable-static --prefix=/opt/pcre2
make -j"$(nproc)" && make install
cd /tmp
```

5. Static Nmap (7.98):

```bash
NMAP=7.98
curl -fsSLO "https://nmap.org/dist/nmap-$NMAP.tar.bz2"
tar xjf "nmap-$NMAP.tar.bz2" && cd "nmap-$NMAP"
export CPPFLAGS="-I/opt/ossl/include -I/opt/pcre2/include"
export LDFLAGS="-L/opt/ossl/lib -L/opt/pcre2/lib -static -static-libstdc++ -static-libgcc"
export LIBS="-lpcre2-8 -ldl -lpthread -lz"
./configure \
--with-openssl=/opt/ossl \
--with-libpcre=/opt/pcre2 \
--with-libpcap=included \
--with-libdnet=included \
--without-zenmap --without-ndiff --without-nmap-update
sed -i -e "s/^shared: /shared: #/" libpcap/Makefile || true
make -j1 V=1 nmap
strip nmap
```

6. Bundle binary and NSE data:

```bash
mkdir -p /out/nmap-bundle/nmap-data
cp nmap /out/nmap-bundle/nmap-linux-amd64-static
cp -r scripts nselib /out/nmap-bundle/nmap-data/
cp nse_main.lua nmap-services nmap-protocols nmap-service-probes \
nmap-mac-prefixes nmap-os-db nmap-payloads nmap-rpc \
/out/nmap-bundle/nmap-data/ 2>/dev/null || true

tar -C /out -czf /out/nmap-linux-amd64-static-bundle.tar.gz nmap-bundle
```

7. Verify linkage and runtime constraints:

```bash
file /out/nmap-bundle/nmap-linux-amd64-static
```

Static linking removes library dependencies but not MAC enforcement: AppArmor, seccomp, and SELinux can still block execution, and DNS/egress must still work.

---

## Operational notes by version

| Version | Change | Operational impact |
|---|---|---|
| 7.94 | UDP scan and version detection share one probe source | `-sU -sV --version-light` is viable on large or lossy ranges |
| 7.94 | `-sV` probes UDP behind DTLS | Covers modern ICS and management gear |
| 7.95 | New fingerprints (grpc, mysqlx, remotemouse, tuya) and ICS NSE (hartip-info, iec61850-mms) | Update Nmap before writing custom probes for OT estates |
| 7.96 | Forward DNS lookups parallelized | `--system-dns` becomes a compatibility switch, not a speed fix |

---

## Scan workflow checklist

| Stage | Command |
|---|---|
| Liveness | `nmap -sn 192.168.0.0/24` |
| Fast services | `nmap -sV -sC --version-light -T4 -oA base 192.168.0.0/24` |
| Deep TCP | `nmap -sS -sV -p- -T4 --open -oA full 192.168.0.10` |
| UDP focus | `nmap -sU -sV --version-light -p 53,161,162,67,68 --host-timeout 15m 192.168.0.0/24` |
| Vuln enrichment | `nmap -sV --script vuln --script-args mincvss=7.0 192.168.0.10` |
| Parse | `nmap -sV -oX - 192.168.0.0/24` |
| Resume | `nmap --resume base.nmap` |
