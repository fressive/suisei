# Offensive Infrastructure & Attribution Evasion — Field Playbook

## 1. Separation Graph Model

**When to use:** Whenever a campaign needs the target's visible source address to differ from the operator's real infrastructure, or when modeling defender-side attribution for a red-team exercise.

The value of a campaign comes from a separation graph, not a single proxy:

```
operator -> access relay -> traversal mesh -> exit/redirector -> target
          |                | |
   account/provider    relay operator    target telemetry
```

| Layer | Owns | Leaks | Defensive pivot |
|---|---|---|---|
| Access node | Customer identity, route request | Account + billing | Provider/console logs |
| Traversal node | Hop topology | Timing, handshake order, controller | Flow correlation, ORB topology |
| Exit node | Final source IP toward target | Target + preceding hop | Target-side telemetry |
| Redirector / CDN | Public edge | Edge logs, TLS grammar, cert | Edge-to-origin correlation |

**Action steps**
1. Define the intended graph before deployment: name every hop's owner, log retention, and admin domain.
2. Treat the last address observed by the target as evidence of a *path*, never proof of the keyboard operator.
3. Map each component to its ATT&CK technique for reporting: Acquire Infrastructure (T1583), Compromise Infrastructure (T1584), Proxy (T1090), Dynamic Resolution (T1568), Web Service (T1102).
4. In authorized exercises, reproduce topology only with organization-owned VMs/routers; keep a written attribution map of which hop owns what. Do not recruit open proxies or third-party devices.

---

## 2. Infrastructure Class Selection

**When to use:** Choosing the class of a node (relay, exit, redirector) and predicting which durable artifact a defender will pivot on.

| Class | Why used | Durable exposure | Defender's best pivot |
|---|---|---|---|
| Rented VPS/cloud | Fast, predictable, routable, rebuildable | Tenant, billing, console, source-login, image history | Account/control-plane events + repeated server fingerprint |
| Commercial VPN/Tor | Large shared egress, no server admin | Provider/guard visibility, end-to-end timing | Destination behavior, endpoint evidence, flow correlation |
| Residential/mobile proxy | Consumer ASN, geographic plausibility | Broker/customer records, proxyware/infected-host behavior | Impossible travel, proxy protocols, churn per session |
| Compromised server/router/IoT | Borrows victim reputation and jurisdiction | Implant, management flow, upstream controller | Device telemetry + ORB topology (not one exit IP) |
| CDN/redirector | Separates public edge from back-end C2 | TLS/HTTP grammar, cert, routing, cloud-account artifacts | Edge-to-origin correlation, request-shape clustering |
| Legitimate web service | Blends with allowed GitHub/cloud/social traffic | API token, tenant/object IDs, odd process lineage | Endpoint process + service/API semantics |
| Physical/cellular/satellite | Changes apparent physical origin | RF, carrier, subscriber, device, location records | Radio/physical + network evidence combined |

**Action steps**
1. Select the class whose artifact set you can survive: prefer classes where the durable pivot is account-level (VPS/CDN) over host-level (compromised IoT).
2. Record for every node: class, ASN, geo, TTL, registrar, and the artifact type the defender will retain.
3. For any class with tenant-level exposure, ensure no console/source-login/session artifact ties back to a real identity.
4. Precondition: nodes must be operationally independent — separate accounts, payment instruments, and access credentials per tier.

---

## 3. Operational Relay Box (ORB) Networks

**When to use:** When a single egress IP is too easy to attribute or block, and you need a managed fleet of intermediate relays that rotates exits on demand.

Topology roles (provisioned leased fleet, non-provisioned compromised fleet, or hybrid):

| Role | Function |
|---|---|
| Administration server (ACOS) | Inventory, credentials, health, routing policy |
| Access/relay node | Authenticates customers/operators; stable entry to a changing mesh |
| Traversal nodes | Relay opaque connections (leased or compromised systems) |
| Exit/staging node | Presents the final source address to recon, exploitation, or C2 |

**What it buys / what it leaks**

