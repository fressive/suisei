# Wi-Fi DoS and Management-Frame Field Playbook

## Scope, authorization, and safety envelope

**When to use:** Availability testing of a Wi-Fi BSSID in an authorized engagement where the client is in scope, and where RF disruption, association exhaustion, or forged management frames are permitted test objectives.

Rules of engagement to fix in writing before touching the radio:

| Constraint | Decision to record |
|---|---|
| Authorized BSSIDs / channels | Explicit list; everything else is out of scope |
| Permitted frame types | Which of deauth, disassoc, auth, EAPOL, beacon are allowed |
| Rate ceiling | Packets/sec and total burst count per target |
| Duration | Start time, maximum elapsed time, hard stop |
| Collateral radius | Whether neighboring APs/tenants may be affected |
| Detection contact | Who to notify if availability drops on the target's critical network |

Non-negotiable operating rules:

1. Never run an unbounded flood as a first action. Every flood mode gets a rate flag, a burst count, and a start/stop condition.
2. RF-layer tests affect every device on the channel, including non-target tenants. Treat them as last-resort and confirm spectrum/legal constraints with the client beforehand.
3. Keep a terminal open with the interface in monitor mode to confirm the interface name and channel after every `airmon-ng` cycle.
4. Capture continuously during the test so you can distinguish "frame left the radio" from "target actually lost service".
5. Define the abort trigger before the test (watchdog reset, loss of management plane, legitimate client SLA breach) and stop on it, not on completion of the planned run.

## Triage: operating mode, channel, and PMF posture

**When to use:** Before any injection. You need the target channel, the BSSID, the associated client MAC, and whether management frames are actually protected for that specific link.

| Item | How to obtain | Note |
|---|---|---|
| Interface supporting injection | `iw dev`, `airmon-ng --check` | VIFs on one PHY share one channel and driver concurrency limits |
| Target channel | Passive capture / `iw dev wlan0mon link` | Injection must match the channel |
| AP BSSID | Capture of beacons for the target SSID | Note multiple APs for the same SSID (mesh/roaming) |
| Associated client MAC | Capture of data frames / association | Idle clients may not appear immediately |
| PMF posture | AP's MFPC/MFPR advertisement + client's Association Request | WPA3 mandates PMF; WPA2 may be optional/required — cipher alone does not tell you |
| Protection of the radio link | Association Request/Response cipher suite, RSN IE | Determines whether EAPOL/key-state attacks are even meaningful |

Actions:

1. Enumerate radios and confirm at least one adapter is in monitor mode and capable of raw frame transmission.
2. Capture passively for the target channel; record BSSID, client MACs, and negotiated RSN parameters.
3. Read the RSN IE from the AP beacon/association response for MFPC/MFPR and the client's Association Request to see what the link actually negotiated.
4. Record baseline client behavior: association latency, throughput, DHCP success, CPU/memory of the AP if you have telemetry, and time to recover after a deliberate single deauth.

## Attack surface map

**When to use:** Choosing which technique to attempt once triage is complete. Ordered by the resource that gets exhausted.

| Layer | Resource consumed | Example technique | PMF mitigates? |
|---|---|---|---|
| RF | Airtime / spectrum | Continuous or reactive jamming | No |
| Discovery | Beacon/probe processing, IE parsing state | Beacon/probe floods, malformed IEs | Usually no |
| Authentication | Association table slots, SAE token state, CPU | Spoofed-MAC auth/assoc flood, SAE Commit work | Limited/no |
| Associated management | Station state machine, key counters | Forged deauth/disassoc, robust action frames | Yes, if required and correctly implemented |
| Key / state | EAPOL state machine, rekey timers, replay counters | EAPOL churn, rekey bugs, TKIP countermeasures | Usually no |
| Medium access | NAV reservations, Block Ack state, PS queues | Forged RTS/CTS duration, NAV reservation, power-save queue abuse | No/limited |
| PHY feedback | Precoding / MU-MIMO scheduler state | Poisoned sounding reports to degrade downlink | No |
| Roaming / topology | Neighbor relations, FT/mesh state | CSA/Quiet floods, BSS transition abuse, MLO link churn | Varies |
| Implementation | Parser memory, watchdog budget | Malformed frame crash, leak, firmware reset | Depends on the bug |

Note the asymmetry: PMF covers exactly one cell of that table. Do not report "PMF is on, therefore the Wi-Fi is not attackable" — jamming, pre-association floods, EAPOL/key-state abuse, and firmware bugs remain valid.

## Technique: bounded deauthentication / disassociation injection

**When to use:** To validate whether forged post-association management frames can evict a station from the target BSSID. Target this when the client's Association Request did **not** negotiate required PMF, or when the AP advertises PMF as optional and you want to confirm enforcement empirically.

Semantics to keep straight: a deauthentication frame claims the authentication relationship is gone; a disassociation frame claims the association is gone while leaving lower-layer authentication conceptually intact. Absent PMF, the receiver cannot prove the sender's identity, so an injector that copies the AP and client addresses can induce either endpoint to discard legitimate state.

