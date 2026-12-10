# Anonymous Internet Access — Operational Field Playbook

**Scope.** Access paths for authorized engagements. No path is anonymous end to end: account identity, browser fingerprint, endpoint artifacts, timing, payment, cloud control plane and physical evidence survive every route. Procedures assume systems you own, contract, or are explicitly authorized to test; reproductions use lab infrastructure instead of real victims.

**Universal rules.** (1) Name the observer you remove and the one you create. (2) Reproduce only against owned/lab systems; never compromise real routers, relays, bots or accounts. (3) Fail closed; verify IPv4, IPv6, DNS, app-level bypass and the destination-visible view. (4) One engagement = one identity = one credential set; destroy it at teardown.
## Coverage matrix

| Family | Destination sees | Strongest property | Speed | Deployability |
|---|---|---|---|---|
| Shared NAT/CGNAT | shared public address | subscriber ambiguity | high | deployable |
| VPN / VPS / SOCKS / SSH proxy | relay address | source-address separation | high | deployable |
| Multi-hop, split relay, MASQUE | final proxy | knowledge split | high/mod | trusted relays required |
| Tor, bridge, onion service | exit or onion identity | multi-party path | moderate | deployable |
| I2P, GNUnet, mixnet | overlay peer/gateway | timing resistance | low/var | app-specific |
| OHTTP/ODoH, private relay | gateway/egress | source/request partitioning | high | supported apps only |
| Public Wi-Fi, travel router | venue/tunnel address | access-path change | high | permission required |
| Cellular/eSIM, satellite | carrier address | independent uplink | high/var | carrier observes |
| Remote browser/VDI/jump host | workspace | endpoint/egress split | high | deployable |
| Residential/mobile proxy | consumer address | consumer-network appearance | high | consent critical |
| ORB / compromised relay | victim address | origin concealment | high | lab only |
| CDN fronting | CDN/front address | backend protection | high | owner approval |
| Fast flux / DGA / dead drop | rotating node | infra discovery resistance | variable | lab only |
| On-site drop / nearest neighbor | local address | boundary crossing | high | owned-site lab |
| Store-and-forward / mesh | gateway or receiver | weak timing linkage | low | app-specific |
| IPFS gateway / PIR / fetcher | gateway/app service | query partitioning | variable | bounded app |
| Anycast / QUIC / MPTCP | stable broker | continuity, not anonymity | high | availability only |
| CI/CD runner | hosted runner address | disposable accountable egress | high | owned workflow |
| Non-IP local first hop | org gateway | no Internet stack on sensor | low | approved deploy |
## Path selection procedure

