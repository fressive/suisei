# IDS/IPS Evasion Field Playbook

Operational procedures for authorized penetration tests where a target network is protected by inline or passive intrusion detection/prevention systems and the engagement scope permits traffic-level testing.

**Global preconditions**

- Written authorization explicitly covering IDS/IPS evasion or network-layer testing; many engagement rulesets forbid it.
- Active position inside the routed path (same L2 segment, VPN, or a controlled hop) — evasion is meaningless from outside the inspected zone.
- Capture capability at two points (before and after the sensor) to prove differential behavior, e.g. `tcpdump` on two interfaces or a SPAN/mirror port.
- Baseline knowledge of the enforcement device: vendor, model, OS version, signature set version, and whether inspection is inline or mirrored.
- Test window agreed with the target; some evasion patterns (fragment floods, malformed packets) trip host stacks and can destabilize services.
- Snapshot/rollback for any host-side stack or firewall tuning you touch (see Defensive Hardening).

---

## TTL Manipulation

**When to use:** The IDS/IPS inspects traffic that does not reach the protected host. You want the sensor to parse and alert on a packet that the destination will never process.

**Actions**

1. Confirm the sensor sits at a different hop than the target (compare TTL values observed at two capture points).
2. Send a probe with a TTL that expires between sensor and host.
3. Repeat the same probe with a TTL that reaches the host, keeping payload and sequence numbers identical so the sensor sees a repeat of a benign-looking exchange.
4. Compare sensor logs against host-side logs to confirm the host never received the flagged content.

**Commands**

```bash
# TTL-limited probe (value chosen from observed hop distance)
nmap --ttl 20 -sT -p 80 --script http-title 10.10.10.5

# Same probe, normal TTL, for comparison
nmap -sT -p 80 --script http-title 10.10.10.5

# Observe TTL decay across hops
sudo tcpdump -n -v -i eth0 'icmp and (ip ttl < 10)'
```

Note: on modern systems with TTL-fixed ICMP responses, TTL-based geolocation is unreliable; treat the sensor's position as inferred, not proven.

---

## Random Payload Padding / Data Length

**When to use:** Fixed-position signature rules match on byte offsets. Padding with variable data lowers signature hit rate against a fixed-content attack.

**Actions**

1. Confirm the target tolerates trailing data after the payload (many protocol parsers ignore it).
2. Add a fixed-length random pad and resend.
3. Rotate the pad length and content between runs to defeat content-agnostic length rules too.
4. Verify functional impact — the payload must still execute for the technique to matter.

**Commands**

```bash
# Append 25 bytes of random data to each probe payload
nmap --data-length 25 -sT -p 80 --script http-title 10.10.10.5

# Vary per run
nmap --data-length 40 -sT -p 80 --script http-title 10.10.10.5
```

**Notes**

- Works only against signatures anchored to a fixed offset or fixed length.
- Padding can break target parsers; confirm the exploit still lands.

---

## IP Fragmentation

**When to use:** The sensor lacks (or deliberately omits) fragment reassembly, or reassembles with different policy than the destination.

**Actions**

1. Baseline: confirm the sensor's behavior with a single unfragmented probe that triggers a rule.
2. Fragment the same content and resend.
3. Capture on both sides of the sensor; compare.
4. If the sensor reassembles but disagrees, escalate to Overlapping Segments techniques.

**Commands**

```bash
# Fragment probes (requires root for raw socket sending)
sudo nmap -f -sT -p 80 --script http-title 10.10.10.5

# 8-byte fragments (extreme case)
sudo nmap --min-fragment-window 8 --max-fragment-window 8 -sT -p 80 10.10.10.5

# Capture fragments on the segment
sudo tcpdump -n -i eth0 'ip[6:2] & 0x1fff != 0'
```

**Notes**

- Modern IDS/IPS (Suricata, Snort 3, Palo Alto) reassemble by default; plain fragmentation is often detected and dropped rather than ignored.
- Fragmented TCP is unreliable and most stacks reject it.

---

## Invalid Checksum

**When to use:** The sensor parses packets without validating checksums while the destination drops invalid ones. Useful for sensor-state manipulation (e.g. injecting a spoofed RST/FIN that the sensor believes, but the host discards).

**Actions**

1. Confirm the sensor's checksum policy with a deliberately bad packet on a harmless port.
2. Verify the host discards the same packet (no side effect at the host).
3. Use it only for state manipulation or to prove sensor-vs-host divergence.

**Commands**

```bash
# Inject a TCP RST with a deliberately invalid checksum via scapy
sudo python3 - <<'PY'
from scapy.all import *
pkts = []
p = IP(dst="10.10.10.5")/TCP(sport=4444, dport=80, flags="R", seq=1000)
pkts.append(p)
for q in pkts:
    del q.chksum
    send(q, verbose=0)
PY

# Verify the host ignored it (no RST-driven session teardown visible in server logs)
sudo tcpdump -n -i eth0 'tcp[tcpflags] & tcp-rst != 0'
```