- Target sees an exit that can be geographically nearby and apparently residential.
- Exit sees the target and the preceding hop, not necessarily the operator.
- Access service sees the customer and the route request; an independently managed mesh may separate customer from exits but creates a powerful counterparty record.
- Repeated ports, handshake order, banners, certificates, uptime windows, and controller relationships expose the fleet even while IPs rotate.
- A compromised router rarely has endpoint telemetry, but the ISP retains subscriber and flow data; seizure exposes implant/configuration artifacts.

**Action steps**
1. Provision the four roles separately; keep the administration server off the data plane's access path.
2. Enable exit selection by country/ASN/latency/availability only if the operator needs geo-plausibility checks.
3. Expect exit IP lifetimes as short as ~31 days — treat the network as an evolving actor-like entity, not a static IP list.
4. Rotate unhealthy nodes; keep at least two exits live so a single failure does not expose the chain.
5. Lab-only: reproduce the topology with org-owned VMs; do not recruit open proxies or third-party devices.

---

## 4. Residential & Mobile Proxy Networks

**When to use:** When the target blocks datacenter ASN ranges or geo-filters on datacenter reputation.

| Mode | Observable behavior |
|---|---|
| Per-request rotation | Rapid IP + ASN/geo discontinuity, higher-layer identity stable |
| Sticky session | One exit held minutes/hours; resembles ordinary subscriber |
| Backconnect gateway | Customer sees one broker endpoint; exits chosen internally |
| Mobile pool | Many genuine subscribers behind few carrier NAT addresses; IP block is costly |

**Action steps**
1. Choose rotation mode by target behavior: sticky for login/session state, per-request for stateless enumeration.
2. Confirm the origin of supply — explicitly enrolled appliances, SDK/proxyware bundled in consumer apps, resellers, or malware. Non-consented supply is compromised infrastructure, not a privacy service.
3. Expect benign churn: address sharing and mobile handoff are legitimate. Never treat residential/proxy classification as a verdict.
4. Detection pivots to expect a defender to use: correlate IP with authenticated session, TLS/client fingerprint, HTTP ordering, device cookie, and behavior.
5. Strong signal to reason about: a "local" residential login followed by another country while all higher-layer features stay identical.

---

## 5. Proxyware Control Planes & Reseller Overlap

**When to use:** When you need durable hunting-avoidance and must understand (or emulate) the tiered control plane behind a residential pool, rather than treating it as a flat exit list.

Two-tier control plane:

```
enrolled node -> Tier One domain -> Tier Two IP:port pairs
enrolled node -> Tier Two connect port -> destination + connection ID
enrolled node -> Tier Two proxy port (customer bytes) -> destination
```

Node behavior: embedded SDK reports device/enrollment metadata to a Tier One domain and receives scheduling plus Tier Two `connect` / `proxy` IP:port pairs; the node polls the Tier Two connect port for an encoded task, opens a second connection to the paired proxy port, and relays supplied bytes to the destination.

**Action steps**
1. Model the pool as Tier One (scheduling) → Tier Two (connect/proxy pairs) → exit, and record each hop separately.
2. Hunt/detect on the durable pivots rather than IP blocks:
   - unexpected utility/VPN/game/embedded-device process sends a stable device ID or customer key and receives a changing server list;
   - endpoint polls a direct IP on an unusual port, then connects to another port on the same address immediately before opening a new destination socket;
   - several apparent brands share Tier Two addresses, protocol grammar, SDK code, or exit-node overlap;
   - distinct applications contacting different Tier One domains receive addresses from the same Tier Two pool.
3. Attribution limit: an IP in one vendor's advertised pool does not establish which reseller, customer, or actor used it at the time.
4. Preserve for analysis: flow timestamps, process lineage, Tier One response bodies, Tier Two task identifiers.
5. Authorized exercise: emulate the hierarchy only with organization-owned endpoints. Never enroll consumer devices or third-party proxyware.

---

## 6. Multi-Hop Proxy Chains (T1090.003)

**When to use:** When hop count alone is insufficient — you need separation of *knowledge* and *administration* so no single party sees both ends.

```
operator --encrypted--> entry A --encrypted/relayed--> exit B --> target
                       sees source              sees destination
```

