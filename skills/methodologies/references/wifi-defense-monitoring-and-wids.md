# Wi-Fi Defense, Monitoring and WIDS — Field Playbook

## Monitoring Scope

**When to use:** Before deploying any radio sensor; to define what the sensor and the control plane must jointly answer.

The monitoring chain must answer, per connection: which AP advertised the network, which security suite it offered, which client selected it, whether authentication succeeded, which role/VLAN was assigned, and what traffic followed. These answers separate a neighbor AP from an Evil Twin, a mistyped password from password spraying, and a normal roam from a deauthentication attack.

Split the visibility responsibility:

| Layer | Observes | Cannot observe |
|---|---|---|
| Monitor-mode sensor | Beacons, probes, auth/assoc, RSN/PMF, EAPOL, roam frames, channel, RSSI, timing | Actual association success, assigned role, forwarding path |
| AP / controller | Real association, negotiated cipher, auth method, PMF policy, radio that served the client | Rogue AP on a channel no managed client reports |
| RADIUS / AAA | Enterprise auth mapped to account or certificate | RF layer |
| NAC | Role assignment | RF layer |
| DHCP, switches, DNS, firewall, EDR | Address, forwarding path, post-connection activity | Off-air events |

**Critical limitation:** most 802.11 source addresses are spoofable. The `wlan.sa` in a frame is a claimed address, not proof of physical origin. No detection may rest on MAC alone.

**Correlation keys:** synchronized timestamps, BSSID, station identity, sensor/AP location, authentication session ID, assigned role. An RF alert becomes actionable when bound to a client decision or traffic impact.

## Architecture Controls

**When to use:** Baseline review of the network; fixes that must exist before sensor gaps can be tolerated.

1. Maintain an authoritative inventory of AP, controller and sensor radios: BSSID, SSID, band, channel, AKM, certificate, physical location.
2. Segment employee, guest, IoT, building-control and infrastructure management with routed policy — not SSID naming.
3. Apply equivalent IPv4/IPv6, wired/wireless and inter-BSSID policy.
4. Keep controller/AP management, RADIUS and key-holder traffic on protected control networks.
5. Plan sensor coverage for 2.4, 5 and 6 GHz, including mesh backhaul and Wi-Fi 7 affiliated (MLO) links.
6. Define update/replacement SLAs for APs and embedded clients with unsupported radio firmware.

## Building the Baseline

**When to use:** Before enabling any rogue-BSSID or capability-change detection. Do not skip — learning "everything currently visible" as trusted enrolls an existing rogue.

1. Seed expected state from controller and deployment records.
2. Validate that state over the air against the inventory.
3. For every authorized BSSID, record:
   - SSID byte sequence and visibility
   - Channel, width, band, transmit location, rough signal envelope
   - RSN AKM/cipher suite, PMF capability, transition elements
   - Vendor and capability information elements
   - Enterprise auth-server certificate chain and EAP methods
   - Neighbor/roaming relationships, mobility domains, MLD links
   - Normal rates of association failure, deauthentication, channel utilization
4. Store the baseline as machine-readable expected-state (nzyme network definitions, Kismet `apspoof` entries) so alerts have meaning.

## Detection Rules

**When to use:** When writing or tuning alert logic. Every rule must compare against the authoritative baseline or correlate with infrastructure state.

| Signal | Condition | Correlate with |
|---|---|---|
| Rogue/evil twin | Authorized SSID from unknown BSSID, unexpected location, vendor fingerprint, or weaker security mode | Switch MAC move, DHCP lease |
| Capability drift | Authorized BSSID changes channel or advertised capabilities unexpectedly | Controller config change ticket |
| Auth downgrade | New/changed Enterprise server certificate or EAP method | PKI issuance, RADIUS config |
| Transition abuse | WPA3/OWE client selects a WPA2/open transition path | Client-side saved profile |
| Deauth flood | Burst of deauthentication/disassociation frames | Client reconnect success/failure |
| SAE/EAP flood | Repeated SAE Commit or EAP failure attempts | RADIUS Access-Reject rate |
| RF flood | Beacon/probe flood, malformed IEs, impossible channel combinations | Sensor channel-utilization baseline |
| Impossible mobility | One identity/MAC at impossible locations or moving rapidly across BSSIDs | Switch port, RADIUS session |
| Port stealing | Wired switch MAC move correlated with wireless association | AirSnitch-style port-stealing pattern |
| Broadcast abuse | Broadcast/multicast Wi-Fi frames carrying unicast IP destinations | Client isolation config |
| Unauthorized AP | Unexpected setup APs, Wi-Fi Direct groups, persistent vendor-pattern IoT SSIDs | NAC/DHCP record |

