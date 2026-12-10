# Network Privacy & Anonymous Connectivity — Field Playbook

## Observer Model Selection

**When to use:** Choosing any egress path for an engagement.

1. Decide which observer must be unable to learn: **source**, **destination**, **content**, **timing**.
2. Map the chosen path to the observer table below and record residual risk before traffic flows.

| Path | Local net / ISP | Intermediary | Destination | Limitation | Speed |
|---|---|---|---|---|---|
| Direct HTTPS | src+dst metadata, timing | Hosting/CDN | src IP, app data | No src-IP privacy | Fastest |
| Commercial VPN | VPN endpoint only | VPN sees src+dst | VPN egress IP | Single correlation point | Fast |
| Self-hosted VPN/VPS | VPS endpoint | Host/account/payment logs | VPS egress IP | Attributable to account/host | Fast |
| Tor Browser | Tor/bridge endpoint, timing | Relays see partial path | Tor exit, browser data | Correlation, account risk | Slow |
| Tails/Whonix | Tor path, stronger routing | Relays see partial path | Tor exit, app data | Ops mistakes, hardware | Slow |
| Guest Wi-Fi + HTTPS | Venue sees device/timing/dsts | Venue ISP metadata | Guest public IP | Physical/captive-portal | Fast/var |
| Cellular hotspot | Carrier sees sub/device/loc | VPN/Tor if used | Carrier/VPN/Tor IP | Subscription + location | Fast/var |
| Mixnet | Mixnet use, timing | Multiple mix nodes | Gateway/egress | Immature, slow | Slowest |

**When to use:** Deciding whether an encrypted overlay suffices.
1. Do not treat an encrypted overlay as anonymity: userspace peer-to-peer overlays such as Yggdrasil expose peer IPs to each other.
2. Classify SOCKS/userland forwarding as tunneling only, never as a source-anonymity layer.

## VPN Provider Evaluation

**When to use:** Selecting a commercial or org VPN before installing a client.

1. **Ownership/jurisdiction** — legal entity, parent, operating countries, subcontractors, applicable legal process.
2. **Data collected** — enumerate separately: account/billing, source IP, connection timestamps, bandwidth, crash telemetry, DNS queries, destination logs. "No browsing logs" ≠ "no data".
3. **Retention** — exact durations; whether backups, fraud systems, and processors share the schedule.
4. **Evidence** — public audits (scope, date, findings, remediation); open/reproducible clients; transparency reports; documented incidents.
5. **Protocol/client** — maintained WireGuard/OpenVPN/other reviewed protocol, auto-updates, DNS+IPv6 handling, kill switch, per-platform leak tests.
6. **Business model** — how free/subsidized service is funded; app-store presence is not evidence of trustworthiness.
7. **Payment** — alternative payment reduces billing disclosure only; source IP is still seen at every hop.

## VPN Client Configuration

**When to use:** Preparing the engagement endpoint.

