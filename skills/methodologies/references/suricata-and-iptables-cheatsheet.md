# Suricata & iptables Field Playbook

## iptables: Chain Selection

**When to use:** Choosing where a filter rule must live so the packet actually traverses it. Chains are evaluated sequentially; first match wins.

| Chain | Traffic handled | Typical use |
|---|---|---|
| INPUT | Packets arriving to a local socket | Host protection, source blocks |
| FORWARD | Routed traffic not addressed to this host | Router/gateway policy |
| OUTPUT | Packets generated locally by this host | Egress blocking, exfil control |

Other tables (`nat`, `mangle`, `raw`, `security`) exist only if compiled into the kernel and their modules are loaded.

**Preconditions:** root (or `CAP_NET_ADMIN`), `CONFIG_NETFILTER` enabled, relevant table modules loadable.

```bash
# Confirm the filter table and its built-in chains exist
iptables -L
iptables -S
```

---

## iptables: Baseline Inspection

**When to use:** Before and after every change; capture a rollback copy first.

**Preconditions:** root.

```bash
# Persist current state for rollback
iptables-save > /root/iptables.baseline

# List all rules in the filter table (human readable)
iptables -L -n -v --line-numbers

# List rules in script form (re-runnable)
iptables -S

# Flush all rules (destructive; only on an isolated test host)
iptables -F
```

---

## iptables: Blocking by Source and Port

**When to use:** Cutting off a hostile host or closing an exposed listener without touching service config.

**Preconditions:** root; `iptables` supports comma-separated address lists in `-s` (requires `xtables` multi-extension; otherwise issue one rule per address).

```bash
# Block a list of source addresses entirely
iptables -I INPUT -s ip1,ip2,ip3 -j DROP

# Block a destination port regardless of source
iptables -I INPUT -p tcp --dport 443 -j DROP

# Combine: specific sources on a specific port
iptables -I INPUT -s ip1,ip2 -p tcp --dport 443 -j DROP
```

**Operator notes:**
- `-I` inserts at the top of the chain, so the rule fires before existing allows. Use `-A` to append.
- Use `-p tcp`/`-p udp` explicitly; a bare `--dport` needs the protocol extension loaded.

---

## iptables: String-Match Filtering

**When to use:** Blocking or flagging traffic by payload content — e.g. detecting an exploit string, an SQLi marker, or a flag exfiltration attempt in transit.

**Preconditions:** `xt_string` module loaded (`modprobe xt_string`); `--algo bm` (Boyer-Moore) or `--algo kmp` (Knuth-Morris-Pratt). Matching is **case-sensitive** unless `--icmpase`/`--icase` is supplied — a case-sensitive rule is trivially bypassed.

```bash
# Drop inbound packets containing a single space on a port
iptables -I INPUT -p tcp --dport -m string --algo bm --string ' ' -j DROP

# Drop outbound packets containing a flag prefix
iptables -I OUTPUT -p tcp --sport -m string --algo bm --string 'CTF{' -j DROP
```

**Operator notes:**
- To catch an obfuscated exfil, match the hex, base64, and double-base64 encodings of the same marker in addition to the raw form.
- `--icase` broadens the match but also increases false positives on binary protocols.
- String matching works per-packet, not per-flow; split payloads evade it.

---

## iptables: Default-Deny with Explicit Exceptions

**When to use:** Locking a host down to only the services an engagement needs, then reopening specific ports.

**Preconditions:** root; keep an open SSH session or console access — a wrong policy can sever your own channel.

```bash
# Set the default policy to drop
iptables -P INPUT DROP

# Then explicitly allow the ports under test
iptables -I INPUT -p tcp --dport 8000 -j ACCEPT
iptables -I INPUT -p tcp --dport 443 -j ACCEPT
```

**Operator notes:** Apply the policy *after* adding the accept rules, and add an `ESTABLISHED,RELATED` allow plus a loopback allow before switching the policy.

---

## iptables: Persisting Rules Across Reboot

**When to use:** Making a blocking or redirect rule survive a restart on the assessment target.

**Preconditions:** root; `iptables-persistent` package installed.

```bash
# Debian / Ubuntu
apt-get install iptables-persistent

# Save current ruleset
iptables-save > /etc/iptables/rules.v4
ip6tables-save > /etc/iptables/rules.v6
```

**Operator notes:** The restore target path differs by distribution (`/etc/iptables/rules.v4` on Debian/Ubuntu, `/etc/sysconfig/iptables` on RHEL-family). Verify with `iptables-restore --test` before overwriting.

---

## Suricata: Installation

**When to use:** Setting up an IDS/IPS sensor to observe or inline-block traffic during an engagement.

**Preconditions:** Linux host, root, `NFQUEUE` support in the kernel for IPS mode, `libyaml`/`libpcap` dependencies auto-installed by the packages.

