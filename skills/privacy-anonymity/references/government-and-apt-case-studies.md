# Government and APT Case Studies — Operational Field Playbook

Public cases showing how separate privacy techniques compose in real operations. Attribution labels are those used by the cited investigators or governments; an IP address, tool overlap, or geopolitical fit alone is not conclusive attribution. Treat every finding below as a hypothesis generator, not a detection rule.

---

## Nearest-Neighbor Wi-Fi Pivot

**When to use:** Internet access with a validated credential was stopped by MFA, but the target's enterprise Wi-Fi is reachable from the physical vicinity. Validate the identity path, not the IP path.

Public finding (2022, Volexity, GruesomeLarch/APT28): after external MFA blocked the actor, they compromised organizations physically close to the target and reached the target's enterprise Wi-Fi from a nearby dual-homed host. The wireless path accepted the credential without the MFA required externally.

Actions:

1. Confirm the wireless authentication policy gap before hunting the actor: check whether the WLAN AAA server enforces a second factor per SSID/realm.
   ```
   show running-config | section radius-server
   show running-config | interface wlan-ap <SSID>
   ```
2. Pull RADIUS authentication logs and correlate each successful session with NAC/MDM device identity, not just username.
   ```
   grep -Ei 'auth-ok|Authenticate success|Accept' radius.log | tail -500
   ```
3. Identify the dual-homed host: one interface on enterprise Wi-Fi, another on Internet or a third-party LAN.
   ```
   ip -br addr; ip route; nmcli device show | grep -i 'GENERAL.CONNECTION'
   ```
4. Enumerate the neighboring organizations that were compromised first; treat them as victims, not staging grounds to ignore.
5. Build the physical-proximity chain: target alert → host/network investigation → credential activity → interface topology → physical proximity. The anomaly is a legitimate identity in an unusual Wi-Fi/device context, not a new IP.
6. Verify a candidate: if the last-hop IP geolocates to a neighbor's ISP address but the RADIUS session shows an internal enterprise device, treat "operator location" as unresolved.

```bash
# RADIUS/AAA log join: NAS IP -> identity -> device posture
awk '$0 ~ /Access-Accept/ {print $3, $NF}' radius.log | sort | uniq -c | sort -rn | head -40
```

Defensive actions: enforce certificate- or device-backed access on Wi-Fi; correlate RADIUS with NAC/MDM and physical context; investigate neighboring infrastructure instead of assuming the last hop is the operator.

---

## Repurposed Criminal Botnet (Moobot → GRU)

**When to use:** An edge-device fleet shows mixed criminal/spyware behavior and artifacts you do not recognize. Assume the fleet predates the current actor.

Public finding (February 2024, US DOJ): a botnet of hundreds of Ubiquiti EdgeOS routers. Criminal actors installed Moobot on routers retaining default administrator credentials; GRU Unit 26165 then added scripts and files, converting a criminal botnet into an espionage platform for spearphishing and credential theft.

Actions:

1. Enumerate edge devices reachable from your network and pull configurations.
   ```
   ssh admin@<device> 'cat /etc/config/...; ubnt-tools ubntu'
   ```
2. Compare running configuration to the vendor default; flag any account not on the change ticket.
   ```
   diff <(ssh <device> 'cat /etc/passwd') <(ssh <device> 'cat /etc/passwd.golden')
   ```
3. Hunt the pre-existing malware family and the later additions separately — the fleet may carry two generations of tooling.
   ```
   find / -xdev -newer /etc/passwd -type f -mtime -30 2>/dev/null | head -100
   grep -RIl 'moobot' / 2>/dev/null | head
   ```
4. Capture non-content routing information: process list, scheduled tasks, outbound destinations, DNS.
   ```
   ps aux; cat /proc/net/tcp; netstat -antp
   ```
5. Check for the credential-harvesting stage: files that impersonate login pages or mail clients.
   ```
   grep -RIl 'login\|password\|smtp' /var/www /tmp /root 2>/dev/null | head -50
   ```
6. Determine whether default credentials still work — this is the reinfection condition DOJ warned about.
   ```
   # attempt benign auth probe from a lab host only
   ssh -o BatchMode=yes -o ConnectTimeout=5 admin@<device-ip> 'id'
   ```
