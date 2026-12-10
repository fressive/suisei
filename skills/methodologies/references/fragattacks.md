# FragAttacks & Fragile Frames — Field Playbook

## Scope and applicability

802.11 fragmentation (multiple MAC fragments reassembled into one MSDU) and aggregation (A-MSDU, several subframes inside one encrypted QoS data frame) create two security boundaries: how decrypted bytes are interpreted, and whether combined fragments share one key/security association. FragAttacks break one of those bindings. The PTK is not recovered and CCMP/GCMP is not broken — valid encrypted material is parsed, cached, or combined under the wrong context.

Affected across WPA2 and WPA3 (CCMP, GCMP, TKIP). A network advertising CCMP/GCMP is not itself a finding; the finding is a specific receiver accepting an invalid parsing/reassembly transition and then delivering an attacker-chosen packet, leaking data, or crashing.

| Class | Precondition | Creds needed | Impact |
|---|---|---|---|
| Design flaw (3 CVEs) | Multi-channel on-path MitM (2 radios, different channels); victim exchanges attacker-shaped IPv4 packet with attacker server | Yes (valid session) | Injection / data leakage |
| Implementation flaws (8 CVEs) | Some accept directly injected plaintext or malformed frames | Often no | Injection, crash, pre-auth forwarding |
| Fragile Frames credential-free detection (2025) | Controlled response only; no end-to-end exfil chain | No | Vulnerable primitive detection |
| Mesh mitigation bypass CVE-2025-27558 | 802.11s mesh BSS, compat mitigation enabled (not SPP) | Yes | Second subframe injection |

## Requirements and preconditions

- Two attacker radios able to relay real encrypted frames between AP and client on **different channels**. This is not an Evil Twin that terminates a new session.
- Modified drivers that preserve attacker-controlled fragment number, sequence number, and QoS header fields.
- The official FragAttacks repo README documents kernels **up to 5.12** and specific patched drivers/firmware. An unsupported modern kernel yields false negatives.
- The Fragile Frames artifact requires the documented `linux-driver-backports-6.1.110` build and a reboot.
- Use a disposable compatible kernel/VM, not a daily workstation, for backports.
- SPP A-MSDU support is essentially absent in the wild (advertised by ~0.03% of observed networks), so assume the compatibility heuristic is what is deployed.

## Setup: official FragAttacks test suite

**When to use:** You need a reproducible validation harness with patched hostap components and traffic isolation; the patched stack is part of the experiment, not optional.

1. Clone and build.

```bash
# Clone the official FragAttacks validation suite.
git clone https://github.com/vanhoefm/fragattacks.git
# Enter the FragAttacks research directory.
cd fragattacks/research
# Build the patched hostap and supporting components.
./build.sh
# Create the Python environment required by the harness.
./pysetup.sh
```

2. Before every run, activate the environment as root and isolate interfering traffic.

```bash
# Enter the FragAttacks research directory.
cd fragattacks/research
# Open a root shell so the harness can configure and inject through raw Wi-Fi interfaces.
sudo -s
# Activate the FragAttacks Python environment.
source venv/bin/activate
# Isolate host traffic that would interfere with the test.
./droptraffic.sh
```

3. Configure `client.conf` for an AP target; add `--ap` to create the test network for a client.

4. Run the mandatory sanity checks first (see next section). Do not substitute a random injection adapter.

## Sanity checks and one-variable-at-a-time testing

**When to use:** Before every test campaign — a failed baseline invalidates all "not vulnerable" results.

1. Prove ordinary and fragmented connectivity works.

```bash
# Run the baseline connectivity sanity check.
./fragattack.py wlan0 ping
# Run the fragmented encrypted-ping sanity check.
./fragattack.py wlan0 ping I,E,E
```

2. Only after both pass, change one aggregation/fragmentation property at a time.

3. Use a separate injection adapter when required by the matrix.

```bash
# Run the sanity check with a separate injection adapter.
./fragattack.py wlan0 --inject wlan1 ping
```

4. Some tests require a managed-mode capture on the device under test, repeated attempts, rekey configuration, or `--full-reconnect`. Follow the repository's exact command matrix.

5. Validate the radio preserves sequence, fragment, and QoS fields before trusting results.

## Technique: A-MSDU flag injection (CVE-2020-24588)

**When to use:** You have a multi-channel MitM plus a victim that exchanges a specially shaped IPv4 packet with a server you control; target is a normal infrastructure BSS (not mesh) without SPP A-MSDU.

Mechanism: the A-MSDU Present bit in the QoS header is masked to zero before CCMP/GCMP authentication, so it can be flipped 0→1 without invalidating the MIC. The receiver then parses ordinary LLC/SNAP bytes (`AA:AA:03:00:00:00`) as A-MSDU subframe headers.

1. Serve a specially shaped IPv4 packet whose controllable IP fields/payload cause one apparent subframe to carry an attacker-chosen Ethernet/IP packet.
2. MitM recognises the encrypted frame by length and flips only the A-MSDU Present bit.
3. Frame verification succeeds; receiver interprets LLC/IP bytes as subframe headers.
4. Victim releases the attacker-controlled subframe beyond the Wi-Fi encryption boundary (e.g. Router Advertisement, DNS selection, reaching a protected local service, bypassing AP NAT/firewall assumptions).

