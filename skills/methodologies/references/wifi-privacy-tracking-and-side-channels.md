# Wi-Fi Privacy, Tracking and Side Channels — Field Playbook

Scope: assess what an observer learns from Wi-Fi radio behavior when payload confidentiality (WPA2/WPA3) is intact. Every technique below requires radio proximity; none recovers the WPA/PSK key. All validation must occur against hardware you own or are authorized to test, using synthetic endpoints.

---

## Passive radio metadata collection

**When to use:** Baseline what a non-associated monitor-mode observer can learn before deciding whether deeper collection (fingerprinting, sensing, injection) is justified or authorized.

**Preconditions:** Monitor-capable adapter with a working driver; `tshark`/`dumpcap`; channel plan for the target BSS; elevated privileges; PCAPNG output to retain radiotap headers.

**Actions**

1. Record the target channel, BSSID, SSID, and security suite (from association/discovery frames, not from assumptions).
2. Capture in PCAPNG with radiotap enabled so signal/antenna metadata survives.
3. Extract only addressing, timing, length, and radio fields — omit payload capture unless required by scope.
4. Repeat under at least two usage states (idle vs. active device) to distinguish baseline churn from event-driven patterns.
5. Store captures with an explicit retention date; delete raw MAC-to-identity joins when the assessment ends.

**Commands**

```bash
# Confirm capture point and link type
dumpcap -i wlan0 -k

# Capture to PCAPNG (radiotap retained by default in pcapng)
dumpcap -i wlan0 -w capture.pcapng -f "wlan"

# Passive observer's view: addresses, length, timing, retries, signal
tshark -r capture.pcapng -Y wlan \
 -T fields -e frame.time_epoch -e wlan.sa -e wlan.da \
 -e frame.len -e radiotap.dbm_antsignal -e wlan.fc.retry

# Per-device traffic volume pattern (frame counts over time)
tshark -r capture.pcapng -Y wlan.fc.type_subtype==0x0080 \
 -T fields -e wlan.sa -e frame.len | awk '{n[$1]++} END{for(k in n) print n[k], k}' | sort -rn

# Association churn / deauth observation
tshark -r capture.pcapng -Y 'wlan.fc.type_subtype==0x000b || wlan.fc.type_subtype==0x000c' \
 -T fields -e frame.time_epoch -e wlan.sa -e wlan.bssid -e wlan.fixed.auth_seq
```

| Field | Reveals | Common tool support caveat |
|---|---|---|
| `wlan.sa` / `wlan.da` | Hardware or randomized identity | Randomized in probe vs. associated frames differs per OS |
| `frame.len` | Approximate plaintext size | Rounded up by padding/segmentation |
| `frame.time_epoch` | Event timing, jitter | Requires accurate capture clock |
| `radiotap.dbm_antsignal` | Proximity, coarse position | Adapter-dependent; absent in some PCAP conversions |
| `wlan.fc.retry` | Retransmission/duplication behavior | Useful for separating true events from duplicates |

**Note:** Encryption preserves approximate length and timing. Channel sounding intentionally reports how waves arrived. Do not represent metadata-only findings as content disclosure.

---

## Encrypted IoT event fingerprinting

**When to use:** Determine whether specific physical events (plug on/off, motion detection, door unlock) can be recognized from encrypted traffic patterns by an observer who never holds a key.

**Preconditions:** You own the target device and can trigger labeled events; a second vantage point can observe the device's radio without association if the threat model requires it; label set must be disjoint from the validation set.

**Actions**

1. Define a small set of labeled events and the exact trigger procedure for each.
2. Record multiple labeled sessions (≥10 per event, multiple days) from the same device.
3. Extract per-frame tuples of (direction, length, inter-frame delta) for protected data frames only.
4. Train a subsequence matcher that tolerates insertion, deletion and duplication (aggregation, retries, capture loss).
5. Validate on unseen sessions, unseen days, and at least one different RF environment.
6. Test mitigations one at a time: payload padding, batching, cover traffic, eliminating unnecessary cloud round-trips.
7. Record the operating point (false-positive rate) alongside recall; report per-event, not aggregate.

**Commands**