1. Install the signed client from the provider/org's official source.
2. Select **full tunnel** unless a documented route must bypass it; split tunneling creates correlation and leak paths.
3. Enable fail-closed / always-on behavior; block traffic during reconnect.
4. Send DNS through the tunnel; test IPv4 and IPv6 separately. Disable a protocol only if it cannot be safely tunneled and the functional loss is accepted.
5. Test sleep/wake, network switch, captive-portal login, tunnel crash, hotspot tethering (some platforms bypass a phone's VPN for tethered clients).
6. Validate against an org-controlled endpoint recording IPv4, IPv6, resolver, and timing. Never expose a live engagement to third-party leak-test sites.
7. Re-test after any client, OS, network, or policy change.

## Routing-Bypass Verification (Owned Lab)

**When to use:** Validating that a VPN cannot be silently circumvented by route injection. Requires an owned AP, owned DHCP server, owned VPN endpoint, owned destination, and the exact client/OS/version under test.

**Preconditions:** TunnelCrack-style routing exceptions and TunnelVision DHCP option 121 affect pre-encryption routing; they are client/routing failures, not breaks in WireGuard/OpenVPN/IPsec/TLS. HTTPS payloads stay end-to-end encrypted, but a local observer recovers destination/timing metadata and cleartext protocol data. A kill switch triggered only on tunnel disconnect may not fire; a single public IP-leak check misses selective bypass. A packet filter that permits only DHCP + authenticated VPN transport on the physical interface converts this to fail-closed, but targeted route injection can still create a selective-denial side channel. For high-consequence Linux workloads, prefer a route-enforced network namespace where the application namespace has no physical interface and no clear-network default route.

1. Connect the VPN; record the VPN-server address; save all IPv4/IPv6 routes and policy-routing rules.
   - Windows: `route print`
   - macOS: `netstat -rn`
   - Linux: commands below.
2. Query the selected route for several owned destination IPs; next hop/interface must be the tunnel except the documented VPN transport endpoint.
3. **LocalNet case** — assign the client a lab-only documentation subnet (e.g. `203.0.113.0/24`) and place the owned test destination inside it; confirm enabling LAN access does not let Internet-class destinations bypass the tunnel.
4. **ServerIP case** — before VPN connection, have controlled DNS resolve the owned VPN hostname to the owned test destination while the lab gateway forwards VPN transport to the real owned endpoint; the client must not exempt unrelated traffic to the spoofed address.
5. **TunnelVision case** — on the controlled DHCP network, renew the lease and install an option 121 route only for an owned test destination; pass = traffic still tunneled or blocked, never emitted as destination traffic on the physical interface.
6. Repeat with "local network access" enabled and disabled, after reconnect, sleep/wake, network switch, and VPN-process crash. Test IPv4, IPv6, DNS independently.
7. Capture on the endpoint **and** the test server; an egress-IP website alone does not prove all destinations follow the tunnel.
8. Inspect the physical-interface capture: it should contain DHCP plus encrypted packets to the VPN server, and no packets addressed to the owned test destination. Confirm a rejected bypass cannot silently fall back after user prompts or connectivity repair.

```
# Run route monitoring and capture in separate terminals.
TEST_IP=203.0.113.10 # replace with the owned test endpoint
ip -4 route show table all
ip -6 route show table all
ip route get "$TEST_IP"
ip monitor route
sudo tcpdump -ni any "host $TEST_IP"
```

## Tor Browser Workflow

**When to use:** When destination must not learn the source IP and web unlinkability is required. Tor is built for low-latency TCP, so it is slower and cannot resist an adversary able to correlate both ends.

1. Download only from the Tor Project or an official mirror; verify signature when possible.
2. Use Tor Browser itself, never a normal browser pointed at a Tor SOCKS port (leaks DNS/WebRTC and identifying state).
3. Keep default window size, fonts, extensions, and privacy settings; add-ons increase uniqueness.
4. Use Safer or Safest security level when extra breakage is acceptable.
5. Use a bridge when direct Tor is blocked or relay IPs would create unacceptable local visibility; bridges reduce recognition, they do not defeat traffic analysis.
6. Do not log into identifying accounts, submit identifying data, or open downloaded active documents in an external networked application.
7. Use a separate session/context per identity. "New circuit" ≠ erased identity — use New Identity or restart the isolated environment.
8. Prefer authenticated HTTPS or an authenticated onion service; a Tor exit can read unencrypted HTTP.

### Tor plus VPN

**When to use:** Only with an advanced, explicit threat model; combination is not automatically safer.

| Order | Effect |
|---|---|
| VPN → Tor | ISP sees VPN, not Tor relays; VPN still sees source |
| Tor → VPN | VPN sees stable post-Tor activity; anonymity set may shrink |
| Misconfigured | Leak paths; abort and re-verify |

## Public and Guest Wi-Fi

**When to use:** Working from a venue-provided network. Passive neighbors generally cannot read well-encrypted content, but the venue can log association times, device identifiers, captive-portal data, destinations, DHCP details; cameras, purchases, transport, and physical observation can identify the user. A fake similarly-named hotspot can capture portal credentials.

1. Use only a network offered for guests or one where the owner granted explicit permission; ask staff for the exact SSID and portal procedure.
2. Update endpoint and travel router before arrival; disable file/printer sharing, inbound discovery, auto-join, remembered-network probing.
3. Enable OS private/randomized Wi-Fi address (Apple rotating on open/weak networks; Android randomization commonly persistent per SSID). Reduces one local identifier only.
4. Prefer an org-controlled travel router or low-trust bridge device between the privileged workstation and the guest network; this centralizes firewall/VPN policy but does not hide the router from the venue.
5. Complete the captive portal only through the designated low-trust device/browser; never enter personal or reused credentials; close the portal browser once connected.
6. Start full-tunnel VPN or Tor before sensitive activity and confirm fail-closed behavior.
7. Forget the network after use; review portal account and data-retention policy.

> Cracking a neighbor's Wi-Fi, bypassing a portal, using leaked guest credentials, cloning another guest's access, or hiding a device in a café is unauthorized. Safe equivalents: a lawful guest network, a client-approved site, or a documented drop node placed and recovered with the property owner's written consent.

## Travel Router

**When to use:** Isolating a privileged workstation from hostile local broadcasts. A travel router is not anonymous: the upstream sees its radio identity and timing, and its VPN provider sees the tunnel source.

1. Use supported OpenWrt/vendor firmware; remove unused services.
2. Administer over Ethernet or a dedicated management SSID with a unique password.
3. Disable WAN-side administration, UPnP, WPS, file sharing, unsolicited inbound traffic.
4. Use randomized/private WAN MAC only where supported and permitted.
5. Enforce VPN policy on the router, including DNS and IPv6; block egress when the tunnel fails.
6. Do not assume a phone hotspot tunnels tethered devices through the phone's VPN; test it.

## Cellular, SIM, and eSIM

**When to use:** Mobile fallback where subscriber identifiers are acceptable. Operators hold subscriber/device identifiers and attachment-derived location; an eSIM is a mobile subscription. Prepaid does not reliably mean unregistered — rules vary by country and change.

1. Use a separate, supported device to reduce personal-data exposure; this does not create a fictional subscriber.
2. Do not carry the separate device continuously next to a personal phone if co-location is in the threat model.
3. Disable unused cellular, Wi-Fi, Bluetooth, and location access; powering off the radio is a stronger boundary than a UI toggle.
4. Put sensitive traffic inside the approved VPN/Tor path, accepting that the carrier still knows subscription/device location and the tunnel endpoint.
5. Verify current registration and retention rules with the national regulator or local counsel; do not rely on "anonymous SIM country" lists.

## DNS and TLS Metadata Hardening

**When to use:** Reducing local observer visibility of DNS and the inner SNI.

- DoH/DoT/DoQ encrypt DNS client→resolver; the resolver still sees queries and transport identifiers. Moves trust, provides no anonymity.
- ODoH adds a proxy so the resolver need not learn the client IP (assuming proxy and target do not collude); traffic analysis is explicitly out of scope.
- ECH protects the inner server name when client, DNS, and server support it; destination IP, timing, volume, and the endpoint remain visible.
- With a correctly configured VPN/Tor environment, DNS must follow that environment's route; adding a separate resolver creates a new observer or fingerprint.

### Verification Workflow

1. Decide which layer owns DNS (VPN/Tor environment, OS, or application); configure in one intended layer instead of stacking resolvers.
2. Pick a resolver from its published privacy/retention policy; enable strict encrypted mode where supported — opportunistic fallback silently returns to plaintext.
3. Query a unique subdomain under an authoritative test zone you control; confirm the authoritative log sees the intended recursive resolver.
4. With authorization, capture only the test device's traffic; confirm the access network cannot read plaintext DNS while recognizing it still sees the encrypted resolver/tunnel endpoint.
5. Test a blocked/unreachable encrypted resolver; pass = the chosen fail-closed or documented fallback, not an accidental clear query.
6. For ECH, use a controlled ECH-enabled host and inspect client/server diagnostics to confirm the inner ClientHello was accepted; offering an HTTPS record does not prove ECH succeeded.
7. Repeat after network changes, captive portals, browser updates, VPN reconnects; record which component owns DNS/ECH.

## Mixnets

**When to use:** Experiment only. Mixnets (Nym, Katzenpost) pad to fixed-size packets, add delay, reordering, and cover traffic to resist timing correlation, at high latency/bandwidth cost with limited independent deployment-scale evidence.

1. Identify a maintained client and the exact supported application; do not force arbitrary browser/system traffic through an undocumented proxy.
2. Read the current threat model for entry, mix nodes, gateway, destination, and collusion assumptions.
3. Install from the official signed source in a separate test compartment; use only a benign owned endpoint.
4. Measure delivery latency, message-size limits, reliability, retransmission, and behavior when the gateway is unavailable.
5. Inspect local traffic and the owned endpoint to confirm the intended path and source; check whether replies use the same privacy design.
6. Test shutdown/failure: the application must not silently fall back to direct Internet access.
7. Do not disable cover traffic, reduce delays, or choose unusual fixed routes for speed — this invalidates the stated anonymity model.
8. Keep it experimental until deployment, independent analysis, and operational reliability match the consequence level.

## Network Preflight Gate

**When to use:** Immediately before any sensitive operation.

1. Authorization covers the access network, target, dates, and source infrastructure.
2. Endpoint carries no unrelated identities and no active sync sessions.
3. IPv4, IPv6, DNS, and reconnect behavior match the plan.
4. Controlled DHCP/local-subnet route injection cannot move test traffic onto the physical interface.
5. Destination sees only the expected egress.
6. Captive portal and hotspot behavior tested without sensitive traffic.
7. Local sharing/discovery and automatic network joining disabled.
8. Observer table and residual traffic-correlation risk explicitly accepted.
9. Provider policy, retention, and emergency contact current.