## Kismet

**When to use:** Single-site passive RF monitoring with alerting; need spoofing/flood/protocol-anomaly signatures out of the box.

**Preconditions:** monitor-capable adapter in monitor mode; for a fixed site, assign radios to the channels used by protected APs (one hopping radio cannot observe every channel continuously). Keep the sensor passive — do not enable active components on it.

1. Start passive discovery and logging:

```bash
sudo kismet -c wlan0mon
```

2. Configure authoritative SSID/BSSID pairs and normal deauth volume in `kismet_site.conf`. `apspoof`, `ADVCRYPTCHANGE`, `CRYPTODROP` and `DEAUTHFLOOD` become useful only against this baseline. Verify exact syntax against the installed version's alert configuration reference.

```bash
apspoof=corp:ssid="Corp-WiFi",validmacs="00:11:22:33:44:55,00:11:22:33:44:66"
```

3. Use the web UI/API to validate datasource channel coverage.
4. Export KismetDB and PCAP evidence for the case.
5. Query alerts by first-seen time to find the earliest event:

```bash
sqlite3 capture.kismet 'SELECT datetime(ts_sec,"unixepoch"), header, devmac FROM alerts ORDER BY ts_sec, ts_usec LIMIT 20;'
```

6. Open the corresponding PCAP and check whether the alleged transmitter address was spoofed before attributing.

## nzyme

**When to use:** Multi-sensor deployments; rogue-BSSID and capability-change alerting with structured fingerprints.

**Preconditions:** a nzyme-node with its database; a nzyme-tap registered in the web UI; the tap's generated leader secret plus Wi-Fi interface/channel config written to `/etc/nzyme/nzyme-tap.conf`; monitor-capable adapter; follow the install guide for your distribution.

1. Install node and tap per the guide matching your OS.
2. Enable and start the already-configured radio tap:

```bash
sudo systemctl enable --now nzyme-tap
```

3. Confirm the tap is connected and receiving frames:

```bash
sudo systemctl status nzyme-tap
```

4. Define monitored networks and expected fingerprints (expected BSSID, channel, fingerprint, security suite) before evaluating alerts.
5. Investigate a suspected rogue:
   - Open **Alerts**, sort/page by **First Seen**, open the earliest relevant **Details** entry.
   - Record advertised SSID, observed BSSID, channel, security suite, first/last timestamps.
   - Compare against the authorized AP inventory and neighboring sensor observations.
6. Attribute cautiously: an unexpected BSSID or channel identifies a **candidate transmitter**, not its operator.
7. Group alerts by BSSID and time — unexpected-BSSID, channel and crypto alerts frequently describe one transmitter. Do not count them as separate attackers.
8. Never read **Last Seen** of an old alert as the start of the activity.

## Wireshark / tshark

**When to use:** Analyst verification of the raw frames behind any alert. It is a decoder, not an alerting WIDS.

**Preconditions:** monitor-mode interface configured with radiotap metadata; capture the specific channel in question.

1. Record raw 802.11 frames:

```bash
sudo tshark -i wlan0mon -a duration:300 -w wifi-alert.pcapng
```

2. Extract deauthentication/disassociation frames with reason codes:

```bash
tshark -r wifi-alert.pcapng -Y 'wlan.fc.type_subtype == 0x0c || wlan.fc.type_subtype == 0x0a' -T fields -e frame.time_epoch -e wlan.sa -e wlan.da -e wlan.fixed.reason_code
```

3. Compare beacons and probe responses advertising the protected SSID:

```bash
tshark -r wifi-alert.pcapng -Y 'wlan.ssid == "Corp-WiFi" && (wlan.fc.type_subtype == 0x08 || wlan.fc.type_subtype == 0x05)' -T fields -e frame.time_epoch -e wlan.bssid -e wlan_radio.channel -e wlan.ssid
```

4. Attribution rules for this step:
   - A deauth source MAC alone does not identify the physical sender.
   - Compare sequence numbers, timing, channel, and observations from a second sensor.
   - Compare the suspicious beacon/probe response's SSID, BSSID, RSN capabilities and signal level against the real AP.

## Wazuh

**When to use:** Correlating sensor alerts with controller, hostapd, RADIUS, DHCP and switch events.

**Preconditions:** Wazuh manager/agent deployed; log or API ingestion path configured for each data source.

