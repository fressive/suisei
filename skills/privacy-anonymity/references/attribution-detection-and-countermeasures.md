# Field Playbook: Attribution, Detection, and Countermeasures

Operational guidance for defenders hunting, clustering, and containing adversary infrastructure without over-claiming actor identity.

## Evidence Handling and Confidence Language

**When to use:** every finding, ticket, or executive summary that names a source, an actor, or a shared infrastructure.

**Actions**

1. Assign exactly one confidence label to every claim:
   - **Observed** — a sensor or provider record directly shows the relationship.
   - **Strongly supported** — two or more independent observations favor it over alternatives.
   - **Assessed** — inference resting on stated assumptions.
   - **Unknown** — missing visibility blocks a conclusion.
2. Maintain at least two live hypotheses for every cluster: actor-operated infrastructure vs. compromised/shared intermediary; single actor vs. multi-tenant service; deliberate evasion vs. legitimate CDN/privacy behavior.
3. For each hypothesis, record one observation that would falsify it. If none exists, the hypothesis is not falsifiable — downgrade it.
4. Preserve raw evidence before parsing: original timestamps, original time zone, raw headers, raw DNS answers, full certificate chain, original file hashes.
5. Never publish a single-row attribution at high confidence. IP geolocation, passive DNS, and banner data alone are insufficient.

## Evidence Hierarchy Reference

**When to use:** when deciding which artifacts to collect and how much weight each carries.

| Evidence | Use for | Main caveat |
|---|---|---|
| Source IP / ASN / geolocation | locate visible exit and provider | may be relay, NAT, or victim; geo is approximate |
| Passive DNS / registration | infrastructure history, co-hosting | redaction and shared hosting create gaps |
| Certificate / TLS / HTTP fingerprint | cluster repeated deployments | common software and mimicry cause false positives |
| Flow timing and byte shape | link relay stages, recurring beacons | CDN/NAT and limited visibility reduce certainty |
| Endpoint process / identity | explain why a connection happened | absent on edge/IoT; attacker may use native tools |
| Cloud / CDN / API audit | identify tenant and infrastructure control | retention and provider legal access vary |
| Payment / account / device | connect procurement to a person or entity | nominee, compromise, shared devices |
| Seized implant / configuration | expose keys, peers, controllers, build links | integrity and seizure time matter |
| Human / physical evidence | connect digital event to place/operator | intrusive, jurisdiction-dependent, strict handling |

## Minimum Telemetry Collection

**When to use:** before hunting; gaps here silently cap every downstream analysis.

**Actions**

1. Deploy collectors for each row below and confirm fields, not just volume.

| Domain | Required fields |
|---|---|
| DNS | client, question, type, answers, TTL, rcode, resolver, timestamp |
| Network flow | src/dst/port, start/end, packets, bytes, TCP flags, sensor location |
| TLS/HTTP | SNI (or ECH state), certificate, negotiated protocol, client/server fingerprint, method, authority/path category, status, byte count; protect sensitive full URLs |
| Identity | auth result, factor/cert/device, source, application, session ID, risk decision |
| Endpoint | initiating process, parent, user, binary signature/hash, destination |
| Edge / network device | config diff, admin login, process/file/firmware integrity, interface and flow logs |
| Cloud / SaaS / CDN | actor, tenant/project, API action, source, object/resource, token, result |
| Wireless / NAC | station, randomized-MAC flag, AP, signal, EAP identity/cert, assigned VLAN/IP, posture |

2. Synchronize clocks with NTP; record the original time zone with each event.
3. Document NAT and proxy boundaries explicitly on a network diagram, including which segments sit behind which egress.
4. Retain history long enough to outlive a 31-day Orb node — keep at least 90 days of DNS, flow, and certificate data online.

## Attribution Graph Construction

**When to use:** when correlating observations across sensors and building infrastructure clusters.

**Actions**

1. Model observations as typed nodes: IP, prefix, ASN, domain, DNS account, certificate/key, JA3/JA4-style fingerprint, HTTP grammar, file/config hash, cloud tenant, API token, email, persona, payment instrument, physical device.
2. Model relationships as typed edges: created, deployed, resolved-to, login-from, seen-by, contacts, shares-cert, shares-account.
3. Attach to every edge: `first_seen`, `last_seen`, `sensor/source`, `confidence`, and an `observed` vs. `inferred` flag.
4. Weight edges by operator control rarity. High weight: same API account, same SSH key, same origin allowlist, identical unique response body, same control protocol, same certificate private key. Low weight: shared CDN, shared CA, common Nginx page.
5. Score clusters on weighted rare-edge density, not raw edge count — a CDN or CA will connect many unrelated actors.