7. "Residential US IP" is not evidence of a US operator — the exit belongs to a victim household or small office.

Remediation: replace unsupported routers; remove Internet-exposed administration; change defaults; patch; collect edge-device configuration and flow data; hunt for fleet behavior rather than per-device indicators.

---

## KV Botnet + Living off the Land

**When to use:** Compromise persists in critical-infrastructure environments for years using valid accounts and native admin tooling, with edge routers as the exit path.

Public finding (DOJ + CISA AA24-038A, Volt Typhoon): PRC state actor used the KV Botnet, primarily compromised end-of-life Cisco and NETGEAR SOHO routers, to conceal PRC origin of activity targeting critical infrastructure. Inside victims, the actor favored valid accounts and built-in administration tools; agencies reported access in some environments lasting at least five years.

```
PRC operator -> encrypted KV path -> compromised SOHO exit -> edge service
|
valid accounts + native tools
```

Actions:

1. Inventory EOL network gear and prioritize replacement; treat the exit device as a known-likely-compromised host.
   ```
   show version | include ^cisco|Model
   show inventory
   ```
2. Baseline administrator behavior on edge and critical systems; alert on native-tool use during off-hours or from new paths.
   ```
   # Cisco example
   show logging | include SEC
   show users
   ```
3. Restrict outbound connectivity from management interfaces and pin edge egress.
4. Correlate identity, endpoint, and network layers over the same time window — a valid login plus a routing/tunnel change on the same edge is a stronger signal than either alone.
5. Verify whether a router restart clears volatile KV malware; the underlying EOL exposure remains, so a clean restart is not remediation.
6. Look for cross-victim recurring activity rather than a single IOC; router/controller structure and repetition were the reliable signals.

Remediation: replace EOL edge devices; centralize authentication and network-device logs; baseline admin behavior; restrict outbound connectivity; hunt behavioral sequences across identity, endpoint, and network layers.

---

## ORB Networks as Infrastructure-as-a-Service

**When to use:** Traffic originates from rotating residential/leased nodes, indicators expire fast, and you suspect many actors share one exit fleet.

Public finding (Mandiant): an ecosystem of ORB networks used by multiple China-nexus espionage actors. Provisioned networks used leased VPS nodes; non-provisioned networks used compromised IoT and routers; hybrid networks combined them. ORB3/SPACEHOP supported APT5/APT15 activity; ORB2/FLORAHOX combined an administration server, leased servers, a customized Tor layer, and compromised Cisco, ASUS, and DrayTek devices. Some networks were independently administered and rented to multiple APT actors.

Actions:

1. Classify the ORB before hunting: provisioned (VPS) / non-provisioned (IoT) / hybrid. The administrative server is the anchor.
2. Cluster by topology and service fingerprint rather than IP: port/service sets, cloned server images, controller relationships, router implants, lifecycle patterns.
   ```
   for ip in $(cat nodes.txt); do
     nmap -sV -Pn --top-ports 20 -oN scan/$ip.txt $ip
   done
   ```
3. Extract image-clone fingerprints to link nodes to one operator.
   ```
   sshpass -p "$PW" ssh -o StrictHostKeyChecking=no root@$ip 'cat /etc/machine-id; uname -a' | tee clones.txt
   ```
4. Track rotation rhythm and node lifetime — Mandiant saw nodes live as little as 31 days. Treat an expired IP as a cluster update, not case closure.
5. Maintain an ORB cluster record with fields: node, role (admin / relay / exit / scan), upstream relation, first/last seen, service fingerprint.
6. Look for scan behavior from the fleet and for router implants at member nodes.

```bash
# cluster by service-fingerprint hash
awk '{print $1}' scan/*.txt | sort | uniq -c | sort -rn | head
```

Remediation: hunt the fleet, not the node.

---

## Router Compromise: Trusted Links, Tunnels, and Traffic Mirroring

**When to use:** A compromised router acts as relay, observation point, and trusted peer; private interconnections bypass Internet-centric controls.

Public finding (2025 multinational advisory, activity overlapping Salt Typhoon / OPERATOR PANDA / RedMike / UNC5807 / GhostEmperor): leased VPSs and compromised intermediate routers reached telecom and network providers. Actors pivoted through trusted provider/customer links, altered routes, built GRE/IPsec tunnels, used device containers, and enabled SPAN/RSPAN/ERSPAN or native packet capture to collect authentication and customer traffic.