```bash
# Protected data frames only (subtype 0x0080/0x0088) -> direction, length, timing
tshark -r capture.pcapng -Y 'wlan.fc.type_subtype==0x0080 || wlan.fc.type_subtype==0x0088' \
 -T fields -e wlan.sa -e wlan.da -e frame.len -e frame.time_epoch \
 > frames.txt

# Build per-stream tuple file: direction, length, inter-frame delta (ms)
python3 - <<'PY'
import collections
streams = collections.defaultdict(list)
for line in open('frames.txt'):
    p = line.split()
    if len(p) < 4:
        continue
    key = p[0] if p[0] != p[1] else 'bc'
    streams[key].append((float(p[3]), int(p[2])))
out = open('tuples.txt', 'w')
for k, rows in streams.items():
    rows.sort()
    for i, (t, l) in enumerate(rows):
        dt = 0 if i == 0 else round((t - rows[i-1][0]) * 1000, 2)
        out.write(f"{k}\t{'out' if i % 2 == 0 else 'in'}\t{l}\t{dt}\n")
PY
```

**Reporting notes**
- Link-layer encryption never hides direction, approximate length, or timing.
- WPA3 or a VPN does not conceal the on-air shape.
- Published results (e.g., ~89% recall on the authors' IoT events) are environment-bound; recognize a device family in one lab is not evidence a specific event is identifiable elsewhere.

---

## MAC randomization and device fingerprinting

**When to use:** Assess whether randomized addresses actually prevent linkability of a client across SSIDs, time, or vantage points.

**Preconditions:** Observer able to capture probe requests and association frames over time; target client device(s) under your control; separate vantage points if cross-location unlinkability is in scope.

**Actions**

1. Capture probe requests and directed probe requests separately from associated traffic.
2. For each client, record the address used while scanning versus after association.
3. Extract the probe-request information-element (IE) sequence: order, presence, and vendor IE payloads.
4. Compare supported-rate sets, timing behavior, and state transitions across randomizations on the same device.
5. Look for stable directed probes or vendor IEs emitted before association.
6. Test hidden-SSID behavior: does it emit identifying active probes more often?
7. Attempt linking: match randomized probe observations to the associated address by timing or frame content.
8. Inventory the backend that defeats privacy addresses — DHCP, EAP-TLS identity, Passpoint, app logins, location/Wi-Fi positioning systems — and their retention periods.

**Commands**

```bash
# Probe requests: IE sequence and vendor content
tshark -r capture.pcapng -Y 'wlan.fc.type_subtype==0x0040' \
 -T fields -e frame.time_epoch -e wlan.sa -e wlan_mgt.ssid \
 -e wlan.rsn.akms.type -e wlan.tag.number

# Vendor-specific IEs carried by probes
tshark -r capture.pcapng -Y 'wlan.fc.type_subtype==0x0040 && wlan.tag.number==221' \
 -V | grep -E 'wlan.tag|802.11|vendor' | head -50

# Association / DHCP handoff correlation view
tshark -r capture.pcapng -Y 'wlan.fc.type_subtype==0x0000' \
 -T fields -e frame.time_epoch -e wlan.sa -e wlan.bssid -e wlan.fixed.auth_alg
```

| Assessment question | Pass indicator |
|---|---|
| Randomized scan addresses + per-network private address after association | Distinct address per SSID, reused only within association |
| Stable directed probes or vendor IEs pre-association | None emitted, or vendor IEs stripped |
| Hidden SSID | No increase in identifying active probes |
| Linkability of randomized observations | No timing/content match to associated address |
| Backend retention | Analytics/NAC/location purge beyond justified window |

**Standard notes:** IEEE 802.11bh-2024 standardizes support for randomized/changing MAC addresses while preserving session continuity, diagnostics, and trusted-ESS arrival recognition — it reduces dependence on permanent hardware addresses but is **not** an anonymity guarantee. IEEE P802.11bi (Enhanced Service with Privacy Protection) remained an active draft as of 2026 — do not report "802.11bi compliant" from marketing text; record vendor-specific features and validate on-air behavior instead.

---

## TSF and beacon covert-channel baseline

**When to use:** Determine whether beacons in a BSS show timing anomalies consistent with a covert channel, and whether a beacon source you control could be used to embed one.

**Preconditions:** Monitor capture over long enough a window to establish per-radio beacon cadence (≥1000 beacons per BSSID); ability to timestamp beacons accurately; for injection tests, an injection-capable adapter and written authorization to transmit.

**Actions**

1. Baseline each radio: beacon interval, sequence counter progression, TSF increments, and multi-BSSID ordering.
2. Compute the TSF residual against a fitted linear drift model per radio; treat the residual distribution as the natural jitter envelope.
3. Compare residuals across APs and BSSIDs — there is no required global order between beacons of different APs.
4. Flag repeatable residual patterns, timestamp discontinuities, and ordering anomalies.
5. Correlate anomalies with configuration/firmware changes on the AP.
6. To test the channel itself, transmit a known bit pattern from a controlled beacon source and verify the pattern survives decoding in the residual/ordering domain.

**Commands**

```bash
# Beacon cadence, sequence, TSF progression per BSSID
tshark -r capture.pcapng -Y 'wlan.fc.type_subtype==0x0008' \
 -T fields -e frame.time_epoch -e wlan.bssid -e wlan.beacon.fixed.btimestamp \
 -e wlan.seq -e wlan.sa | sort -k2,2 -k1,1 > beacons.txt

# Inter-beacon intervals (ms) and TSF deltas (us) per BSSID
awk '{if($2==p2){printf "%s\t%.3f\t%d\n",$2,($1-p1)*1000,$3-p3)} p1=$1;p2=$2;p3=$3}' beacons.txt
```

**Interpretation:** A controlled beacon transmitter can hide bits in beacon ordering and in carefully chosen TSF deviations resembling natural jitter, yielding a broadcast covert channel with no association or data frames. This does not let a passive outsider make an uncompromised AP exfiltrate data — the sender must control a beacon source. Ordinary clock drift is not proof of a covert channel; decoding an intentionally encoded lab message is.

---

## Encrypted frame-size side channel and off-path TCP hijacking

**When to use:** Test whether an off-path attacker on the same L2 segment can infer TCP connection existence and sequence state from victim Wi-Fi frame lengths and, if so, disrupt or inject into unprotected application traffic.

**Preconditions:** All of the following must hold: (a) attacker on the same L2 broadcast domain or with monitor+injection capability; (b) target addressing (victim IP, service port, server IP) known or discoverable; (c) injection interface able to emit spoofed TCP segments; (d) forged traffic reaches the victim; (e) network permits the resulting off-path assumption to hold (no strict anti-spoofing, no egress filtering on forged source). Application traffic must be unauthenticated/unencrypted at the application layer for injection impact — end-to-end TLS blocks payload injection.

**Actions**

1. Build a synthetic TCP service (e.g., `nc`-style echo or a scripted HTTP server) in a lab VLAN — never point at production services.
2. Place the monitor/injection host on the same L2 segment as the victim STA.
3. Establish the baseline: capture victim Wi-Fi frames while the synthetic connection is open, and note frame-length distribution.
4. Send a spoofed probe with a small ACK-sized expectation; observe whether the victim's encrypted frames change length (a differently sized RST) or go silent.
5. Repeat the probe and record whether the response pattern is stable enough to act as a binary oracle for "connection exists".
6. If stable, vary the probe to narrow TCP sequence/window state.
7. Attempt connection disruption (SSH-style) and injection into unprotected web traffic only inside the lab.
8. Record exactly which off-path and source-spoofing assumptions the network permitted.
9. Confirm that end-to-end authenticated encryption prevents content injection even when sequence state is inferred.

**Commands**

```bash
# Synthetic target service
python3 -m http.server 8080 --bind 0.0.0.0

# Monitor victim's encrypted frames and their lengths during the exchange
tshark -i wlan0 -Y 'wlan.sa==<VICTIM_MAC>' -T fields \
 -e frame.time_epoch -e frame.len -e wlan.fc.type_subtype

# Inject a spoofed TCP probe from the attacker host (source IP spoofed)
hping3 -S -p 8080 -a <SPOOFED_SRC_IP> -c 3 <VICTIM_IP>

# Observe frame-length oracle response on the victim link
tshark -i wlan0 -Y 'wlan.sa==<VICTIM_MAC>' -T fields -e frame.len | uniq -c
```

**Reporting notes:** The oracle is "small ACK vs differently sized RST vs silence" — contents remain encrypted. This is not a passive universal decryptor. Availability impact (SSH disruption) survives TLS; content injection does not.

---

## NAT mapping and TCP sequence-number leakage

**When to use:** Assess whether an attacker sharing the Wi-Fi segment can evict or conflict a NAT mapping and thereby infer sequence state or redirect victim traffic.

**Preconditions:** Two controlled clients on the same Wi-Fi (attacker + victim), each with a synthetic Internet endpoint (never an unrelated Internet session); NAT with port-preserving allocation; victim traffic to a service you own or have written permission to test.

**Actions**

1. Confirm client isolation is enforced at layer 2 and layer 3; verify with a test client before any further step.
2. Confirm LAN ingress rejects packets with spoofed source addresses.
3. Note the NAT's external port allocation policy — predictable/preserved ports are the core weakness.
4. Note whether TCP state and window validation are retained when a mapping is updated or deleted.
5. From the attacker client, infer the victim's server connection and attempt to force a conflicting mapping.
6. Observe whether packets reach the attacker that reveal server sequence state; attempt to reconstruct the original mapping.
7. Test whether close, redirect, or injection into unprotected TCP traffic is possible inside the lab.
8. Stop immediately if any unrelated session is affected — mapping eviction terminates live connections.

**Commands**

```bash
# From attacker client: attempt to infer/occupy a victim mapping port
python3 - <<'PY'
import socket
for port in (40000, 40001, 40002):
    s = socket.socket(); s.settimeout(1)
    try:
        s.connect(('<VICTIM_PRIVATE_IP>', 8080))
        print('mapped', port, 'reachable')
    except Exception as e:
        print('mapped', port, 'blocked:', type(e).__name__)
    finally:
        s.close()
PY

# Watch victim-side mapping churn on the lab router (if observable)
tcpdump -ni <lab_iface> 'tcp port 8080' -w nat_churn.pcapng
```

**Hardening checklist to report against**

| Control | Desired state |
|---|---|
| L2 client isolation | Enforced between stations |
| L3 client isolation | Enforced between stations |
| Anti-spoofing ingress | LAN packets with spoofed source addresses rejected |
| NAT external port allocation | Randomized / conflict-hardened |
| Mapping update/delete | TCP state and window validation retained |
| Application transport | End-to-end authenticated encryption required |

---

## CSI and beamforming-feedback sensing assessment

**When to use:** Determine whether physical activity (presence, motion, gestures, keystrokes) is inferable from ambient Wi-Fi signals, and whether such inference is being used as an authentication or biometric signal.

**Preconditions:** For CSI extraction: research firmware or driver exposing CSI (e.g., Intel 5300/AX-series CSI tools) — note this differs from commodity adapter behavior. For BFI: a capture capable of decoding the feedback matrix. For any conclusion: a training/validation split by day, room, and subject.

**Actions**

1. Define the claim under test: presence detection, motion tracking, gesture, keystroke, or through-wall occupancy.
2. Capture baseline CSI/BFI with no activity, then with each activity class.
3. Train and validate strictly separated: cross-day, cross-room, unseen-subject.
4. Test active-adversary variants: replayed CSI/BFI frames, relayed frames, geometric mimicry, and environmental perturbation (moving furniture/people).
5. If CSI/BFI gates access, attempt access with spoofed/replayed measurements and with a non-RF recovery factor (PIN, token) — a classifier is not an authenticator.
6. Measure identity/location metadata exposure: what the sensing system retains, who can query it, and export paths.
7. Report the effect of chipset, sounding behavior, antenna geometry, distance, and RF environment on accuracy.

**Commands**

```bash
# CSI capture from research-firmware adapter (per vendor tooling, e.g.)
python3 csiread.py /dev/wlan0 --save csi.bin

# BFI decode from a monitor capture
tshark -r capture.pcapng -Y 'wlan.fc.type_subtype==0x000d' -V | \
 grep -A40 'Beamforming' | head -60

# Quick statistical sanity check on CSI amplitude
python3 - <<'PY'
import numpy as np
d = np.load('csi.bin')
print('shape', d.shape, 'mean|amp|', np.abs(d).mean(), 'std', np.abs(d).std())
PY
```

**Reporting notes:** Passive motion tracking from multipath strength changes of ordinary ambient transmissions requires neither WLAN compromise nor CSI access. BFI has supported keystroke inference; plaintext BFI has supported through-wall occupancy inference; spoofed unencrypted frames can stimulate automatic ACKs from XR headsets, letting a remote receiver harvest CSI and infer typing/hand movement. These are sensing/privacy attacks, **not** Wi-Fi passphrase recovery. Do not claim a generic exploit from a classifier's accuracy.

---

## IEEE 802.11bf WLAN sensing protocol surface

**When to use:** Assess a network that advertises or implements WLAN sensing as an explicit protocol feature rather than as a research-firmware extraction.

**Preconditions:** Target AP/station support for 802.11bf (sensing capability advertisement, measurement session setup, sensing-marked transmissions, measurement feedback exchange). Requires monitor capture of management frames and, ideally, an authorized sensing STA for session setup.

**Actions**

1. Capture the sensing capability advertisement and parse which frames carry sensing marks.
2. Observe measurement session establishment: initiator and responder roles, session identifiers, and handshake exchanges.
3. Test authorization and access control: initiator/responder ACLs, user consent prompts, whether unauthenticated or unauthorized peers can request or respond to measurements.
4. Determine whether measurement results are protected (confidentiality/integrity) and whether feedback is transmitted in the clear.
5. Test request-rate limits and abuse potential (flooding a responder, forcing measurement sessions).
6. Check cross-BSSID and MLO behavior: can measurements span cells, and does that leak identity/location across them?
7. Replay, relay, and environmentally manipulate measurements; observe whether an alarm, presence decision, or access-control action can be induced.
8. Inventory retention and export: where measurement data is stored, who can access it, retention windows.

**Commands**

```bash
# Look for sensing capability elements / measurement setup exchanges
tshark -r capture.pcapng -Y 'wlan.fc.type_subtype==0x000b || wlan.fc.type_subtype==0x000c' \
 -T fields -e frame.time_epoch -e wlan.sa -e wlan.da -e wlan_mgt.fixed.category_code \
 | uniq -c

# Dump full management frames for element-level inspection
tshark -r capture.pcapng -Y wlan.fc.type_subtype==0x0008 -V | less

# Replay a captured sensing-related frame in a controlled lab
tcpreplay -i wlan0 --enetseq=fixed capture.pcapng
```

---

## Side-channel findings register

**When to use:** Structure results so the reader can distinguish confidentiality, integrity, availability, and privacy impact, and can see which preconditions were required.

**Actions**

1. For each technique attempted, record: preconditions satisfied, preconditions absent, tool/firmware used, vantage point, and whether the target was synthetic.
2. Classify impact separately: content disclosure vs. metadata leakage vs. linkability vs. physical sensing vs. availability.
3. Record the baseline and the tested mitigation, one change at a time.
4. State explicitly what was **not** proven (e.g., "no WPA key recovery attempted/possible"; "beacon covert channel demonstrated only with a controlled transmitter").
5. Attach a retention/destruction date for captures and derived datasets.

| Finding class | Minimum evidence required |
|---|---|
| Metadata leakage | Capture + field-extraction commands + vantage point |
| Event fingerprinting | Labeled training set + disjoint validation set + operating point |
| Device linkability | Repeat observations across randomized addresses with linking criterion |
| Covert channel | Successful decode of an intentionally encoded lab message |
| TCP side channel | Oracle reproduction in lab + stated off-path assumptions |
| NAT mapping attack | Two controlled clients + synthetic endpoint + affected control list |
| Sensing inference | Cross-day/room/subject validation + adversary variants |
| Protocol-level sensing abuse | Session setup capture + authorization/consent test results |