Actions:

1. Put the selected adapter into monitor mode on the target AP's channel. Use the interface name actually returned by `airmon-ng`; the example name `wlan0mon` is a placeholder. Remember a VIF does not create a second radio.
2. Capture in parallel so you can correlate injected frames with client-side disconnects.
3. Start with a three-frame broadcast burst against the BSSID and observe which clients drop and how fast they reassociate.
4. If the broadcast burst does not visibly affect the target client, repeat with the specific client MAC in `-c` to confirm the client is reachable and active.
5. Validate the result against the negotiated PMF state: if the link required PMF, a correctly forged unprotected frame must be discarded by the client.
6. Record: frames transmitted, clients that disconnected, reassociation latency, and whether the AP's PMF advertisement matched the client's request.

```bash
# Put the selected adapter in monitor mode on the AP's channel; use the returned name below.
sudo airmon-ng start wlan0 "${CHANNEL}"

# Ask every station on the BSSID to reconnect with three broadcast deauthentication frames.
sudo aireplay-ng --deauth 3 -a "${AP_BSSID}" wlan0mon

# Send a bounded deauthentication burst to the selected test station.
sudo aireplay-ng --deauth 3 -a "${AP_BSSID}" -c "${CLIENT_MAC}" wlan0mon

# Make MDK4 discover and test AP/client pairs belonging to this BSSID at a low rate.
sudo mdk4 wlan0mon d -B "${AP_BSSID}" -s 2

# Restrict MDK4 to traffic between this BSSID and this station.
sudo mdk4 wlan0mon d -B "${AP_BSSID}" -S "${CLIENT_MAC}" -s 2
```

Backend notes that matter operationally:

- `aireplay-ng` sends the requested frame count and exits on its own. `-c` targets one client; omitting `-c` uses the broadcast destination.
- Never default to `--deauth 0` / `-0 0`. Those transmit continuously until interrupted and hold every client on the BSSID offline.
- `mdk4` mode `d` first watches data traffic to learn AP/station pairs, then emits deauth and disassoc frames in both directions. With `-B` only, every observed pair for that BSSID is eligible; adding `-S` requires that specific station. An idle station that produces no observable pair may never be selected.
- `-s 2` caps MDK4 at two packets per second in this mode. Without `-s`, upstream MDK4 defaults to unlimited.
- `-B`/`-S` filters exist in current upstream MDK4. Older packaged builds may expose only the `-b` blacklist-file and `-w` whitelist-file options — check the mode help before relying on the newer flags.
- Airgeddon can drive either backend from its DoS menu (Deauth/disassoc amok MDK4 attack, Deauth aireplay attack), but it cannot take attack/BSSID/station/rate as launch parameters. Use the direct bounded commands when exact scoping matters.

## Technique: authentication and association exhaustion

**When to use:** To determine how many concurrent association attempts the AP (or its controller/RADIUS/DHCP dependencies) tolerates, and whether table entries can be kept alive with incomplete exchanges.

Prerequisites: knowledge of the association path (open auth + WPA2/SAE handshakes, or enterprise 802.1X with a live RADIUS), radio-side access to the target channel, and a client-visible success/failure oracle. Confirm per-radio, per-BSSID, and centralized controller limits in the client's documentation before testing.

Actions:

1. Establish baseline: association latency for legitimate clients, AP CPU/memory, and the size of the association/SAE table if the platform exposes it.
2. Ramp the request rate in small increments from a single permitted radio, measuring after each step.
3. Test two variants separately — (a) many distinct spoofed source MACs, and (b) a small number of MACs held in a deliberately incomplete exchange until timeout.
4. At each step, measure impact on legitimate clients and the recovery time after the flood stops.
5. Stop immediately before a watchdog reset or loss of management access; both are escalation beyond "availability degradation" and can affect recovery.
6. Include the control-plane path in the assessment: a controller-backed AP may fail open, fail closed, or fail to allocate a radius, which changes the finding's severity.
7. Check SAE anti-clogging token behavior separately: if the AP does expensive work before verifying the sender can receive, token state exhaustion is possible even when anti-clogging is nominally present.
8. Report the rate at which the failure appeared, not just "it failed".

MDK4 ships authentication, deauthentication, EAPOL, beacon and other stress modes, but flag names and availability differ between packaged builds. Always resolve the syntax for the build on the box:

```bash
# Show all modes supported by this mdk4 build.
mdk4 --fullhelp
# Inspect the exact syntax of this mdk4 mode.
mdk4 --help a
# Inspect the exact syntax of this mdk4 mode.
mdk4 --help d
```

## Technique: EAPOL and key-state churn

**When to use:** When the association layer is protected (PMF irrelevant to this) and you want to stress the key negotiation, rekey path, or replay counters rather than the management layer. Relevant for enterprise 802.1X (EAPOL) links and for rekey-implementation review.

Preconditions: the target link negotiates EAPOL or a key handshake that tolerates repeated attempts; a capture path to observe whether the peer completes or aborts the handshake; and client agreement to allow handshake aborts.