**Notes**

- Offloading (CHECKSUM_PARTIAL) and hardware features on the sending NIC will invalidate this technique; disable offload when testing.
- RFC 1071 checksum validation is common in modern stacks; the classic "RST with bad checksum" is usually ineffective.

---

## Uncommon IP and TCP Options

**When to use:** The sensor drops or ignores packets carrying options/flags it does not parse, while the destination stack accepts and processes them.

**Actions**

1. Enumerate which options the target stack tolerates (use a controlled listener plus nmap option probes).
2. Emit packets with unusual but legal options: source route, timestamp, EOL, or TCP options like MSS with unusual values, window scale 0, or SACK-permitted in odd combinations.
3. Compare sensor and host reaction.

**Commands**

```bash
# Probe unusual TCP options (nmap sets several)
sudo nmap -sT -p 80 --packet-trace --reason 10.10.10.5

# Emitting custom options with scapy
sudo python3 - <<'PY'
from scapy.all import *
send(IP(dst="10.10.10.5")/TCP(dport=80, flags="S",
     options=[("MSS",1400),("Timestamp",(0,0)),("WScale",0)])/Raw(b"GET / HTTP/1.0\r\n\r\n"))
PY
```

**Notes**

- Loose source routing (`lsrr`/`ssrr`) is rejected by most stacks and often by middleboxes outright.
- Only use on systems you are authorized to test.

---

## Overlapping IP Fragments

**When to use:** The sensor and the destination disagree on which bytes win in overlapping fragments, letting benign content satisfy the sensor while the host reassembles the malicious payload.

**Actions**

1. Determine the effective reassembly policy empirically for the pinned endpoint stack and the pinned NIDS build. Do not trust a "first/last/bsd/linux" label.
2. Generate overlap families: same-offset duplicates, partial overlaps, holes, and three-way overlaps; vary arrival order and test overlaps individually and combined.
3. Capture before and after the middlebox; compare the endpoint's reassembled application data against the NIDS alert payload and logs.
4. Confirm evasion only when the endpoint consumes the malicious byte stream while the sensor reconstructs benign bytes, ignores the sequence, or stops inspection. A sensor-only difference is insertion/noise, not evasion.
5. Re-test after OS, NIC-offload, firewall, or NIDS upgrades — any of these can change the effective path.

**Commands**

```bash
# Automated overlap case generation, replay, detection, policy comparison
git clone --recurse-submodules https://github.com/ANSSI-FR/pyrolyse
export PYROLYSE_PATH="$PWD/pyrolyse"
cd "$PYROLYSE_PATH/rust_code/reassembly_test_pipeline"
cargo build
# Select the protocol/target workflow from $PYROLYSE_PATH/ws/
```

**Notes**

- Overlap is typically expressed as overlapping TCP segments or overlapping IPv4/IPv6 fragments with non-monotonic or duplicated offsets.
- Modern results (2025) show pair-inferred policies are frequently inconsistent with three-chunk behavior; reassembly errors exist in OS kernels, embedded stacks, and NIDS implementations alike, affecting payload reconstruction, connection termination, and what the NIDS records.
- IPv6 overlaps are worth prioritizing: they break more implementations.

---

## TCP Segment Overlap / Reassembly Mismatch

**When to use:** Overlapping TCP segments let you place benign bytes where the sensor looks and malicious bytes where the host reassembles.

**Actions**

1. Pin the endpoint OS and the NIDS version/policy.
2. Send a benign segment first, then a malicious overlapping segment — or invert the order, matching the target's reassembly policy.
3. Keep overlaps tiny so the stream stays valid for the host while maximizing ambiguity for the sensor.
4. Measure at both capture points and against application-layer output.

**Commands**

```bash
# Inspect TCP overlap handling behaviour of the sensor vs the endpoint
sudo tcpdump -n -i eth0 -w overlap.pcap 'tcp[tcpflags] & tcp-push != 0'

# Replay a captured overlap sequence for comparison
sudo tcpreplay -i eth0 --topspeed overlap.pcap

# Build overlapping segments by hand
sudo python3 - <<'PY'
from scapy.all import *
ip = IP(dst="10.10.10.5")
tcp = TCP(sport=5555, dport=80, seq=1000, flags="PA")
# benign segment at seq 1000, malicious segment overlapping at seq 1005
benign = ip/tcp/Raw(b"GET /index.html")
mal    = ip/tcp/Raw(b"X")/TCP()  # replace with crafted overlapping segment
send(benign)
send(ip/TCP(sport=5555, dport=80, seq=1005, flags="PA")/Raw(b"malicious"))
PY
```