Actions:

1. Diff configurations against a known-good baseline and alert on any of the following:
   - new static routes or route maps
   - GRE/IPsec tunnels
   - SPAN/RSPAN/ERSPAN or local packet capture
   - Guest Shell / container enablement on network devices
   - SNMP/SSH/web administration from unexpected sources
   - TACACS+/RADIUS destination changes
   - logging disabled or redirected
   ```
   show running-config | include route-map|interface Tunnel|ip route
   show run | include spanning|monitor session|remote-span
   show run | include guest-shell|container
   show run | include tacacs|radius
   show logging
   ```
2. Search the filesystem for capture artifacts and implant modules.
   ```
   ls -la *.pcap *.cap; find / -xdev -name '*.pcap' -o -name '*.pcapng' 2>/dev/null
   ```
3. Treat "not in a known ORB" as non-exculpatory — some intermediate routers were not part of any previously named public botnet.
4. Scope the suspected compromise across trusted peers before eviction; removing one router may push the actor to another trusted link.
5. Apply out-of-band administration, signed-image and runtime integrity checks, and restrictions on management-interface egress.

Detection table:

| Change | Where to look | Signal strength |
|---|---|---|
| New static route / route-map | `show running-config` diff | High |
| GRE/IPsec tunnel | interface Tunnel config | High |
| SPAN/RSPAN/ERSPAN | switchport monitor config | High |
| Guest Shell / container | `show run | include guest-shell` | High |
| TACACS+/RADIUS redirect | AAA config diff | High |
| Logging disabled | `show logging` | High |
| Admin from new source | AAA/SSH logs | Medium |

---

## Passive Backdoors on ISP Routers (UNC3886)

**When to use:** You have a router with no outbound beacon, no known indicator, and a suspicious capability to relay traffic.

Public finding (Mandiant, UNC3886 / RedPenguin): custom TINYSHELL-derived backdoors on end-of-life Juniper MX routers. Set included active and passive implants, names mimicking legitimate daemons, log-disabling behavior, process injection into a trusted process, SOCKS proxy capability, and infrastructure assessed as ORB staging nodes. Passive variants inspected packets through libpcap and activated only after a magic pattern; one could switch to an active callback supplied in the trigger.

Actions:

1. Acquire memory as well as filesystem/configuration evidence — a passive implant leaves little on disk.
   ```
   # Juniper MX memory capture over the console/management session
   request system snapshot memory > /var/tmp/mem.snap
   ```
2. Analyze the image for on-disk vs running-code divergence, injected process names that only approximate legitimate daemons.
   ```
   strings mem.snap | grep -Ei 'tinyshell|libpcap|socks' | sort -u | head -50
   strings mem.snap | grep -Ei 'pcap_(open|filter|loop)|SOCKS' | head
   ```
3. Look for unexpected packet-capture filters and socket behavior.
   ```
   ls /usr/sbin/tcpdump /usr/lib*/libpcap* 2>/dev/null
   show system processes | grep -Ei 'tcpdump|mgd|sshd'
   ```
4. Check for administrative access via terminal servers (the staging path to the controller).
   ```
   show system login | include user
   grep -E 'Accepted|session opened' /var/log/messages | tail -100
   ```
6. Look for the two-stage relationship: staging node → backend controller.
7. A clean outbound-beacon hunt is not a clean bill of health.

Remediation: acquire memory plus filesystem/config evidence; compare processes/modules against a known-good image; monitor packet-capture and socket-filter use; secure management terminal servers; replace EOL network hardware.

---

## Domain Fronting over Tor (meek)

**When to use:** Outbound traffic shows an allowed CDN domain at the TLS layer but routes elsewhere; you need to detect the mismatch without blocking the CDN.

Public finding (MITRE, APT29): using the meek Tor pluggable transport to domain-front C2 traffic. The outer TLS name appeared to be an allowed CDN-hosted domain while the inner HTTP host selected the actual route.

Actions:

1. Enforce application-aware egress instead of SNI allowlisting; SNI alone cannot distinguish meek traffic.
2. Compare TLS identity against HTTP identity where visible (Host header, HTTP/2 :authority) — a mismatch is the core signal.
   ```
   # observe the two layers for a single flow
   tshark -i eth0 -Y 'http.host || http2.headers.authority' -T fields -e frame.time -e ip.dst -e tls.handshake.extensions_server_name -e http.host
   ```
3. Join the network event to the initiating process.
   ```
   # correlate the 5-tuple to a PID
   ss -tpn | grep ':443' | awk '{print $NF}'
   ```
4. Correlate process, certificate authority, connection lifetime, byte pattern, and later activity; long-lived TLS to a CDN from an uncommon process is a stronger signal than the domain alone.
5. Note that CDN-side visibility and provider policy changes can both disable the technique.

---

## Dead Drop Resolver

**When to use:** A binary or script contacts a legitimate service (GitHub, Pastebin, forum) and the response drives follow-on connections.

Public finding (MITRE, APT41): legitimate sites including GitHub, Pastebin, Microsoft TechNet, Cloudflare, and community forums used to publish or retrieve C2 information. Other state-linked tooling used posts, documents, and social media similarly.

Actions:

1. Preserve the full proxy path and object identifiers — not the domain. A domain-level event ("connected to GitHub") is too coarse.
   ```
   # proxy/CDN log fields that matter
   grep -E 'GET (https?://)?[^/]+/[^ ]*' access.log | awk '{print $7}' | sort -u | head
   ```
2. Find rare processes repeatedly fetching the same object ID.
   ```
   grep -oE '/[A-Za-z0-9_.-]{8,60}' access.log | sort | uniq -c | sort -rn | head -30
   ```
3. Look for the pattern: fetch → decode → second outbound connection. Capture the second-stage destination.
   ```
   # on the endpoint
   lsof -p <PID> -a -i
   ```
4. Retain endpoint process lineage and decoded payload artifacts.
5. Provider account and API records (publish account, token, API key) may link publication to the operator — preserve those IDs.

---

## Satellite-Address C2

**When to use:** The apparent C2 server address does not identify the receiver; standard hosting/WHOIS investigation yields nothing.

Public finding (Kaspersky, Turla): abusing unencrypted downstream broadcasts from older one-way DVB-S Internet services. An operator in the satellite footprint could select a legitimate subscriber address and receive replies broadcast to it, making C2 appear hosted behind a satellite provider in a different region.

Actions:

1. Treat geolocation as one hypothesis only; validate path symmetry, RTT, routing ownership, and whether the alleged endpoint could actually produce the observed service.
   ```
   mtr -rw <host>; traceroute -T -p 443 <host>; dig +short -x <ip>
   ```
2. Confirm the directionality: the legitimate subscriber never initiates the exchange. Evidence of an inbound-only delivery to a subscriber address falsifies the "server" assumption.
3. Characterize the RF side: carrier/transponder footprint, downlink-only service, absence of upstream TCP handshake.
4. Reconstruct who could actually have received the reply — footprint narrows the receiving population, not the sender.

---

## Edge-Device Firmware Persistence (Cyclops Blink, VPNFilter)

**When to use:** A device is always-on, trusted, and covered by no EDR — or it restarts cleanly but behavior returns.

Public finding (2022 NCSC/CISA/FBI/NSA advisory AA22-054A): Sandworm's modular Cyclops Blink malware on WatchGuard devices, deployed persistently as a firmware update and capable of adding modules. DOJ separately described the earlier APT28 VPNFilter botnet of routers and NAS devices, capable of intelligence collection, destructive activity, and misattribution.

Actions:

1. Verify firmware integrity against the vendor-signed image; compare the running image hash with the expected release.
   ```
   sha256sum /flash/firmware.img; verify /flash/firmware.sig
   ```
2. Check for the vendor-specific implant protocol and for unexpected modules added to a running firmware.
   ```
   strings /flash/firmware.img | grep -Ei 'module|blink' | head -30
   ```
3. Detect unexpected management exposure and configuration drift.
   ```
   show configuration | diff
   netstat -antp | grep -E 'LISTEN' 
   ```
4. Hunt outbound beaconing from edge devices to infrastructure you did not authorize.
   ```
   tcpdump -i eth0 -n 'not host <dns-ip>' -c 500 -w edge.pcap
   ```