Actions:

1. Capture one successful handshake and note the message sequence the peer expects.
2. Inject a bounded number of truncated or replayed handshake elements at a low rate using the EAPOL stress mode available in your MDK4 build (resolve flags via `mdk4 --help e`).
3. Observe whether the peer aborts the exchange cleanly or leaves state allocated until timeout.
4. Watch for rekey-timer anomalies: missed rekey, key installation failures, or a station that silently stops sending traffic.
5. Test counter and implementation-specific behavior last and only if a specific hypothesis (replay window handling, TKIP countermeasures, rekey bug) exists — those are product-specific bugs, not generic floods.

## Technique: beacon and probe flooding

**When to use:** To test discovery-layer robustness: beacon IE parsing, probe-response generation, and per-SSID neighbor tables.

Preconditions: monitor mode on the target channel; agreement on whether flooding the channel (not just the target BSSID) is permitted.

Actions:

1. Use MDK4's beacon stress mode with an explicit rate limit and a short burst.
2. Compare AP CPU load, beacon interval stability, and client association success before/during/after.
3. Watch for AP-side resets, neighbor-list overflow, or channel-switch decisions triggered by excessive beacons.
4. Attempt malformed/custom IE injection only after plain flood testing, and only with a crash hypothesis in hand.

## Technique: medium-access abuse (NAV / RTS-CTS / Block Ack)

**When to use:** When you want to deny service without touching the management plane — for instance if the client enforces PMF but you still need a confidentiality-neutral availability result.

Preconditions: capable of injecting frames on the target channel; awareness that these techniques affect other devices sharing the medium.

Actions:

1. Inject frames with crafted duration/ID fields to hold NAV reservations and defer other stations' transmissions.
2. Probe Block Ack and power-save queue handling with malformed or replayed control frames.
3. Measure medium utilization from the capture rather than inferring impact from client ping loss alone.
4. Keep the rate low enough that the effect is attributable; higher rates blur RF interference into the result.

## Technique: RF-layer jamming

**When to use:** Only when management-layer approaches are blocked and the engagement explicitly authorizes RF interference. It is the last technique to reach for.

Preconditions: written authorization covering spectrum interference; confirmation that collateral impact on neighboring APs and tenants is acceptable; client-side detection of the outage.

Actions:

1. Establish the stop condition and the person to notify before transmitting.
2. Prefer short, bounded interference bursts over continuous jamming.
3. Record measured airtime occupancy and observed client behavior per burst.
4. Terminate immediately on the trigger and confirm recovery time.
5. Report impact radius explicitly — an RF-layer result describes the channel, not the BSSID.

## Technique: roaming and topology churn

**When to use:** In multi-AP, mesh, 802.11r/k/v, or MLO deployments where the target's availability depends on neighbor selection rather than on its serving AP.

Preconditions: inventory of the roaming topology and the intended resident BSSID; capture capability on multiple channels.

Actions:

1. Capture channel-switch announcements (CSA/Quiet) and BSS transition frames in normal operation to learn the legitimate sequence.
2. Replay or forge channel-switch announcements within the authorized rate to see whether the client is forced to an unintended channel or to a downgraded neighbor.
3. For 802.11r, test whether fast-transition context can be confused or replayed to steer association.
4. For mesh, verify whether a forged neighbor relationship or link metric degrades path selection.
5. For MLO, exercise link addition/removal churn and observe whether the client recovers or strands traffic.

## Technique: implementation-level crash and leak validation

**When to use:** Only with a concrete bug hypothesis (specific malformed frame, specific firmware version). Without a hypothesis this becomes blind fuzzing and is out of scope.

Preconditions: confirmed vulnerable version/build; a capture/reboot oracle (watchdog log, syslog, or uptime check); the ability to restore the device.

Actions:

1. Record the exact firmware/AP model and the vendor advisory, if any, that defines the flaw.
2. Craft the minimal malformed frame that triggers the documented parser path.
3. Send it once, then confirm the device's status (alive, reset, wedged) before repeating.
4. If a leak or repeated-crash hypothesis exists, measure memory across repeated sends to distinguish leak from one-shot crash.
5. Restore the device and confirm healthy operation; document the reboot as an availability impact with a precise trigger.

## Verification and reporting checklist

1. Frame emitted vs. client disconnected: both observed separately, with capture evidence.
2. PMF posture confirmed from the actual negotiation, not from the SSID or cipher label.
3. Bounded parameters recorded for every run (count, rate, duration, target scope).
4. Baseline and post-test client metrics captured (association latency, throughput, DHCP, recovery time).
5. Collateral impact on neighboring APs and tenants checked.
6. Recovery verified and device state restored.
7. Each finding states the exhausted resource (airtime, table slots, CPU, state machine, memory) — a DoS result without a named exhausted resource is not actionable for the client's remediation.
8. Findings separated by layer: RF/discovery/auth/management/key-state/medium-access/implementation, so PMF remediations are not credited with covering gaps they do not close.