**Notes**

- Reassembly differences are the basis of most practical segment-based evasions; plain fragmentation alone rarely bypasses modern sensors.
- Expect connection teardown anomalies where the NIDS truncates or closes on the ambiguous stream.

---

## IPv6 Extension Header Chains

**When to use:** The inspected device parses only part of the IPv6 header chain, so pushing the L4 header deep in the packet (or out of the first fragment) hides the true protocol.

**Actions**

1. Confirm the target uses IPv6 and that the sensor inspects IPv6 at all.
2. Build a long extension-header chain (Hop-by-Hop, Routing, Destination Options, Fragment, AH) to displace TCP/UDP/ICMPv6.
3. Test a small first fragment containing only IPv6 + Fragment + options, with the L4 header carried in a later fragment (violates RFC 7112, which requires the full chain in the first fragment).
4. Combine extension headers with fragmentation for devices that only inspect the first fragment.
5. Validate against RFC 9098 operational guidance: devices should normalize or drop the traffic.

**Commands**

```bash
# Capture extension-header chains
sudo tcpdump -n -i eth0 'ip6 proto != 6 and ip6 proto != 17 and ip6 proto != 58'

# IPv6 fragmentation + extension headers with scapy
sudo python3 - <<'PY'
from scapy.all import *
send(IPV6(dst="2001:db8::5")/IPv6ExtHdrHopByHop(options=[IPv6ExtHdrSegmentRouting(segments_left=0)])/
     TCP(dport=80, flags="S"))
PY
```

**Notes**

- RFC 7112 requires the entire IPv6 header chain in the first fragment; devices accepting tiny non-compliant fragments are directly evadable.
- RFC 9098 defines operational handling for extension-header-bearing packets; strict deployments drop or normalize them, which is why most modern NIDSes are not fooled here.

---

## Raw Packet Crafting Toolkit

**When to use:** Standard scanners cannot express fragment overlap, unusual options, or malformed checksums; you need direct packet construction.

**Actions**

1. Choose the library: Scapy for interactive crafting and protocol work; sniffjoke for automated TCP/IP evasion suites.
2. Keep a per-case capture of what you sent (interface, timestamp) and what you received on both sides of the sensor.
3. Log the exact parameters for every case so a finding is reproducible.

**Commands**

```bash
# Scapy (install into a virtualenv to avoid touching the system interpreter)
pip install --user scapy
sudo python3 -c "from scapy.all import *; print(conf.version)"

# sniffjoke: automated TCP/IP spoofing and evasion suite
git clone https://github.com/vecna/sniffjoke
cd sniffjoke
./autogen.sh && ./configure && make
sudo ./src/sniffjoke -i eth0 -l 10.10.10.5

# PYROLYSE: overlap case generation and policy extraction
git clone --recurse-submodules https://github.com/ANSSI-FR/pyrolyse
export PYROLYSE_PATH="$PWD/pyrolyse"
cd "$PYROLYSE_PATH/rust_code/reassembly_test_pipeline"
cargo build
```

**Notes**

- Send all crafted traffic from a host inside the inspected zone.
- Offload settings on the sending NIC distort results — disable checksum and segmentation offload while testing.

---

## Defensive Hardening & Validation

**When to use:** You are advising the defender, or you need to prove that a candidate evasion no longer works after a fix.

**Actions**

1. Alert on conflicting overlap bytes rather than trying to model every stack.
2. Drop IPv6 overlap and non-compliant fragment combinations at the boundary.
3. Normalize ambiguous traffic before inspection (reassemble, then inspect).
4. Continuously retest the configured NIDS policy against the actually protected stack, not against a lab approximation.
5. Record the sensor version and policy alongside each retest result.

**Commands**

```bash
# Suricata: alert on IP fragment overlap (Eve JSON output)
sudo suricata -T -c /etc/suricata/suricata.yaml
grep -i 'defrag\|frag' /etc/suricata/suricata.yaml

# Reassembly sanity check after rule/config changes
sudo suricata -r replay.pcap -l /var/log/suricata --set unix-command.enabled=no
```

**Notes**

- The strongest control is the one that does not depend on OS-specific reassembly behaviour.
- Document the retest cadence and the exact NIDS build tested.

---

## Result Recording Template

| Field | Value |
|---|---|
| Test case ID | |
| Technique | TTL / padding / fragmentation / checksum / options / IP overlap / TCP overlap / IPv6 chain |
| Endpoint OS + kernel | |
| NIDS vendor / version / policy | |
| Capture points (before/after sensor) | |
| Sensor outcome (alert / pass / drop / error) | |
| Endpoint outcome (processed / discarded / session state) | |
| Evasion confirmed | yes / no (sensor-only difference = no) |
| Offload settings on sender | |
| Reproduction command | |
| Retest date | |