```
[persona]--created-->[cloud account]--deployed-->[VPS]
     |                     |
recovery login         TLS fingerprint
     |                     |
[email]            [access relay]----->[redirector]--seen-by-->[target]
```

## ORB and Compromised-Router Hunting

**When to use:** a source address resolves to a consumer ISP or small provider, or a router/VPN appliance is exposed to the Internet.

**Actions — from the observed exit**

1. Classify the address as hosting, residential, mobile, education, or business. Do not discard residential sources.
2. Pull bounded-period history: passive DNS, exposed services and certificates, open ports, observed scan and exploitation behavior.
3. Search for peers sharing rare service fingerprints, controller destinations, certificate material, or rotation timing.
4. Classify each node's likely role: access, traversal, exit/staging, or administration.
5. Check whether multiple unrelated intrusion clusters share the same pool. Multi-tenancy weakens direct attribution but strengthens an ORB hypothesis.
6. Track replacement nodes matching the role profile after old IPs go dark — treat the pool as an evolving entity, not a list of IPs. Short-lived IP blocking does not model topology or lifecycle.

**Actions — at the network owner**

1. Alert on newly Internet-exposed management interfaces and on default or legacy authentication.
2. Off-device alerting: send router/firewall/VPN configuration changes and admin authentication to a separate system.
3. Baseline outbound connections from infrastructure that normally initiates few sessions; alert on deviation.
4. Detect new proxy/listener processes, tunnels, scheduled tasks, firmware changes, and unexpected DNS.
5. Replace end-of-life devices. A reboot that clears volatile malware does not fix the exposure.
6. Restrict management to an authenticated administration plane reachable only from known sources.

## Fast-Flux and Dynamic-DNS Analytics

**When to use:** many domains, high DNS churn, or unexplained NXDOMAIN volume.

**Actions**

1. Aggregate records by registered domain over a sliding window.
2. Score each domain:

```
score =
2 * low_median_ttl
+ 2 * unique_answer_count
+ 2 * unique_asn_count
+ geographic_dispersion
+ nxdomain_or_answer_churn
+ first_seen_recently
+ suspicious_process_or_follow_on
```

3. Investigate domains where several independent features co-occur, not those that trip a single threshold.
4. Compare against the CDN/anti-DDoS allow-model before escalating.
5. Check authoritative name-server rotation to separate single flux from double flux.
6. For DGA candidates, add per-client NXDOMAIN bursts, query length and character distribution, synchronized queries across hosts, and the process issuing them.

## Domain-Fronting Detection

**When to use:** available at the enterprise endpoint or an authorized inspection point where both TLS SNI and HTTP authority are visible.

**Actions**

1. Extract and compare per session:

```
TLS SNI / ECH state
HTTP/1 Host or HTTP/2 :authority
certificate SAN and CDN tenant/origin
initiating process and expected service
```

2. Raise confidence when SNI and authority belong to unrelated tenants, the process is not an approved client, the session is periodic or long-lived, and the inner origin is rare.
3. Record empty SNI as a feature. Do not auto-flag it as malicious.
4. Account for ECH: when SNI is hidden on the wire, lean on endpoint, DNS, and provider/CDN logs instead.

## Dead-Drop Resolver Sequence Detection

**When to use:** recurring "fetch then beacon" patterns, especially in developer environments.

**Actions**

1. Hunt the sequence, not the domain:

```
unusual process
-> reads one stable public object/profile/post
-> receives small encoded-looking content
-> decodes/parses it
-> contacts a new domain or address within a short interval
```

2. Hunt fleet-wide for identical object paths, response hashes, API identifiers, and follow-on destinations.
3. Preserve the fetched content at fetch time — the actor can edit or delete the object later.
4. Restrict unneeded service APIs and require approved applications to egress through enterprise proxies, while allowing developer tools and automation through scoped exceptions.
5. Known abuse of public services in real procedures includes code-hosting platforms, forums, document storage, and social/web services.

## Redirector and Reusable-Deployment Clustering

**When to use:** domains and addresses rotate but the operator appears unchanged.

**Actions**

1. Cluster on combinations of the following features:

| Signal | Notes |
|---|---|
| Certificate fields, key reuse, issuance timing | key reuse is strongest single indicator |
| TLS version/cipher/extension order, server behavior | mimicry is possible; combine with others |
| HTTP status, header order, cache behavior, icon/body, error page | identical default pages are weak alone |
| Unusual port pairs, redirect chains | |
| DNS provider / name-server pattern, TTL schedule | |
| Deployment time, uptime, maintenance window | |
| Back-end origin exposure, identical allowlists | |