**Action steps**
1. Ensure entry and exit are administered by different parties; if one party owns both, shared logs or flow timing can reconstruct the circuit.
2. Test that added commercial VPN hops are not merely latency: adding sequential hops from the same endpoint/account leaves common identity, payment, and timing evidence.
3. Prefer designs with independently selected relays and a shared client design (e.g., Tor-style) over hand-rolled chains.
4. Explicitly close the common failure modes:
   - DNS or IPv6 bypass;
   - applications opening their own sockets;
   - management traffic reaching relays directly;
   - synchronized activity across hops;
   - reused SSH keys;
   - logging into identifying accounts.
5. Run the failure test (§7) — stop every relay in turn and prove the workload cannot fall back to a clear path.

---

## 7. Tunnel Collapse & Upstream Leakage

**When to use:** When your chain must fail closed, and when triaging an incident where the operator's upstream infrastructure appears to have connected directly to relays or victim-facing systems.

Known pattern: victim-facing VPSs → relay VPSs → residential proxies → Tor and other proxy services. When a tunnel was omitted or collapsed, hidden upstream infrastructure connected directly to relay and victim-facing systems; an X.509 certificate briefly exposed on upstream infrastructure served as a cross-tier pivot.

**Action steps**
1. Keep the data plane (`victim <-> exit`) separate from the control plane (`operator/upstream -> relay administration`).
2. Retain at every owned tier: ingress logs, authentication logs, certificate histories, and *short failed connections* — not only successful C2 sessions.
3. Prioritize weak upstream candidates: a source that appears only during relay outages, or that directly administers multiple victim-facing nodes.
4. Do not over-claim: an upstream candidate's ASN/geolocation is a hypothesis, not proof of operator identity.
5. Lab requirement: make the workload fail closed. For a workload isolated in a Linux network namespace, the first route must use the tunnel; after removing it, both request and route lookup must fail rather than select the physical uplink.

```
ip netns exec workload ip route get "$OWNED_TEST_IP" # expect: dev wg0
ip -n workload link set wg0 down
ip netns exec workload curl --fail --connect-timeout 3 \
--resolve "$OWNED_TEST_HOST:443:$OWNED_TEST_IP" "https://$OWNED_TEST_HOST/health"
ip netns exec workload ip route get "$OWNED_TEST_IP" # expect: unreachable
```

6. Repeat the test for DNS and IPv6 and at each relay boundary.
7. If any probe succeeds, record the actual interface/source address before repairing policy routing or the firewall — that observation is the attribution leak an investigator would see.

---

## 8. Redirector Tiers & Traffic Shaping

**When to use:** When the team server must not be exposed behind the public edge and the C2 must only answer operation-specific traffic.

```
implant/browser -> CDN or redirector -> relay -> team server
                    |
              request policy
      host + path + method + header + time
```

**Action steps**
1. Implement a strict request policy — host, path, method, header set, and time window — and reject or serve innocuous content for everything else.
2. Layer tiers: burning a public domain need not expose the team server.
3. Add a CDN for anycast capacity and a reputable outer domain; accept that the CDN account and edge logs become attribution points.
4. Expect clustering on TLS fingerprints, certificate histories, distinctive paths, header order, response sizes, redirect behavior, and origin allowlists.
5. Detection pivot to defeat: record reverse-proxy fields *before* normalization, compare SNI/Host/authority, inspect rare header combinations, cluster response bodies and TLS fingerprints, and search cloud/CDN audit logs for configuration overlap.
6. Red-team constraint: do not copy a real brand, and do not place credential collection behind an unrelated third party.

---

## 9. Domain Fronting & Domainless Fronting (T1090.004)

**When to use:** When the edge must look like allowed traffic to a specific front domain while the actual back-end differs.

Mechanics: TLS advertises an allowed front domain in SNI while the encrypted HTTP `Host` or HTTP/2 `:authority` requests a different back-end domain; a cooperating CDN routes on the inner value. In domainless variants, SNI may be empty and another routing field selects the destination.

Preconditions — this is not magic impersonation: it works only when the intermediary intentionally or accidentally permits the mismatch *and* knows how to route the inner name. Major providers have restricted cross-account fronting. Encrypted ClientHello (ECH) changes what an on-path observer can see but does not erase CDN, endpoint, or application records.