Reference impact only: end-to-end TLS still protects correctly validated HTTPS content.

Mitigation semantics: SPP A-MSDU authenticates the parser choice (root fix). The compatibility mitigation rejects a suspicious A-MSDU whose **first subframe destination equals `AA:AA:03:00:00:00`** — remember this heuristic when reading the mesh bypass below.

## Technique: mixed-key fragment reassembly (CVE-2020-24587)

**When to use:** Strict design attack; needs fragmented traffic and carefully aligned PNs around a rekey. The non-consecutive-PN implementation flaw (below) removes most of the timing constraint, so prefer it where available.

1. Under PTK K1, victim client sends a fragmented packet whose first fragment starts a packet addressed to your server.
2. MitM forwards only fragment 0; AP verifies under K1, decrypts, caches plaintext.
3. Client and AP rekey to K2; the K1 plaintext remains eligible for reassembly on a vulnerable receiver.
4. MitM takes a later legitimate fragment containing selected victim data, assigns the cached packet's unauthenticated sequence identity, forwards it when its PN satisfies the receiver's expected order.
5. AP validates it under K2, then combines it with the K1 fragment. No final MIC covers the reassembled packet → forged packet delivered to your server.

Each fragment passes its own crypto check; the flaw is that the final packet mixes plaintext authenticated under two keys. Correct receivers record key identity/SA with every cached fragment.

## Technique: fragment-cache poisoning (CVE-2020-24586)

**When to use:** Hotspot or Enterprise WLAN where different users hold different pairwise keys; target AP does not clear incomplete fragments on disconnect/association.

1. Associate legitimately with the AP, but use the target client's MAC address; send only fragment 0 of a crafted packet. AP decrypts with your PTK and stores plaintext under that transmitter/sequence identity.
2. Disconnect. Vulnerable AP keeps the incomplete fragment instead of deleting it with the association.
3. Real client connects with its own credentials, receiving a different PTK.
4. MitM waits for a suitable fragmented packet from the client, rewrites the later fragment's unauthenticated sequence identity to match the poisoned cache entry.
5. AP joins your stale prefix to the victim's fragment and emits the packet — victim data to you, or injected packet internally.

This is not ciphertext replay: the AP already decrypted and cached your fragment and wrongly carried that plaintext across two associations. Correct implementations clear incomplete fragments on disconnect, association, reauthentication, and key replacement, and bind each entry to the current SA.

## Technique: implementation flaws (direct injection)

**When to use:** Prefer these over the design attacks — easier preconditions, often no credentials, direct plaintext injection rather than decryption.

| CVE | Flaw | Practical effect |
|---|---|---|
| CVE-2020-26146 | Non-consecutive PNs accepted | Fragments from unrelated frames combined; removes rekey timing constraint on CVE-2020-24587 |
| CVE-2020-26147 | Plaintext fragment mixed with encrypted fragment | Protecting only first/last/any one fragment can make the whole reassembled packet appear trusted |
| CVE-2020-26140 | Plaintext frames accepted in a protected BSS | Direct packet injection |
| CVE-2020-26143 | Plaintext rejected but split plaintext fragments accepted | Same payload delivered as fragments |
| CVE-2020-26145 | Plaintext broadcast fragments processed as complete frames | Unicast IP/ARP inside a broadcast 802.11 frame |
| CVE-2020-26144 | Fake EAPOL A-MSDU | Plaintext A-MSDU with EAPOL-looking LLC/SNAP header admitted as handshake traffic, later subframe parsed as attacker data |
| CVE-2020-26139 | Pre-auth EAPOL forwarded and re-encrypted | AP relays EAPOL from associated-but-unauthenticated station to another client; flipping A-MSDU bit in the re-encrypted frame injects attacker EAPOL bytes as subframes |
| CVE-2020-26142 | Fragment treated as complete frame | Bypasses required reassembly checks even when fragmentation is "unsupported" |
| CVE-2020-26141 | Missing TKIP MIC (Michael) verification | Loses the final-MSDU check that blocks CCMP/GCMP-style mixed-fragment attacks |

Report these individually: packet injection ≠ key recovery; a crash ≠ exfiltration; a tool saying it transmitted a malformed frame ≠ proof the target accepted it.

## Technique: mesh bypass of the A-MSDU mitigation (CVE-2025-27558)

**When to use:** Target is an 802.11s mesh BSS with the compatibility mitigation enabled (first-subframe destination == `AA:AA:03:00:00:00` check) and no SPP A-MSDU.

Mechanism: an 802.11s mesh data payload carries a Mesh Control field before LLC/SNAP, plus a 0-, 6-, or 12-byte Mesh Address Extension depending on the Mesh Control flags. When misparsed as an A-MSDU, the first apparent destination comes from Mesh Control, not the LLC/SNAP marker — the existing check inspects the wrong offset and never sees `AA:AA:03:00:00:00`.

