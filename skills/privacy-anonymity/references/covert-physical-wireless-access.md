# Covert Physical and Wireless Access — Field Playbook

Operational guidance for authorized red-team operators and the defenders validating their own estate. Every technique requires written scope, named ownership for test subscriptions/devices, and a documented retrieval/kill plan before the first radio emission or package delivery.

Note on attribution: changing the network path changes apparent origin, not evidence. Every technique below still leaves physical, RF, carrier, or provider records; it only redistributes them.

## Technique matrix

| Technique | Apparent origin | Necessary condition | High-value evidence |
|---|---|---|---|
| Nearby wireless pivot | business/home adjacent to target | compromised dual-homed host + target Wi-Fi access | neighbor-host endpoint logs, RF association, target RADIUS/DHCP |
| Public/guest network | venue NAT or tunnel exit | lawful access or authorized portal bypass | captive portal, DHCP, AP association, CCTV, payment/location records |
| Covert drop device | target-local wired/Wi-Fi/cellular address | physical placement or delivery | switchport/USB, RF, inventory, power, outbound tunnel telemetry |
| Cellular router/eSIM | carrier NAT or dedicated APN | modem/SIM/subscription | IMEI/IMSI/eSIM, cell sector, carrier account, traffic timing |
| Satellite-link abuse | subscriber address in beam footprint | protocol/service-specific weakness | RF location, uplink flow, impossible RTT/routing, provider records |

## Nearest-neighbor Wi-Fi pivot

**When to use:** Target's Internet-facing service enforces MFA, but the enterprise WLAN accepts a reusable credential that MFA would otherwise gate. A compromised system physically adjacent to the target can supply the radio leg.

**Preconditions**
- A nearby system is remotely controllable and has a compatible radio, or reach to a second nearby pivot.
- The target SSID is receivable from that system.
- WLAN admission accepts a reusable password, certificate, or device state.
- Two simultaneous paths: one back to the operator, one into the target WLAN.
- Owner-approved: neighbor-host compromise and target credential use are separate authorizations.

**Actions**
1. Confirm scope covers the neighbor organization and the target WLAN. Record both, separately, in the engagement plan.
2. Enumerate the pivot host's radios and current wireless profiles.
3. Install a target WLAN profile on the pivot host only from an approved credential source.
4. Associate, verify the interface and route table, and confirm the target-side session.
5. Compare route tables before/after association so a new default route does not sever the control path.
6. Run post-association checks: target-side session, DHCP lease, RADIUS identity, and whether a managed-device certificate/posture check was satisfied.
7. Log and preserve: neighbor-host endpoint artifacts (new WLAN profiles, interface changes, scans, tunneling, remote-control tooling) plus target RADIUS/DHCP.

**Topology to reproduce in an owned two-organization lab**

```
remote operator
|
compromised organization C
|
compromised organization B -- Wi-Fi radio --> target organization A
|
internal service
```

**Detection signals**
- Target sees a new station MAC plus a legitimate username, but no managed-device certificate, no posture record, no historical device binding, no expected building entry.
- Account associates for the first time, from an unusual AP edge, without a managed certificate, or while the same identity is active elsewhere.
- Neighbor endpoint logs show wireless scans, new profiles, interface changes, forwarding/NAT, tunnels, remote-control activity.

**Controls**
- Certificate-backed EAP-TLS plus managed-device posture for enterprise Wi-Fi; a password that failed MFA on the Internet must not succeed merely because it arrived over radio.
- Correlate RADIUS authentication with MDM/NAC identity, historical station/device binding, AP location, physical-access events, concurrent sessions.
- Monitor bridging-capable endpoints (Windows, Linux, network appliances): unexpected WLAN profiles, forwarding/NAT config, virtual adapters, persistent tunnels.
- Treat AP placement and power planning as signal-containment supporting controls, not authentication.
- Coordinate IR with neighboring tenants; the final radio source is often a victim.

## Validate a Windows dual-homed pivot path

**When to use:** Any Windows pivot with two or more network paths, to avoid silently breaking the operator's own control path.

**Preconditions:** Approved profile already installed on the endpoint; known-good controller channel (IP, not just an SSID).

**Actions**
1. Inventory adapters, IP configuration, and routing.
2. Read WLAN interface state and scan results.
3. List installed profiles; verify the intended profile exists.
4. Associate using the profile name (not a raw SSID/password pair).
5. Re-read connection profile, adapter state, and routes.
6. Diff the route table against the pre-association snapshot; a new default route is a finding, not a success.

```powershell
Get-NetAdapter -Physical | Sort-Object Status -Descending
Get-NetIPConfiguration
Get-NetRoute -AddressFamily IPv4 | Sort-Object InterfaceIndex,RouteMetric

netsh wlan show interfaces
netsh wlan show networks mode=bssid
netsh wlan show profiles

# Connect only with an approved profile already installed on the endpoint.
netsh wlan connect name=" " interface="Wi-Fi"
Get-NetConnectionProfile
```