**Action steps**
1. Verify the intermediary's routing behavior before relying on the technique; do not assume cross-account fronting is permitted.
2. Detection points a defender will use:
   - endpoint process ancestry and destination not expected for that application;
   - SNI vs. HTTP authority mismatch where TLS inspection is lawful and available;
   - CDN logs showing one tenant/front routing to another authority/origin;
   - unusual long-lived or periodic sessions to a normally interactive service;
   - stable encrypted flow sizes and cadence across changing front domains.
3. Safe lab approach: simulate the routing mismatch on an owned reverse proxy; do not abuse a public CDN.

---

## 10. Dynamic Resolution: DDNS, DGA, Fast & Double Flux

**When to use:** When a logical service must be decoupled from fixed infrastructure so that takedowns or IP blocks do not sever it.

| Method | Mechanism |
|---|---|
| DDNS | Authenticated client updates a stable name after address change |
| DGA | Endpoint derives names from a seed (time, key, or mutable public content); operator arranges DNS for the active name |
| Fast flux | Name returns rapidly changing compromised/proxy addresses, low TTL |
| Double flux | Both service addresses and authoritative name-server addresses rotate |

**Action steps**
1. Pick DDNS for reliability with a single registrar kill-switch; DGA for resilience against registrar takedown; flux for capacity distribution across many compromised hosts.
2. Expect fast flux to be a load-distribution pattern, not merely "many DNS answers."
3. Stronger flux evidence requires combining: low TTL, high unique-address count, wide ASN/geo dispersion, short node lifetime, repeated application behavior, suspicious registration history.
4. Discount false positives: CDNs legitimately share several of those properties. Correlate DNS behavior with the originating process and subsequent connections.
5. Detect DGAs via lexical entropy, consonant/digit patterns, NXDOMAIN bursts, synchronized first-seen domains, and process context.
6. Do not rely on entropy alone — wordlist DGAs and generative models defeat simple rules. Prioritize fleet-wide temporal clustering and endpoint lineage.

---

## 11. Mutable Image Seed for a Wordlist DGA

**When to use:** When you want to rotate generated domain names without shipping a new client — useful for testing resolver/defender detection at scale, or for building a resilient lab C2 namespace on owned infrastructure.

Mechanism: the loader fetches a public Telegram channel page, reads the `src` of its `tgme_page_photo_image` element, downloads that profile image, and hashes its last 50 file bytes — not the decoded pixels. Four hash seeds select an adjective, noun, verb, and number. Changing the image changes the derived DNS name without shipping a new client.

**Action steps**
1. Reproduce the exact derivation chain:
   - fetch the channel page HTML;
   - extract `tgme_page_photo_image` → `src` attribute;
   - download that profile image **as raw bytes**;
   - hash the **last 50 file bytes** (not the decoded/re-encoded pixels);
   - derive four seeds → adjective, noun, verb, number.
2. Hash parameters (preconditions for identical output): 64-bit accumulator, multiplier `0x1000193`, separate seeds for each component.
3. Reproducibility rules: keep the exact downloaded image bytes and the same word-list order on both sides. Re-encoding the image or reordering a list produces different names.
4. Validate against a recovered client: same names from same image + same lists; changed names after image substitution.
5. Operationally, resolve the active name only for the current period and treat the seed image as a rotation trigger for the defender's resolver telemetry.

---

## 12. Preconditions & Hygiene Checklist

**When to use:** Before any deployment or exercise, and during teardown.

| Check | Requirement |
|---|---|
| Ownership | Every node/host/account is organization-owned; no open proxies, no consumer devices, no third-party proxyware |
| Separation | Distinct accounts, payment methods, credentials, and registrar details per tier |
| Logging | Ingress + auth logs, cert history, and short failed connections retained at every owned tier |
| Fail-closed | Removal of any relay causes request *and* route lookup to fail (§7) |
| Failover | ≥2 live exits; rotation of unhealthy nodes |
| Bypass paths | DNS, IPv6, application-direct sockets, and management traffic paths all closed |
| Correlation hygiene | No synchronized activity across hops, no reused SSH keys, no identifying account logins |
| Red-team ethics | No real-brand cloning, no credential collection via unrelated third parties |
| Teardown | Revoke sessions, tokens, certificates, DNS records, and API keys; rotate all credentials |