2. Require several rare independent matches plus temporal continuity before asserting an infrastructure cluster.
3. Treat one generic Nginx page as insufficient evidence.

## Residential Proxy and Impossible-Session Detection

**When to use:** anomalous sign-ins, geo/ASN mismatch, or account takeover signals.

**Actions**

1. Maintain session identity above the IP layer — device fingerprint, cookie set, TLS/browser identity, session ID.
2. Flag combinations such as:
   - one session/device fingerprint changes countries or ASNs faster than travel allows;
   - a consumer IP rotates every request while cookies and TLS/browser identity stay fixed;
   - the claimed local device shows latency, time zone, or language inconsistent with the exit;
   - an address alternates unrelated account populations or shows backconnect proxy behavior;
   - a privileged session appears from residential access without the organization's device certificate.
3. Discount benign causes before acting: carrier NAT, accessibility tools, corporate VPN, and legitimate travel.
4. Respond with step-up authentication or investigation. Do not irreversibly block on the "residential proxy" label alone.

## Wireless and Covert-Device Detection

**When to use:** suspicious wireless presence, rogue APs, or unexplained network extension from managed endpoints.

**Actions**

1. Join RADIUS/NAC records with AP and physical context.
2. Find first-seen account–device–AP combinations.
3. Identify credentials used without a managed EAP certificate or posture check.
4. Compare concurrent sessions against badge or building presence records.
5. Inspect unusually weak or edge signal and rapid movement between APs.
6. Search nearby managed endpoints for wireless scanning, a newly enabled interface bridge or NAT, virtual adapters, and tunnels.
7. Inventory new switchport, DHCP, USB network, and PoE activity.
8. Perform an authorized RF and physical sweep when the evidence supports it.
9. Treat MAC randomization as neither identity nor guilt. Flag it as a coverage gap, not evidence.

## Financial-Attribution Detection

**When to use:** suspected financial theft, extortion payment, or blockchain-related criminal activity.

**Actions**

1. Preserve exact chain, token, address, transaction, and block identifiers.
2. Follow value through change, peel chains, fan-out/fan-in, mixers, bridges, and service deposits. Label each inference as a heuristic.
3. Correlate timestamps, amount minus fees, contract event, liquidity events, and destination-chain withdrawal.
4. Obtain or preserve lawful records from exchanges, bridges, merchants, account providers, device vendors, and delivery services.
5. Screen current sanctioned entities and addresses, plus derivatives, under the applicable program. Do not rely on an old static list.
6. Treat privacy-protocol use as a risk-context input only, never as proof of wrongdoing.
7. Evaluate red flags together: unusual pattern, amount/frequency, geography, source of funds, and anonymity-enhancing service.

## Deception and Canaries

**When to use:** you need high-confidence signal without attempting to deanonymize ordinary users.

**Actions**

1. Deploy, in order of increasing intrusiveness:
   - unique credentials or documents that should never leave one system;
   - fake administrative endpoints and decoy shares;
   - instrumented DNS names embedded only in controlled artifacts;
   - canary cloud keys with no legitimate use;
   - a decoy Wi-Fi identity that no managed device possesses.
2. Scope every canary to identify misuse of the defender's own asset. Do not collect unrelated third-party traffic.
3. Obtain governance sign-off, define retention, and log all canary hits as high-severity events.

## Countermeasure Priorities

**When to use:** planning cycle and remediation backlog sequencing.

| Priority | Action |
|---|---|
| 1 | Remove unsupported Internet-facing routers, VPNs, and appliances |
| 1 | Require phishing-resistant MFA and device-bound certificates, including internal and wireless access |
| 1 | Centralize immutable-enough identity, endpoint, DNS, flow, proxy, cloud, and network-device logs |
| 2 | Restrict management and egress paths; inventory every externally reachable service |
| 2 | Monitor DNS, certificate transparency, and cloud configuration for unauthorized assets |
| 2 | Preserve process-to-network and object-level SaaS visibility |
| 3 | Exercise cross-layer investigations and neighboring-provider coordination |
| 3 | Track infrastructure clusters and behaviors, not only IP blocklists |

## Investigation Checklist

**When to use:** to standardize a hunt or handoff.

1. Define the hypothesis and its falsifier before querying data.
2. Collect raw artifacts first; normalize into the attribution graph second.
3. Weight relationships by operator control rarity.
4. Time-bound the window and state it in the finding.
5. Name the sensor for every claim; mark anything unsourced as Assessed.
6. List visibility gaps that would change the conclusion.
7. State the countermeasure that reduces the technique, not just the indicator.
8. Retain the alternative hypothesis in the record.