```bash
# Ubuntu
add-apt-repository ppa:oisf/suricata-stable
apt-get update
apt-get install suricata

# Debian (backports)
echo "deb http://http.debian.net/debian buster-backports main" > \
/etc/apt/sources.list.d/backports.list
apt-get update
apt-get install suricata -t buster-backports

# CentOS / RHEL
yum install epel-release
yum install suricata
```

**Operator notes:** Package availability, release targets, and systemd unit paths are release-specific — confirm the installed version with `suricata -V` before relying on any option in this playbook.

---

## Suricata: Rule Source Management

**When to use:** Fetching and activating an open ruleset (ET Open) for baseline detection coverage.

**Preconditions:** `suricata-update` installed; outbound access to the source index.

```bash
# Fetch the source index
suricata-update update-sources

# List available sources
suricata-update list-sources

# Enable the ET Open ruleset and load rules
suricata-update enable-source et/open
suricata-update
```

**Operator notes:** After `suricata-update`, point the engine at the downloaded rules directory in `/etc/suricata/suricata.yaml`:

```yaml
default-rule-path: /var/lib/suricata/rules
rule-files:
- suricata.rules
```

Custom signatures go into `/etc/suricata/rules/suricata.rules`.

---

## Suricata: Configuration Validation and Sensor Start

**When to use:** Confirming the config parses and the rule set loads before relying on alerts.

**Preconditions:** `/etc/suricata/suricata.yaml` present; a capture interface exists.

```bash
# Validate configuration and rule loading
suricata -T -c /etc/suricata/suricata.yaml -v

# Start as a service
systemctl start suricata

# Run in the foreground on a specific interface
suricata -c /etc/suricata/suricata.yaml -i eth0
```

---

## Suricata: Live Rule Reload

**When to use:** Adding a bespoke signature mid-assessment without restarting the sensor and dropping the capture.

**Preconditions:** Suricata running with its Unix socket enabled (`unix-command.enabled: yes` in `suricata.yaml`); the new rule file already written.

```bash
# Non-blocking reload via the control socket
suricatasc -c ruleset-reload-nonblocking
```

---

## Suricata: IPS / Inline Mode with NFQUEUE

**When to use:** Blocking malicious traffic at the wire rather than merely alerting, or neutralizing an exploit payload as it passes.

**Preconditions:**
- `CONFIG_NETFILTER_NFQUEUE` in the running kernel (`modprobe nfnetlink_queue`).
- The `drop` action enabled in `suricata.yaml` (uncomment the `drop:` block).
- A rule set that contains `drop` rules — `alert`-only rulesets never block.

```yaml
# /etc/suricata/suricata.yaml — enable dropping
- drop:
  alerts: yes
  flows: all
```

```bash
# Send local input/output traffic to the queue
iptables -I INPUT -j NFQUEUE
iptables -I OUTPUT -j NFQUEUE

# Start Suricata inline on queue 0
suricata -c /etc/suricata/suricata.yaml -q 0
```

**Operator notes:**
- `-q 0` selects NFQUEUE queue 0; it must match the queue the iptables rules target.
- `-q 0` in IPS mode blocks the queue until Suricata has attached — start Suricata *before* adding the NFQUEUE rules, or the host stalls.
- As a systemd unit:

```ini
# systemctl edit suricata.service
[Service]
ExecStart=
ExecStart=/usr/bin/suricata -c /etc/suricata/suricata.yaml --pidfile /run/suricata.pid -q 0 -vvv
Type=simple
```

```bash
systemctl daemon-reload
```

---

## Suricata: Rule Anatomy

**When to use:** Writing a custom signature from scratch.

**Preconditions:** Suricata 7/8 rule syntax.

A rule has three parts: **action** (what happens on match), **header** (protocol, addresses, ports, direction), **options** (match details).

```
alert http $HOME_NET any -> $EXTERNAL_NET any (msg:"HTTP GET Request Containing Rule in URI"; flow:established,to_server; http.method; content:"GET"; http.uri; content:"rule"; fast_pattern; classtype:bad-unknown; sid:123; rev:1;)
```

---

## Suricata: Rule Actions

**When to use:** Choosing how Suricata reacts to a signature match.

| Action | Effect |
|---|---|
| alert | Generate an alert only |
| pass | Stop further inspection of the packet |
| drop | Drop the packet and generate an alert |
| reject | Send RST/ICMP-unreachable to the sender |
| rejectsrc | Same as `reject` |
| rejectdst | Send RST/ICMP error to the receiver |
| rejectboth | Send RST/ICMP errors to both endpoints |

**Operator notes:** `drop` and `reject*` are IPS-only; they require inline/queue mode to have effect.

---

## Suricata: Header Protocols

**When to use:** Narrowing a rule to the transport or application protocol carrying the payload.

| Value | Matches |
|---|---|
| tcp | TCP traffic |
| udp | UDP traffic |
| icmp | ICMP traffic |
| ip | Any IP traffic |
| http, ftp, tls, smb, dns, ssh | Layer-7 application protocols |

---

## Suricata: Address Expressions

**When to use:** Scoping a rule to internal, external, or excluded address space.