1. State the observer to remove and the data to hide. 2. Pick the least complex family that removes it. 3. Draw source, entry, traversal, exit, DNS, account and payment observers. 4. Use a separate endpoint and application identity. 5. Verify IPv4, IPv6, DNS, app bypass and destination view. 6. Break every hop and confirm failure is closed. 7. Diff logs across every component you control. 8. Record residual timing, provider, endpoint and physical links.
# Access-path families
## Shared NAT and CGNAT
**When to use:** Destination only needs an address shared with many subscribers, and the provider is not the adversary.
1. Confirm the authorized path uses NAT/CGNAT; record public IP and source port at an owned endpoint; keep application identities separate.
2. Treat shared addressing as ambiguity, not privacy control; expect provider NAT-allocation logs and destination joins to account/device evidence.
```
dig +short myip.opendns.com @resolver1.opendns.com
```
**Detect:** Destinations must retain source port and precise time; providers correlate NAT allocations.
## Commercial VPN
**When to use:** Fast, simple source-address separation from a provider you have assessed.
1. Record provider, owner, jurisdiction, retention and assessment policy; install the signed official client.
2. Enable full tunnel, always-on, fail-closed; route DNS and IPv6 deliberately; verify v4/v6/DNS at an owned endpoint.
3. Kill the tunnel and confirm there is no clear fallback.
```
curl -4 https://ifconfig.co; curl -6 https://ifconfig.co
dig +short whoami.cloudflare @1.1.1.1
```
**Detect:** Local nets see one long encrypted flow to VPN infra; destinations use ASN/reputation plus account, TLS and behavior correlation.
## Self-hosted VPN or rented VPS egress
**When to use:** You need a fixed allowlistable egress, custom logging and full firewall control.
1. Create an engagement-specific org project; provision a supported image and static address; restrict management to MFA/key-based admin.
2. Configure full-tunnel egress, DNS and scoped destination allowlists; test leak and failure behavior; keep controller audit records.
3. Destroy credentials, keys and resources at teardown.
```
wg-quick up wg0 && wg show
```
**Detect:** Hosting ASN, first-seen address, cert/service fingerprint and scan behavior cluster you; cloud owners hold console, API, billing and flow logs.
## HTTP CONNECT, SOCKS and SSH forwarding
**When to use:** Per-application reachability, chained hops, or segmented networks without a system-wide client.
1. Deploy the proxy on an owned host; require authentication; restrict source and destination; use one disposable application profile.
2. Force remote DNS resolution when required; verify through an owned DNS/HTTP endpoint; block direct egress for that workload.
3. Inspect and rotate proxy credentials after the engagement.
```
ssh -D 1080 -N user@owned-host          # SOCKS5 via owned host
curl --socks5-hostname 127.0.0.1:1080 https://ifconfig.co
curl --proxy http://user:pass@owned-host:3128 https://ifconfig.co
```
**Detect:** Tunnel-capable processes, CONNECT/SOCKS negotiation, long SSH sessions, proxy logs reconstructing streams.
## URL-rewriting web proxy and browser proxy extension
**When to use:** A VPN client cannot be installed (locked-down endpoint), for simple low-risk browsing only.
1. Use only an organization-operated proxy; isolate it in a disposable browser profile with no personal accounts.
2. Prohibit password entry and sensitive downloads; verify every subresource at an owned page resolves through the proxy.
3. Test WebSocket, download and form behavior; remove the extension and profile after use.
**Detect:** Destination logs the proxy; owned canary subresources reveal direct bypass; proxy logs map session to targets.
## Multi-hop proxy or multi-hop VPN
**When to use:** No single relay should know both source and destination, and geography must be separated from the exit.
1. Define which observer each hop removes; use independently administered owned/approved relays; enforce entry-only access from the workload.
2. Ensure each relay reaches only the next hop; verify logs at every layer; stop each hop in turn and confirm fail-closed behavior.
**Detect:** Adjacent NetFlow timing/volume correlation, repeated proxy handshakes, shared controller infrastructure. Never infer operator geography from the exit.
## Split-knowledge relay: OHTTP and ODoH
**When to use:** The application documents RFC 9458 / RFC 9230 and you need an auditable privacy partition without an anonymity network.
1. Verify gateway keys through the official configuration path; avoid stable per-user fields; send only the supported stateless request.
2. Compare relay, gateway and target logs; test key rotation and failure with no direct fallback.
3. Platform split-provider relays (ingress/egress separation) work only for supported apps: enable under a dedicated platform context, pick region behavior, test supported vs unsupported apps and network switching; access sees ingress, destination sees egress.
```
curl --doh-url https://odoh-gateway.owned.example/dns-query https://owned.example
```
**Detect:** Endpoints expose the initiating process and relay; gateways spot malformed/replayed traffic; stable payload fields correlate requests.
## MASQUE (CONNECT-UDP / CONNECT-IP) and HTTP privacy proxies
**When to use:** You need tunneled UDP/IP through HTTP infrastructure (RFC 9298 / RFC 9484) and accept that the proxy is an observer.
1. Use a client/service documenting CONNECT-UDP/CONNECT-IP; authenticate the proxy cert/config; define allowed target routes; enable encrypted DNS inside the path.
2. Verify UDP, TCP, IPv6 and failover against owned endpoints; inspect proxy request and flow logs.
```
curl --proxy https://proxy.owned.example --http3 https://owned.example
```
**Detect:** Endpoints see the client process and virtual interface; networks classify sustained QUIC/TLS to a proxy; proxy logs expose CONNECT target/path.
## Tor Browser
**When to use:** You need a large public anonymity set and destination unlinkability without running infrastructure.
1. Download and verify Tor Browser from the project; keep defaults; no extensions; set the security level for the engagement.
2. Create a separate identity/session; avoid identifying accounts and externally active documents; use HTTPS or authenticated onion services.
3. Verify the exit only against an owned endpoint.
```
curl https://check.torproject.org/api/ip
```
**Detect:** Local nets identify known guard traffic unless a bridge/transport is used; destinations see exit + Tor Browser behavior; end-to-end observers correlate timing/volume.
## Tor bridges and pluggable transports (obfs4, Snowflake, WebTunnel, meek)
**When to use:** Direct Tor is blocked or probed in the access network; the goal is censorship resistance, not extra anonymity.
1. Try direct Tor first; then select a built-in transport or request an official bridge in Connection settings; never use random bridge lists or third-party binaries.
2. Connect, run a benign test, test reconnect and clock skew; return to the standard configuration afterwards.
**Detect:** Censors use destination discovery, protocol classification and active probing. Transport failure is not proof of discovery — rely on endpoint process/context.
## VPN before Tor and Tor before VPN
**When to use:** A specific observer (ISP or VPN provider) must be removed; you accept complexity and fingerprint risk.
1. Write down the observer removed and the observer introduced; use a disposable environment; establish only the intended outer path; enforce routes with a firewall.
2. Verify DNS, IPv4, IPv6 and each failure ordering; compare both providers' visibility.
3. Abandon the stack if it shows no measurable advantage.
```
wg-quick up wg0
curl https://check.torproject.org/api/ip   # after enabling the bridge in Tor Browser
```
**Detect:** Each observer sees only its adjacent layer; timing stays end-to-end; nested tunnel fingerprints and provider accounts link sessions.
## Onion service (v3)
**When to use:** Publish a service without exposing its origin or opening an inbound port.
1. Isolate the application; bind it to loopback or a local socket only; install supported Tor; configure a v3 onion service per official instructions.
2. Protect and back up the onion service key only if a stable identity is needed; add client authorization for closed use.
3. Remove third-party fetches, analytics and error reporters; verify externally that the origin is not reachable on its real address.
```
# /etc/tor/torrc
HiddenServiceDir /var/lib/tor/engagement_service
HiddenServicePort 80 127.0.0.1:8080
```
**Detect:** Host/network defenders find the Tor process and config; application errors, DNS, certificates and third-party resources expose the origin.
## I2P internal services
**When to use:** Publishing or reading inside the overlay with separate inbound and outbound tunnels; outproxies are a trust point to avoid.
1. Install from the official source; use a dedicated context/router dir; allow integration and bandwidth stabilization.
2. Reach an I2P-native owned service; avoid outproxies unless explicitly required; verify shutdown produces no direct fallback.
3. Inspect local peer and service logs; confirm the route with `curl --proxy http://127.0.0.1:4444 http://owned-service.i2p/`.
**Detect:** Local nets see long-lived peer traffic and bootstrap; endpoints expose router/application processes; outproxy operators log exits.
## Mixnets
**When to use:** Stronger resistance to timing analysis than a low-latency proxy, and latency is acceptable.
1. Select a maintained client and supported application; read the actual threat model; install in a separate compartment.
2. Send benign data to an owned endpoint; measure latency, reliability and reply path; test gateway failure.
3. Never disable delays or cover traffic to gain speed.
**Detect:** Endpoints identify the client; access nets classify gateways and packet cadence; gateways and exits see adjacent roles only.
## GNUnet anonymous file sharing
**When to use:** Native anonymous publishing/sharing with a tunable cover-traffic requirement. Not for general web access.
1. Install a maintained official build; isolate a test peer; cap bandwidth and storage.
2. Publish a harmless unique test file at a chosen anonymity level; retrieve it from a second owned peer; record cover traffic and latency.
3. Remember default level 1 requires no cover traffic; do not claim the GNUnet IP-VPN component provides equivalent anonymity.
**Detect:** Peer bootstrap, overlay traffic, local datastore/process and file identifiers; volume-vs-cover-traffic analysis identifies origin.
## Encrypted DNS, ODoH and ECH
**When to use:** Removing plaintext DNS/SNI from local observers — not IP anonymity.
1. Decide whether OS, application or tunnel owns DNS; enable strict encrypted mode or ODoH.
2. Test a unique owned domain; capture locally to confirm no cleartext query; fail the resolver and verify no fallback to plain DNS.
3. For ECH, confirm server diagnostics show inner ClientHello acceptance.
```
dig +short owned-domain.owned.example @1.1.1.1
curl --doh-url https://owned-dns.example/dns-query https://owned.example
curl --ech https://owned.example
```
**Detect:** Resolver logs expose queries; nets identify encrypted-resolver endpoints; ECH state is visible at endpoints/CDN.
## Remote browser, VDI, RDP or jump host
**When to use:** Isolating risky content with disposable state and a stable controlled egress.
1. Create one organization-owned workspace per engagement; require MFA; restrict administration; disable or constrain clipboard, upload and download.
2. Route through an approved fixed egress; use no personal IdP/sync; export only reviewed evidence; destroy workspace and credentials on schedule.
**Detect:** Provider and IdP logs map user to session; destinations cluster workspace egress/browser; defenders spot remote-control protocols and anomalous cloud sessions.
## Public or guest Wi-Fi
**When to use:** A non-home shared address and venue proximity, with legitimate guest access.
1. Obtain guest access; verify SSID with staff; use a patched low-trust device; disable sharing and auto-join; enable private/randomized MAC.
2. Complete the portal without a reused identity; start a fail-closed VPN/Tor path; verify tethered traffic follows it; forget the network afterward.
**Detect:** Venue correlates AP, MAC, DHCP, portal and time; investigators combine physical and device evidence. Never bypass access control.
## Travel router
**When to use:** Workstations must be shielded from venue broadcasts and forced through one enforced tunnel.
1. Update firmware; set unique management credentials; disable WAN admin, WPS, UPnP; set a private upstream MAC where permitted.
2. Create a separate internal SSID and management VLAN; enforce full-tunnel DNS/IPv6 firewall policy.
3. Test captive portal handling, reconnect and tunnel failure.
**Detect:** Venue sees the router association and traffic shape; RF/DHCP fingerprinting identifies it; VPN provider sees venue source.
## Cellular, prepaid SIM, eSIM
**When to use:** An uplink independent of local wired/Wi-Fi networks is required for backhaul or drops.
1. Obtain service lawfully with accurate details; use an organization-owned modem and device; register it with the exercise controller.
2. Disable unrelated radios and personal accounts; establish the approved tunnel; test whether tethered clients actually follow it.
3. Verify provider and retention assumptions before travel; suspend the SIM immediately on loss.
```
curl -4 https://ifconfig.co   # must show tunnel egress, not carrier NAT
```
**Detect:** Carrier holds subscriber/eSIM, IMSI/IMEI, cells, time and ports; enterprise MDM/USB inventory and rogue-hotspot surveys surface the device.
## Satellite Internet and historical one-way downlink abuse
**When to use:** Wide-footprint independent last mile is needed; the historical pattern (observing unencrypted downlink addressed to a subscriber) is lab-only.
1. For lawful access: register an owned terminal and tunnel traffic as required.
2. To emulate the historical technique: replay synthetic one-way captures in an RF-free lab and test whether analysts detect a reply to a host that made no request.
3. Never intercept live satellite traffic.
**Detect:** Provider/terminal telemetry, RF direction finding, impossible/asymmetric flow, RTT and routing inconsistency.
## Residential/mobile proxy or consented proxyware
**When to use:** Consumer-network appearance is required and every exit is a consenting, owned endpoint.
1. Enroll only organization-owned, documented, informed-consent agents; inventory owners and IPs; configure the gateway; rotate sticky vs per-request modes.
2. Send traffic only to owned targets; compare gateway, exit and target logs; remove every agent at closeout.
**Detect:** Impossible travel, stable browser/account across rapid IP/ASN changes, backconnect protocols, proxyware artifacts, broker/controller relations.
## ORB, botnet and compromised edge relays (lab only)
**When to use:** Emulating multi-role relay fleets for detection engineering. Never compromise real devices.
1. Create isolated entry/transit/target networks; attach owned dual-homed relay containers; forward exactly one test port.
2. Send a benign request; confirm the target sees only the exit; rotate exits; tear down every named asset.
```
# owned relay container
socat TCP-LISTEN:8443,fork,reuseaddr TCP:owned-target:443 &
```
**Detect:** Topology, ports/services, controller relations, implant fingerprints, node lifecycle. Exit IP ≠ actor.
## CDN redirector, domain fronting, domainless fronting
**When to use:** Reproducing fronting detection logic on an owned edge; live use requires provider and owner approval.
1. Stand up an owned reverse proxy with a local certificate and one mismatched Host route to an owned target; log SNI and Host separately.
2. Send normal and mismatched requests; remove containers after the test.
```
curl --resolve owned.cdn.owned.example:443:127.0.0.1 \
     -H 'Host: owned-target.owned.example' https://owned.cdn.owned.example/
```
**Detect:** Compare SNI/ECH/Host/:authority at the endpoint or terminating edge; join initiating process, tenant, request grammar and flow cadence.
## Dynamic DNS, DGA, fast flux and double flux
**When to use:** Detection engineering against flux/DGA analytics — owned zone only, never third-party records.
1. Serve an owned zone returning RFC 5737 addresses at a 5-second TTL; query repeatedly; change the synthetic epoch; validate analytics against a control name.
```
dig @ns.owned.example churn.owned.example +noall +answer
```
**Detect:** Sliding-window unique answers/ASNs, median TTL, authoritative churn, DGA NXDOMAIN/lexical/temporal clusters. Exclude legitimate CDNs with context.
## Dead drop, one-way tasking and pull mailbox
**When to use:** Asymmetric tasking over high-reputation public services, or pulling signed jobs from an authenticated queue.
1. Host an encoded pointer on an owned container; fetch and decode from a short-lived client; contact a second owned service; preserve both logs.
2. For mailbox mode: one engagement queue, one device identity, signed job schema, TTL, size and rate caps; the node pulls only its queue.
3. Test offline accumulation, duplicate delivery and revocation; centralize immutable access logs; delete the queue after retention.
**Detect:** process → stable object read → decode → new destination chain; periodic API calls by an unusual process; stable bucket/queue paths.
## Serverless, ephemeral container and cloud-NAT egress
**When to use:** Disposable, provider-scale shared egress with rapid teardown for controlled checks.
1. Use an organization-owned exercise tenant; deploy a benign function requesting only an owned endpoint; record project, role, image and config.
2. Invoke across several instances; compare target IPs against audit/request IDs; test log retention; remove function, roles and secrets at closeout.
**Detect:** Cloud audit/invocation logs, unusual role creation, shared egress with stable request grammar, image/layer and secret reuse, front-to-origin correlation.
## Authorized on-site drop
**When to use:** Realistic internal-origin testing on an owned/authorized site (NAC, inventory, egress controls).
1. Obtain exact written placement authority; record serial, MAC, photo, location and retrieval time.
2. Use a signed minimal image with short-lived mutual credentials; restrict to outbound-only destinations and capabilities; add server-side quarantine and bandwidth limits.
3. Test SOC visibility and loss response; retrieve, preserve required evidence, then sanitize under the agreed lifecycle policy. Never place a node in an unconsenting venue.
**Detect:** NAC/802.1X, switchport/PoE/DHCP, USB inventory, RF survey, recurring tunnel, receiving/camera and physical inspection.
## Nearest-neighbor wireless pivot (two-owned-AP lab)
**When to use:** Reproducing lateral wireless boundary crossing in an owned lab.
1. Join an owned pivot to neighbor and target lab SSIDs; forward only one owned service; collect both AP and pivot logs.
2. Enable EAP-TLS/device posture and confirm the second attempt fails.
**Detect:** RADIUS identity, managed certificate/posture, first-seen device, AP edge/signal, concurrent logins, physical presence, simultaneous radios with forwarding.
## Long-range point-to-point wireless bridge
**When to use:** Moving apparent IP location between two approved sites without a commercial proxy.
1. Obtain written permission for both sites; verify spectrum/power rules; survey the path without transmitting outside approved parameters.
2. Use authenticated encryption and a management VLAN; restrict the bridge to an owned rendezvous or test subnet.
3. Test failover, alignment, power recovery, RF containment; label and inventory both radios; remove them and verify configuration reset after the exercise.
**Detect:** RF surveys, spectrum analysis, site inspection, bridge MAC/OUI, management traffic, remote-site egress logs.
## Non-IP local first hop to an owned gateway
**When to use:** A field sensor must carry no Internet stack; telemetry reaches an owned gateway by radio or serial/optical link.
1. Obtain site and spectrum approval; pair one owned sensor with one owned gateway using unique keys.
2. Define signed fixed-size message types with TTL and rate; give the sensor no default IP route.
3. Let the gateway forward only to an owned collector; test replay, range loss and gateway outage; inventory and retrieve both devices.
**Detect:** RF survey, pairing database, physical inspection, gateway process/flow logs, sequence rollback, key failure, unusual RF rate.
## Refraction networking / decoy routing (lab only)
**When to use:** Reproducing on-path-assisted circumvention where a cooperating network diverts covertly signalled traffic to a proxy.
1. Never signal through uninvolved networks; build owned client/router/decoy/proxy namespaces and a benign tagged test request.
2. Let the owned router redirect only that tag to the proxy; log pre/post-routing tuples and request IDs; compare ordinary vs signalled flows; test false positives and removal.
**Detect:** Operators inspect routing divergence and decoy-versus-back-end flow discrepancies; do not probe production transit to test detection.
## Community mesh, delay-tolerant and offline store-and-forward
**When to use:** Link is unreliable or censored and asynchronous delivery is acceptable.
1. Build an isolated owned three-node mesh or file queue; encrypt and authenticate content end to end.
2. Remove direct Internet routes from the origin; relay a benign file after a controlled delay; verify only the gateway contacts the owned destination.
3. Compare custody and timestamps; preserve required evidence, then sanitize temporary media and queues at approved closeout.
**Detect:** Endpoint file/process activity, peer-radio links, removable-media audit, queue/gateway periodicity, content identifiers.
## TURN relay and forced-relay WebRTC
**When to use:** Restrictive NAT requires a relay allocation and the peer must not receive the direct transport address.
1. Deploy an organization-owned TURN service with TLS and short-lived credentials; restrict realms, peers, ports, quotas and expiration.
2. Set the test application to relay-only ICE; call an owned peer; inspect getStats() and packet capture to confirm only relay candidates carried media.
3. Fail the relay and confirm no direct fallback; retain allocation logs.
```
turnutils_uclient -u <user> -w <pass> -e 127.0.0.1 -p 3478 <owned-peer>
```
**Detect:** Signaling, browser process and allocations join session to relay; nets observe sustained flows to TURN ports. TURN is reachability, not anonymity.
## Outbound-only rendezvous / reverse overlay
**When to use:** Field nodes behind NAT or captive last miles must never accept inbound connections.
1. Issue one scoped device identity; permit only the owned broker and approved management service; use authenticated keepalive; enforce fail-closed routing.
2. Test address changes and reboot recovery; revoke the identity during the loss drill.
```
# WireGuard: 25 s persistent keepalive is a broadly useful NAT interval
wg set wg0 peer <peer-pub> persistent-keepalive 25
```
**Detect:** Broker and IdP logs map both sides; access net sees a repeated encrypted destination/cadence; endpoint inventory shows the overlay agent.
## Dual-uplink failover and connection migration
**When to use:** Availability across venue and cellular uplinks — not anonymity.
1. Register both organization-owned interfaces and providers; assign deterministic route priorities and health checks to owned endpoints.
2. Bind DNS and management to the overlay; prevent the secondary path accepting inbound traffic.
3. Unplug each path; verify session recovery, source policy and no direct destination access; alert on unplanned path change.
**Detect:** Same device certificate, request grammar and timing across ASNs; carrier and venue records remain separate and joinable.
## Organization private APN or managed cellular tunnel
**When to use:** Enrolled remote appliances need private addressing and carrier-enforced policy.
1. Contract the APN in the assessment organization's name; whitelist only registered SIMs and gateway prefixes; add application-layer mutual authentication.
2. Restrict the APN route to the rendezvous and update services; test SIM removal, roaming, public-Internet breakout and revocation.
3. Monitor carrier and gateway records; cancel or quarantine every SIM at closeout.
**Detect:** Carrier inventory and cell telemetry, APN gateway flows, SIM/IMEI mismatch, enterprise asset records. Capture resilience = rapid suspension and narrow authorization.
## IPv6 temporary addresses and prefix rotation
**When to use:** Reducing passive long-term tracking by a stable interface identifier (anti-tracking only).
1. Inspect stable and temporary addresses on an owned client; enable the OS privacy-address default (never third-party spoofing).
2. Request an owned IPv6 endpoint repeatedly across address lifetimes; bind inbound services only to intended stable addresses.
3. Retain DHCPv6/RA/neighbor and precise endpoint logs; test VPN/firewall behavior for every IPv6 address.
**Detect:** Correlate delegated prefix, layer-2 identity, neighbor discovery, accounts and endpoint telemetry — one address is not one device.
## Content-addressed gateway or cached peer retrieval
**When to use:** Publisher/reader separation via caches, or serving immutable verifiable content.
1. Publish a harmless test file to an owned private swarm or owned gateway; record the CID.
2. Retrieve through a separate owned HTTP gateway with subdomain isolation; verify bytes against the CID; repeat after caching.
3. Compare publisher, peer and gateway logs; unpin and remove content when retention ends.
```
ipfs add /tmp/engagement-test.bin
curl https://owned-gateway/ipfs/<CID>
```
**Detect:** Gateways log source and CID; DHT/peer connections reveal retrieval; endpoint history and file hashes identify content.
## Private information retrieval (PIR)
**When to use:** Hiding which record you selected from a bounded, audited database (key directories, blocklists). Not anonymous browsing.
1. Deploy an audited PIR implementation against a synthetic owned database; publish dataset version and parameters.
2. Retrieve several indices with identical request sizes; verify correctness locally; confirm the index is absent from server logs.
3. Test malicious/truncated responses and version mismatch; document the exact privacy assumption.
**Detect:** Networks see service use and volume; endpoint telemetry exposes the client and final record use; a compromised server can manipulate dataset or timing.
## Constrained server-side fetcher, preview or renderer
**When to use:** Active content must not touch the workstation and a controlled fetcher fingerprint is acceptable.
1. Deploy an organization-owned fetcher with a strict allowlist of owned test domains; block private, link-local, metadata and redirect-to-unapproved addresses.
2. Cap methods, redirects, bytes and render time; strip credentials and cookies; submit an owned URL; compare requester, fetcher and target logs.
3. Destroy the render instance; retain central audit per policy.
**Detect:** Target sees the service ASN/fingerprint; provider and controller logs map requester to URL; alert on allowlist denials, redirect violations, fetches without a controller job ID.
## Anycast rendezvous pool
**When to use:** Resilient regional ingress and fast cutover — not source anonymity.
1. Deploy two identical authenticated health endpoints; expose one documented service address; keep session state at the broker, not the edge.
2. Withdraw one node and verify reconnection; test certificate, policy and log consistency.
3. Alert on unauthorized origin or region; remove advertisements and credentials at closeout.
**Detect:** BGP/RPKI history, provider tenancy, certificates and identical service behavior. Treat an unexpected route origin as an incident.
## QUIC migration and Multipath TCP continuity
**When to use:** Approved field clients must survive Wi-Fi/cellular transitions — availability, not anonymity.
1. Enable the transport only between an owned field client and the owned rendezvous; authenticate the application independently of IP.
2. Start a bounded transfer on approved Wi-Fi; switch to organization cellular; confirm path validation, data integrity and no clear/direct fallback.
3. Test idle timeout and return; retain broker records of every path transition.
**Detect:** The peer observes migration or subflows directly; connection IDs, TLS identity and timing join both paths.
## Managed CI/CD or ephemeral runner egress
**When to use:** Disposable clean environment for geographically distributed, attributable checks.
1. Create a private organization repository and environment; allow only manually approved, fixed benign jobs against owned endpoints; use read-only workflow permissions and no production secrets.
2. Run the check; compare workflow, provider and target records; verify artifacts contain no credentials; delete the environment token; retain required audit.
```
# .github/workflows/engagement-check.yml
on: workflow_dispatch
permissions: { contents: read }
jobs:
  check: { runs-on: ubuntu-latest, steps: [ { run: "curl -s https://owned-target.example/health" } ] }
```
**Detect:** Provider audit and workflow logs give direct attribution; targets identify runner ASNs and stable request grammar. Never place field-device, signing or wallet secrets in runner variables.
# Capture and compromise exposure