`netsh wlan connect name="..."` selects an installed profile; it does not take an arbitrary SSID and password.

## EAP-TLS user-credential provisioning (WlanSetProfileEapXmlUserData)

**When to use:** Assessment of a supplicant that provisions 802.1X user credentials on an existing EAP profile, where profile state — not association logic — is the variable under test.

**Preconditions**
- Target already has a configured 802.1X profile (server trust, CA, and EAP method defined).
- EAP user-data XML file exists on disk and matches the profile's method (EAP-TLS uses certificate/user data as the provider dictates).
- Development privileges on the host; the API needs the WLAN service handle.

**Actions**
1. Open a client WLAN handle (`WlanOpenHandle` with the negotiated version).
2. Enumerate wireless interfaces (`WlanEnumInterfaces`) and take the first wireless interface index.
3. Read the EAP XML payload from disk.
4. Call `WlanSetProfileEapXmlUserData` with the profile name, interface index, and the XML buffer.
5. Read the resulting profile (`WlanGetProfile` / EAP user data) to confirm what was written.
6. Treat the written profile as evidence in the client/supplicant assessment — the API provisions credentials, it does not connect.

**Distinction to keep in the report:** profile provisioning versus a full connector. The API sets EAP user data on an existing 802.1X profile; it does not perform discovery or association. No `WlanConnect` is implied.

## Public venues and third-party Wi-Fi

**When to use:** Engagement terms permit use of a venue network as the egress path for a test action, and the operator needs to reproduce how a target perceives the source address.

**Preconditions**
- Venue terms of use and the engagement letter both permit it; portal bypass, credential theft, and targeting other guests are out of scope.
- Test device, MAC handling policy, and tunnel provider chosen in advance.

**Actions**
1. Record the venue, time window, and device identifier for the timeline.
2. Capture the egress address the target sees from the venue NAT.
3. Capture venue-side artifacts for correlation: AP association, DHCP lease, captive-portal account, portal validation channel (SMS/email), and any flow logs the venue retains.
4. Repeat from a randomized-MAC session, then from a tunnel, and compare which handles change and which persist.
5. Keep the venue's own knowledge of device presence in the assessment — the tunnel moves the destination from venue logs to VPN logs; it does not erase venue-side records.

**Signals that still cross layers:** arrival time, repeated venue pattern, radio fingerprints, portal behavior, traffic timing, camera footage, tunnel provider records.

**Defensive controls:** client isolation, lateral-traffic blocking, WPA2/3-Enterprise or per-device keys, proportionate DHCP/RADIUS/security log retention, hardened captive portal, published abuse process.

## Covert drop device and warshipping

**When to use:** Engagement scope permits physical placement inside the target perimeter, and the goal is a foothold, in-band wireless measurement, impersonation of an approved peripheral, or a traffic relay.

**Preconditions**
- Written authorization for physical placement, delivery, and use of the carrier (postal/courier).
- Inventory label, scope tag, encryption key custody, remote kill path, and a retrieval deadline agreed before placement.
- Loss of the device must not expose reusable credentials — use scoped, revocable test credentials only.

**Actions**
1. Select form factor: single-board computer, modified charger, USB peripheral, network appliance, or battery-powered modem.
2. Establish the outbound-only rendezvous channel; the device initiates, never listens for inbound control.
3. Place by delivery or physical insertion, per authorization.
4. Register the device in the engagement inventory with label, serial, IMEI/ICCID/MAC, and controller handle.
5. Instrument telemetry: switchport negotiation, DHCP fingerprint, MAC OUI/randomization behavior, USB descriptors, power draw, RF emissions, recurring rendezvous connections.
6. Exercise the remote kill and retrieval paths before relying on either.

**Artifacts the placement creates:** serial numbers, packaging, fingerprints, camera capture, access logs, power draw, USB descriptors, switchport negotiation, DHCP fingerprints, MAC behavior, RF emissions, recurring rendezvous connections.

**Defensive controls**
- Receiving-room and asset-inventory procedures; inspect unexpected electronics and packages addressed to nonexistent staff.
- 802.1X/NAC on wired and wireless, unused ports disabled, unknown devices in a restricted remediation VLAN.
- Alert on new DHCP fingerprints, locally administered MACs that persist, new USB network/HID devices, unauthorized Wi-Fi Direct/Bluetooth, long-lived outbound tunnels.
- Baseline switchport, PoE, DNS, and TLS behavior. A tiny host with no inventory record making periodic encrypted connections is higher-signal than an OUI match alone.

## Cellular and eSIM backhaul

**When to use:** The target's Internet gateway is unavailable, filtered, or monitored, and a drop must stay reachable behind carrier NAT.