1. Ingest Kismet and nzyme alerts alongside controller, hostapd, RADIUS, DHCP and switch events through their supported outputs.
2. Author correlation rules, e.g. rogue-BSSID alert followed by a client association; burst of EAP failures following a beacon change.
3. Route by severity and assign triage ownership.
4. Limit: Wazuh does not decode raw 802.11 management frames itself — it consumes sensor output.

## Suricata

**When to use:** Post-RF impact analysis on the decrypted wired side.

**Preconditions:** SPAN/mirrored port on the wired uplink after the AP, or another vantage point seeing decrypted client IP traffic.

1. Deploy Suricata on the mirrored uplink.
2. Write rules for DNS, HTTP and lateral-movement patterns associated with the wireless incident.
3. Limit: a wired feed cannot reveal whether a beacon was forged, nor detect an off-channel evil twin.

## Controller and Wired Telemetry

**When to use:** Building the correlation set that turns an RF alert into an impact statement.

Collect and align on synchronized timestamps:

- AP association/roaming events and PMF status
- RADIUS Access-Request / Accept / Reject and certificate events
- DHCP lease tables, IP/MAC/role mappings, switch-port movements
- DNS, proxy, VPN logs and endpoint EDR network-change events
- PKI certificate issuance/rotation, MDM profile changes

Vendor WIDS/WIPS may enforce containment; switches, RADIUS, DHCP/DNS, NAC and PKI explain what happened after RF discovery.

## Active Containment

**When to use:** Only after a transmitter is positively attributed and policy plus local law permit over-the-air action.

**Preconditions:** verified attribution (not MAC-only), explicit written policy, legal authority in jurisdiction.

**Preferred order — control-plane and physical first:**

1. Locate the transmitter physically.
2. Disable the connected switch port.
3. Revoke authorization (NAC / certificate / credential).
4. Physically remove an internal rogue AP.
5. Over-the-air deauthentication of a suspected rogue — last resort.

**Why:** deauthentication can disrupt neighboring networks, hit the wrong device, and be illegal. Spoofed deauth frames can be used by an attacker to attack legitimate clients.

## Incident Response Workflow

**When to use:** From first alert to post-containment remediation. Preserve evidence before containment — containment changes RF and controller state.

1. Preserve controller, RADIUS, sensor and wired logs with synchronized time.
2. Verify the alert from a second observation point; compare raw frame capabilities.
3. Classify the device: rogue, misconfigured, neighboring, hotspot, or authorized infrastructure drift.
4. Identify associated clients; determine whether credentials, certificates or traffic may have been exposed.
5. Contain via the safest control-plane or physical path (see Active Containment).
6. Rotate affected credentials/keys, revoke certificates, remove unsafe saved profiles where indicated.
7. Patch the policy gap and replay the detection in a lab.

## Validation Cadence

**When to use:** After firmware, client OS, MDM or policy updates; treat detections as regression cases, not one-time acceptance results.

1. Continuously monitor inventory drift and certificate changes.
2. Reassess after controller/AP firmware, authentication, MDM or major client-OS updates.
3. Exercise rogue AP, certificate-rejection, PMF, client isolation and 6 GHz/MLO visibility in acceptance tests.
4. Retain representative PCAPs and alert test cases so sensor upgrades can be regression-tested.
5. Re-run representative attacks after upgrades and environmental changes.

## Assessment Checklist

- [ ] Sensor coverage for every channel, width and 2.4/5/6 GHz area, including time synchronization and visibility of wired/controller events.
- [ ] Approved baseline built: SSID/BSSID, security/PMF, channel, AP model, neighbor, mesh, roaming relationships.
- [ ] Bounded detections implemented: rogue/evil-twin AP, security downgrade, deauthentication, association/SAE/EAP floods, WPS abuse.
- [ ] Alerts validated for: MAC moves, duplicate identities, client-isolation bypass, group frames carrying unicast IP, unauthorized management access.
- [ ] WIDS confirmed to correlate radio events with RADIUS, DHCP, switch, firewall and endpoint identity — not spoofable MACs alone.
- [ ] Measured: detection latency, false-positive rate, packet/evidence retention, clock accuracy, analyst access to raw captures.
- [ ] Alert routing, triage ownership, escalation and incident workflow identify affected user/device/network role.
- [ ] Active-containment legality and safeguards reviewed.
- [ ] Free/open-source options (Kismet, nzyme, Wazuh, Suricata) included where they meet coverage and operational needs.
- [ ] Representative attacks re-run after upgrades and environmental changes.