"Minimize" means reducing secrets and blast radius on authorized assets — never clearing evidence or evading an investigation.

| Family | A captured endpoint/relay can reveal | Minimum authorized control |
|---|---|---|
| NAT/CGNAT, public Wi-Fi, travel router | known networks, DHCP/portal history, MACs, tunnel peer | separate org device; private MAC; no personal accounts; controller inventory |
| VPN, VPS, HTTP/SOCKS/SSH, multi-hop | provider/hostnames, keys, routes, logs, adjacent hop | one identity per engagement; short TTL; narrow routes; broker-side revocation; no master keys |
| OHTTP/ODoH, MASQUE, split-provider relay | relay/gateway config, app identifiers, cached requests | minimize payload identifiers; pin approved config; bounded cache; no direct fallback |
| Tor, bridge, onion, I2P, mixnet, GNUnet | installed software, bridge/onion material, local state, peer history | standard client; separate service keys; encrypted minimal state; rotate compromised identity |
| Remote browser/VDI/jump host | workspace token, clipboard/files, remote tenant | phishing-resistant MFA; disabled transfer channels; rapid revocation |
| Cellular, satellite, private APN | SIM/eSIM, IMEI/terminal, provider, coarse location | org contract; no personal co-location; narrow APN/overlay; suspension runbook |
| Residential/cooperative proxy, ORB lab | agent identity, controller/next hop, cached traffic | consented/owned nodes only; signed agent; per-node credential; controller-held mapping |
| CDN/fronting, fast flux, serverless | tenant/origin/config, API tokens, deployment and billing refs | dedicated project; least-privilege role; short-lived deploy token; central audit |
| Dead drop, pull mailbox, store-and-forward | object names, queue, cached jobs/results, custody | signed bounded jobs; TTL; encrypted cache; separate producer identity; immutable logs |
| Drop, nearest neighbor, long-range bridge | serial/radio/SSID/peer, device key, placement artifacts | written placement; unique device identity; no operator secret; tamper telemetry; revoke/recover |
| TURN, reverse overlay, dual-uplink | realm/broker, device credential, peer/route, uplink profiles | outbound-only narrow service; short-lived credential; independent operator login; fail-closed paths |
| IPv6 temporary addressing | profiles, prefix history, endpoint/app state | treat as anti-tracking only; preserve network logs; compartment endpoints |
| Pluggable transport / refraction lab | bridge/broker/decoy settings, Tor state, research keys | standard client or isolated lab; no personal browser state; no production signaling |
| IPFS/PIR/fetcher | requested CID/query client, cached content, gateway token | encrypted bounded cache; public-only parameters; short-lived allowlisted token |
| Anycast/QUIC/MPTCP | service nodes, connection IDs, resumable state, all paths | regional identity only; short resumption lifetime; central route/session revocation |
| Managed CI/CD runner | repo, workflow, provider token, logs, artifacts | least-privilege workflow; no production/field/wallet secrets; environment approval |
| Non-IP local hop | radio peer, pairwise key, queued messages, gateway identity | unique pairwise key; fixed schema; no Wi-Fi/cellular/operator credential |
# Discovery monitoring