**Preconditions**
- Organization-owned subscription, modem, and account.
- Carrier/provider terms permit the traffic; a prepaid label or cryptocurrency purchase does not erase tower, device, or retail records.
- Identifier register: IMEI, IMSI/ICCID, eSIM EID, subscription ID, controller handle.

**Actions**
1. Provision the SIM/eSIM and modem under organizational ownership.
2. Record IMEI, IMSI, eSIM EID, subscriber address/port assignment, and cell/sector IDs with the controller.
3. Configure outbound-only rendezvous; confirm reachability behind carrier NAT.
4. Inventory the modem's local behavior (USB/PCI presence, Ethernet/Wi-Fi mode, DHCP behavior) — a cellular-control drop is still visible on its local interface.
5. Compare enterprise telemetry against expectations: wireless/RF surveys, endpoint USB/PCI inventory, MDM restrictions, rogue-SSID monitoring, physical inspection.

**Carrier-side evidence that survives:** SIM/eSIM identity, IMSI, IMEI, assigned addresses/ports, cell and sector timing, account/payment records, roaming records.

## MAC randomization and device fingerprinting

**When to use:** Assessing whether a randomized MAC reduces trackability of the test device, and whether defenders' allowlists are being misused as authentication.

**Preconditions:** None for the assessment; comparison requires a stable baseline device session.

**Actions**
1. Run the same access sequence twice: once with the factory MAC, once with a locally administered random MAC.
2. Diff the observables below and record which change.
3. Conclude that randomization reduces passive long-term tracking only.

**Observables randomization does not remove**
- Probe and association timing; the set of requested network capabilities.
- 802.11 information elements, supported rates, vendor-specific behavior.
- DHCP options/hostname, IPv6 identifiers, captive-portal/browser fingerprint.
- Authenticated 802.1X identity or certificate.
- Higher-layer account, tunnel, and traffic patterns.
- Physical observation.

**Defender rule:** never use MAC allowlists as authentication; bind radio identity to certificate and device posture, and treat MAC changes as normal unless other context is anomalous.

## Satellite-link hijack assessment

**When to use:** Assessing the assumption that geolocating a C2 IP geolocates its controller — as a detection exercise against your own infrastructure, not as a build path.

**Preconditions:** Legacy one-way satellite Internet downlink with unencrypted broadcast and service-specific protocol behavior; a modern bidirectional encrypted terminal is out of scope.

**Actions**
1. Map the traffic path: request over terrestrial uplink, response over broadcast downlink.
2. Identify how a downlink receiver selects and extracts traffic for a chosen port.
3. Test detection: does the subscriber discard unsolicited packets, and does that create a signature (traffic to an address that never initiated the flow, unusual destination ports, asymmetric routing)?
4. Validate provider telemetry retention: subscriber accounts, flow records, RF location, receiver location.
5. Record impossibilities: RTT values or routing paths that cannot exist for the claimed subscriber.

**Constraints to state in the report:** bandwidth-constrained, protocol- and service-specific, and it does not hide the actor's outbound request path from a sufficiently capable observer.

```
actor uplink request -> C2 server -> Internet -> satellite gateway
satellite broadcast
+--------------+-------------+
|                       |
legitimate subscriber   actor receiver
```

## Physical-to-digital correlation worksheet

**When to use:** Any alert where the apparent source is local, wireless, or physical and attribution is disputed.

**Actions**
1. Normalize clocks across AP, RADIUS, DHCP, DNS, proxy, VPN, EDR, switch, and physical-access systems.
2. Identify the first radio association or link-up, not the first alert.
3. Map the station to certificate, device posture, DHCP fingerprint, and switch/AP location.
4. Look for simultaneous remote-control or tunnel activity on nearby systems.
5. Review deliveries, visitors, inventory exceptions, cameras, and RF findings under applicable policy and law.
6. Preserve the suspected device and volatile network state; do not power-cycle blindly.
7. Determine whether the apparent source is actor-controlled infrastructure or another victim.

**Anti-pattern:** concluding "the source was the building" because an AP log shows a station MAC. Bind MAC to certificate, posture, and location first.

## Authorization and safety checklist

| Item | Before action |
|---|---|
| Neighbor-organization compromise | Separate written authorization covering the neighbor host and its egress |
| Target WLAN credential use | Credential source and permitted WLAN scope documented |
| Venue Wi-Fi | Venue terms permit use; no portal bypass, no guest targeting |
| Physical placement / delivery | Placement, courier, and label approved; kill + retrieval deadline set |
| Cellular subscription | Organization-owned account; carrier terms permit traffic |
| Credentials on device | Scoped and revocable; device loss must not grant access |
| Evidence handling | Retention, chain of custody, and volatile-state capture agreed |
| Satellite / legacy links | Assessment only against owned infrastructure; no third-party broadcast interception |