| Expression | Meaning |
|---|---|
| `! 1.1.1.1` | Every IP except 1.1.1.1 |
| `![1.1.1.1, 1.1.1.2]` | Every IP except 1.1.1.1 and 1.1.1.2 |
| `$HOME_NET` | Value of `HOME_NET` from `suricata.yaml` |
| `[$EXTERNAL_NET, !$HOME_NET]` | EXTERNAL_NET and not HOME_NET |
| `[10.0.0.0/24, !10.0.0.5]` | 10.0.0.0/24 except 10.0.0.5 |

---

## Suricata: Port Expressions

**When to use:** Restricting a rule to specific ports, port ranges, or exclusions.

| Expression | Meaning |
|---|---|
| `any` | Any port |
| `[80, 81, 82]` | Ports 80, 81, 82 |
| `[80: 82]` | Range from 80 to 82 |
| `[1024: ]` | 1024 to the highest port |
| `!80` | Every port except 80 |
| `[80:100,!99]` | 80–100 excluding 99 |
| `[1:80,![2,4]]` | 1–80 excluding 2 and 4 |

---

## Suricata: Direction

**When to use:** Distinguishing client-to-server from server-to-client or bidirectional traffic.

```
source -> destination
source <> destination (both directions)
```

**Operator notes:** Exfil rules are usually written `<>` so the payload is caught regardless of which side sends it.

---

## Suricata: Meta and Filter Keywords

**When to use:** Tagging a signature for triage, deduplicating by SID, and adding geographic or ICMP filters.

```
# Meta Keywords
msg: "description"; #Set a description to the rule
sid:123 #Set a unique ID to the rule
rev:1 #Rule revision number
config classification: not-suspicious,Not Suspicious Traffic,3 #Classify
reference: url, www.info.com #Reference
priority:1; #Set a priority
metadata: key value, key value; #Extra metadata

# Filter by geolocation
geoip: src,RU;

# ICMP type & Code
itype: any any (msg: "php-rce"; content: "eval"; nocase; metadata: tag php-rce; sid:101; rev: 1;)
```

**Operator notes:** `sid` must be unique across the active ruleset — colliding SIDs cause rule-load failures. Use a SID block reserved for engagement-specific rules.

---

## Suricata: Payload Rewrite (`replace`)

**When to use:** Neutralizing an exploit payload in transit — patching a command injection or flag pattern so the downstream target receives a harmless string while the attacker sees success.

**Preconditions:**
- IPS/inline mode only; `replace` does nothing in pure IDS mode.
- Applies per packet, and only to the **first** match in each packet.
- `content` and `replace` strings must be the same length.
- Applies to both inbound and outbound packets.

```
# Replace string
alert tcp any any -> any any (msg: "flag replace"; content:"CTF{a6st"; replace: "CTF{u798"; nocase; sid:100; rev: 1;)
```

**Operator notes:** `nocase` with `replace` still rewrites the same byte positions regardless of the case actually present.

---

## Suricata: Regex (PCRE) Matching

**When to use:** Matching structured or variable payloads — usernames, protocol handshakes, flag formats — where fixed strings are too brittle.

```
# Filter by regex
pcre:"/ /opts"
pcre:"/NICK .*USA.*[0-9]{3,}/i"
drop tcp any any -> any any (msg:"regex"; pcre:"/CTF\{[\w]{3}/i"; sid:10001;)
```

**Operator notes:** PCRE runs against the reassembled stream by default; anchor with `pcre:"/.../R"` for raw payload matching. Drop rules need inline mode.

---

## Suricata: Suricata Update

**When to use:** Refreshing the whole ruleset after adding a source, or pulling new coverage mid-engagement.

**Preconditions:** `suricata-update` present; network access to rule sources.

```bash
# Update sources, list them, then refresh rules
suricata-update update-sources
suricata-update list-sources
suricata-update
```

**Operator notes:** Validate after every refresh (`suricata -T -c /etc/suricata/suricata.yaml -v`) — a single broken rule prevents the engine from starting.

---

## Suricata: Rule Reload

**When to use:** Loading changed local rules without a full service restart.

**Preconditions:** Unix socket enabled in `suricata.yaml`.

```bash
suricatasc -c ruleset-reload-nonblocking
```

---

## Suricata: Alert Management

**When to use:** Reading and triaging events produced by the sensor during an engagement.

**Preconditions:** Suricata running with `default-log-dir` writable; `eve.json` output enabled in `suricata.yaml`.

```bash
# Live tail of alerts
tail -f /var/log/suricata/eve.json

# Extract just the alert messages
jq -r '.alert.signature' /var/log/suricata/eve.json

# Show HTTP alerts with source/destination for correlation
jq -r 'select(.event_type=="http") | [.src_ip,.http.hostname,.http.url] | @tsv' /var/log/suricata/eve.json
```

**Operator notes:** `eve.json` is the richest output; pair it with `fast.log` for one-line triage and `stats.log` for engine counters.