No client-side test proves an observer exists. Monitor systems the engagement owns, corroborate with the controller, and stop rather than probing observers.

| Covered techniques | Controller-side signals | Quarantine / stop condition |
|---|---|---|
| NAT/CGNAT, Wi-Fi, travel router, cellular, satellite, APN | lease/portal/carrier session, public tuple, BSSID/cell/path change, provider notice | unapproved network/SIM/device, unexplained relocation, provider or SOC escalation |
| VPN/VPS, HTTP/SOCKS/SSH, multi-hop, residential/cooperative proxy | peer auth, tunnel state, route/DNS leaks, new admin/API event, complaint | duplicate/stolen credential, unknown admin, direct fallback, out-of-scope egress |
| OHTTP/ODoH/ECH, MASQUE, private relay, TURN | relay/gateway allocation, key/config version, unsupported direct connection, error/replay rate | key mismatch, direct fallback, unknown realm/peer, provider abuse notice |
| Tor, bridges, transports, VPN±Tor, onion | bootstrap state, circuit failure, descriptor/service health, owned canary page | personal-account crossover, unexpected non-Tor connection, compromised service key |
| I2P, mixnet, GNUnet, mesh/store-forward, non-IP hop | peer set, queue age/sequence, gateway arrival, radio association, content hash | unknown peer/gateway, sequence rollback, unauthorized content, missing custody record |
| Remote browser/VDI, runner, serverless | IdP session, workflow/image/config change, new token use, artifact/export, cloud audit | unknown login, workflow edit, secret read, unexpected destination, role escalation |
| ORB lab, fast flux/DGA, fronting, dead drop, mailbox | owned node inventory, DNS/edge/object access, controller graph, job signature/TTL | unknown node/origin/object writer, unsigned or replayed job, topology escape |
| Drop, nearest neighbor, bridge, outbound overlay, dual uplink | signed heartbeat, boot/config hash, enclosure state, AP/switch context, duplicate identity | moved/opened node, unexpected boot/hash/path, sentinel use, site report |
| IPv6 temp addresses, QUIC migration, MPTCP | delegated prefix, connection ID/subflows, path validation, broker session | impossible migration, simultaneous unapproved paths, resumption after revoke |
| IPFS/PIR/fetcher | CID/query shape/root version, peer/gateway change, redirect/allowlist denial | unexpected pin/query/destination, unsigned dataset root, provider abuse notice |
| Refraction/decoy lab, anycast rendezvous | owned diversion decision, proxy arrival, BGP/RPKI origin, regional config digest | production-path signal, unknown route origin, region/config inconsistency |
# Teardown checklist

1. Revoke every device, relay, broker and cloud identity created for the engagement.
2. Delete queues, objects, CID pins, functions, roles, secrets, runners and encrypted caches.
3. Rotate and destroy VPN, SOCKS, SSH, TURN, WireGuard and onion service keys.
4. Remove lab containers, DNS zones, fronting routes, BGP advertisements and bridge registrations.
5. Wipe field nodes under the agreed lifecycle policy; preserve evidence where required.
6. Retain the controller audit set centrally (workflow logs, allocation logs, signed job records).
7. Record residual observer risk: provider, endpoint, timing, payment and physical.