1. Shape an IPv4 packet so Mesh Control + optional address extension + padding consume the first apparent subframe.
2. Align the following bytes as a second A-MSDU subframe fully controlled by you.
3. Flip the still-unauthenticated A-MSDU Present bit; the mesh receiver accepts and injects that second Layer-2 frame.
4. Correct defense parses the Mesh Control flags first, computes the real LLC/SNAP offset including the optional address extension, and checks for the marker at that computed offset.

This is a bypass of the CVE-2020-24588 compatibility fix in mesh BSSs, not a general break of mesh encryption.

## Reproduce the mesh flaw and the fixed behavior

**When to use:** Validate your understanding of the bypass and the defense against a known-good reference before touching production gear.

1. Clone and build the artifact.

```bash
# Clone the official Fragile Frames artifact, including its submodules.
git clone --recursive https://github.com/vanhoefm/fragattacks-survey-public.git
# Enter the cloned artifact.
cd fragattacks-survey-public
# Build the patched hostap stack and virtual Wi-Fi drivers.
./build_all.sh
```

2. Install the documented `linux-driver-backports-6.1.110` build and reboot.

3. Three terminals:

```bash
# Terminal 1: create the virtual mesh topology with the old mitigation enabled.
./start_hwsim.sh mesh-attack

# Terminal 2: start the victim mesh station.
./start_mesh1.sh
```

```bash
# Terminal 3: run the official injection and verify it on the victim interface.
cd hostap-mesh-poc/research
# Open the root shell required to control the virtual Wi-Fi interfaces.
sudo -s
# Activate the Python environment created by the artifact setup.
source venv/bin/activate
# Inject the crafted frame through wlan2 and verify delivery on victim wlan1.
./client.py wlan1 wlan2
```

4. `ATTACK WORKLED!` / received injected packet = victim interface received the crafted packet.

5. Repeat with the defense:

```bash
./start_hwsim.sh mesh-defense
./client.py wlan1 wlan2
./client.py wlan1 wlan2 --test-normal
```

6. A failed attack **without** the `--test-normal` positive control is inconclusive.

## Credential-free detection (Fragile Frames, 2025)

**When to use:** Large-scale or no-credential survey; you want evidence of a vulnerable primitive, not a full exploitation chain.

1. Use the ten active detection methods covering six FragAttacks CVEs without WLAN credentials; the survey used five sufficiently reliable tests.
2. Observed behaviors to look for: accepting plaintext frames, forwarding pre-authentication EAPOL traffic, accepting a fake-EAPOL aggregate, accepting spoofed A-MSDU parsing.
3. Record the exact test, target role, and observed frame. Do not collapse any positive result into a generic "FragAttacks vulnerable" label.
4. State clearly in the report that credential-free tests detect a vulnerable primitive, not every end-to-end exfiltration chain.

## Interpreting harness results

| Signal | Meaning | Action |
|---|---|---|
| `TEST COMPLETED SUCCESSFULLY` | Attack/test condition succeeded | Save full output and validation capture |
| Timeout | Inconclusive | Verify sanity checks, sleep state, fragment lifetime, channel, adapter behavior |
| "Not vulnerable" | Only valid if both sanity pings passed first | Invalidate otherwise |
| Crafted frame accepted | Parser/reassembly flaw present | Still separate from application-level impact |

1. Map a successful test to the design flaw / CVE using the repository's maintained summary.
2. Separate device acceptance of a crafted frame from demonstrated application-level impact.
3. Pin AP/client firmware, driver, kernel, and test-tool commit in the report.

## Live assessment procedure

**When to use:** Production engagement on deployed gear, AP and client roles.

1. Inventory AP, client, chipset, driver, and firmware versions; map them to the official FragAttacks test coverage.
2. Test **both AP and client roles** — aggregation, fragmentation, cache, and queue behaviour differ by direction.
3. Capture the baseline and each individual test case with a second radio; never infer a vulnerability from tool output alone.
4. Classify the result: original design flaw / implementation flaw / 2025 mesh A-MSDU mitigation bypass.
5. Confirm concrete impact: plaintext injection, cache poisoning, frame acceptance, leakage, or only a malformed-frame crash.
6. Extend scope beyond APs and clients: extenders, mesh nodes, wireless bridges.
7. Exercise reconnect, rekey, and roaming boundaries.
8. Repeat across WPA2, WPA3, PMF, and rekey states relevant to the deployment.
9. Check whether client isolation, endpoint firewalling, and end-to-end TLS reduce exploitation — without claiming they fix the parser/fragmentation flaw.
10. Retest after firmware upgrades; a product-family advisory does not prove the deployed driver, firmware, and operating mode execute the corrected parser and cache rules.
11. Report the exact test identifier, direction, frame trace, affected build, and vendor remediation status.

## Defensive guidance

- Patch APs, controllers, client OS, drivers, and radio firmware together; fragmentation fixes exist in several layers.
- Replace unsupported IoT and mesh equipment that cannot receive fixes.
- Enforce end-to-end TLS and authenticated DNS/application protocols — Wi-Fi encryption alone is not an application trust boundary.
- Use client isolation and segmentation as defense in depth, and test them separately for AirSnitch-style bypass.
- Regression-test fragmentation and aggregation after major wireless-stack updates.