5. Remember firmware persistence survives an ordinary restart — the device becomes a relay or control point, so treat edge devices as forensic subjects, not transparent plumbing.

---

## DPRK Identity, Network, and Financial Layering

**When to use:** A remote worker account shows anomalies, and value flows through crypto intermediaries to goods.

Public finding (DOJ cases; Treasury/FBI on Lazarus/TraderTraitor): DPRK workers obtained remote jobs using false or stolen identity material and VPNs, received cryptocurrency, split transfers, swapped assets/chains, used NFTs, and commingled proceeds. Other cases describe OTC traders and front companies converting stolen crypto into purchases. Treasury and the FBI have publicly linked Lazarus/TraderTraitor proceeds to mixers and identified addresses from major thefts.

This is not "a private coin" — it is a multi-domain chain: persona and remote access hide worker location; crypto moves value; layering breaks simple transaction narratives; OTC traders and front companies bridge to goods and fiat.

Actions:

1. Screen employment and contractor identity against device/network anomalies (impossible travel, new-VPN egress, reused device fingerprints).
2. Break the chain into domains and hunt each independently, then join:
   - identity: persona, account, ID artifacts
   - device: fingerprint, host, image
   - network: VPN exit, ASN, residential proxy
   - payment: on-chain address, mixer, bridge, timing/value continuity
   - physical: shipment, company registry, storefront
3. Use blockchain timing and value continuity — a withdrawal split across many small transfers, then a swap into a different chain, then a merge into an exchange deposit.
   ```
   # cluster by consolidation pattern: many inputs -> one output
   python3 - <<'PY'
   import json,collections
   txs=[json.loads(l) for l in open('txs.jsonl')]
   out=collections.Counter(t['to'] for t in txs if t.get('to'))
   print(out.most_common(20))
   PY
   ```
4. Screen counterparties against sanctioned address lists at the wallet and exchange-desk level, and watch for mixers/bridges.
5. Correlate exchange/bridge KYC records and OTC trader records; reuse of the same facilitator across personas is a strong link.
6. Run a shared case model across hiring, IAM, endpoint, payroll, blockchain, and sanctions teams — no single team sees the chain.

---

## Cross-Case Detection Map

| Pattern | Case examples | Defender adaptation |
|---|---|---|
| The exit is another victim | APT28/Moobot, Volt Typhoon/KV, ORBs | Investigate and remediate the exit; never equate it with actor location |
| Controls differ by boundary | APT28 nearest neighbor | Give internal/wireless access the same identity assurance as Internet access |
| Legitimate service is a routing layer | APT29 domain fronting, APT41 dead drop | Retain object/path/process context, not just destination domain |
| Edge devices lack telemetry | KV, Moobot, Cyclops Blink, ORBs | Centralize config/auth/flow logs; verify firmware and inventory |
| Infrastructure is shared and short-lived | China-nexus ORBs | Cluster behavior/topology; track role changes over time |
| Several weak separations compose | DPRK persona + VPN + crypto + OTC | Join identity, device, network, payment, and physical evidence |

---

## Case Model Template

Use one record per investigation; the fields below cover the composition seen in every case above.

```
case_id:
attribution_label:            # as used by the reporting investigator/government
exit_nodes:                   # IPs, ASNs, ORB cluster IDs — with role and first/last seen
identity_path:                # credential type, MFA status per boundary, cert/device binding
routing_layer:                # CDN fronting / dead drop / satellite / leased VPS / proxy
edge_devices:                 # make, model, EOL?, firmware hash, admin exposure
techniques:
  - id: T1090.004
    evidence:                 # object IDs, config diffs, process lineage
weak_separations:             # layers that individually looked benign
exposure:                     # how the chain was broken
containment_scope:            # trusted peers requiring scoping before eviction
indicators_expiry:            # rotation rhythm; cluster updates instead of deletions
```

Rules for the operator:

1. Never close a case because an indicator expired — update the cluster record.
2. Never infer operator geography from the exit node — it usually belongs to another victim.
3. Never treat "no outbound beacon" as absence of an implant.
4. Scope across trusted links before eviction; the actor may simply pivot.
5. Every weak separation in the chain must be evaluated together; a single layer always looks benign.
