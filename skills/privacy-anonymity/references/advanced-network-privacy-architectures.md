# Advanced Network Privacy Architectures — Field Playbook

## Architecture selection

**When to use:** picking a privacy architecture for an authorized engagement, collection task, or untrusted-content workflow.

| Pattern | Property gained | New trust/failure | Suitable use |
|---|---|---|---|
| Standard Tor Browser | Shared browser fingerprint + multi-relay path | Low latency permits correlation | General anonymous web browsing |
| Tor bridge + pluggable transport | Harder direct Tor blocking/classification | Bridge detectable; bridge learns source | Censored networks |
| Onion service | Hides service IP; no exit; authenticates onion identity | Onion key + server endpoint critical | Publishing, intake, admin portals |
| Independent ingress + egress relays | No single relay sees source and destination | Operator collusion; timing crosses both | High-performance supported apps |
| Oblivious HTTP | Source IP separated from encrypted stateless HTTP request | Needs app/relay/gateway support | Telemetry, queries, submissions |
| VPN-only workload namespace | Kernel-enforced absence of clear-network route | VPN sees both ends; host/root trusted | Authorized tools, fixed egress |
| Disposable remote browser | Destination isolated from local browser/endpoint | Provider sees activity + login identity | Untrusted sites/files, research |
| I2P internal service | Separate in/out overlay tunnels; no official exits | Smaller ecosystem; long-running peer behavior | Services native to I2P |
| Mixnet / async delivery | Delay, batching, cover traffic vs timing analysis | High latency; limited maturity | Non-interactive messages/tasks |

Priority rule: pick the least complex pattern that removes the specific observer you care about. Unique stacks, custom packet shapes, rare user agents, and fast-rotating infrastructure are themselves fingerprints.

## Split-knowledge relays

**When to use:** a narrow application where one operator must not learn both client identity and destination.

```
client identity/IP
|
ingress relay -- sees client, not clear request/destination
|
encrypted request
|
egress gateway -- sees request/destination, not client IP
|
target service
```

1. Define exactly which application messages are protected. Do not silently proxy arbitrary authenticated web sessions.
2. Use independently operated ingress and egress organizations: separate administration, credentials, logging, legal control.
3. Encrypt the application request to the gateway so the ingress cannot read it.
4. Strip client-derived forwarding headers, TLS identifiers, and stable per-user tokens at the appropriate layer.
5. Remove unique keys, cookies, or payload fields that let the gateway relink requests.
6. Aggregate, minimize, and expire logs on both sides; document collusion and compelled-disclosure risk.
7. Pad or batch only per a reviewed protocol. Homemade shaping creates a unique signature without stopping correlation.
8. Test with controlled canary requests; compare what client, ingress, gateway, and target each record.

Oblivious HTTP (OHTTP) specifics:
- Relay sees client plus encrypted gateway traffic; gateway decrypts the HTTP message but sees only the relay.
- Requires willing relay and gateway support (RFC 9458).
- Best for requests without cookies, authentication, or session state.
- Traffic analysis is explicitly outside its guarantees.
- For ordinary interactive browsing use Tor Browser; OHTTP protects one supported transaction, not a full browser identity.

## Enforce the route per workload

**When to use:** the VPN/tunnel must be the only egress for a tool or browser, and a host-route kill switch is insufficient (DHCP renewal, sleep/wake, IPv6 change, tunnel crash).

Preconditions: Linux; WireGuard; root; disposable host or local console for the first build.

1. Build on a disposable/local-console host — namespace mistakes can remove remote access.
2. Put the physical Ethernet/Wi-Fi interface and DHCP/supplicant into a physical namespace.
3. Create the WireGuard interface in that namespace so its encrypted UDP socket has physical-network access.
4. Move only the WireGuard interface into the workload namespace and make it the sole default route.
5. Give the workload a namespace-specific resolver reachable only through the tunnel. Handle IPv6 explicitly.
6. Run the browser/tool container in that namespace with no host networking, no privileged capability, no shared browser directory, no personal credential agent.
7. Stop the tunnel, then verify the workload cannot resolve or connect to a controlled IPv4 or IPv6 endpoint.
8. Test endpoint roaming, DHCP renewal, suspend/resume, and captive-portal handling outside the workload namespace.
9. Log the namespace/tunnel configuration hash and approved egress address for accountability.

Limit: route enforcement only. The VPN operator and engagement bastion still see traffic; a compromised host/root can inspect or alter namespaces.

## Tor bridges and pluggable transports

**When to use:** direct Tor connections are blocked or classified by the local observer.

| Transport | First-hop approach | Tradeoff |
|---|---|---|
| obfs4 | Traffic looks random; resists active probing | Known bridge address still blockable |
| Snowflake | Short-lived volunteer WebRTC proxies reach the bridge | Variable performance; broker/STUN/WebRTC patterns |
| WebTunnel | Bridge traffic inside HTTPS-like WebSocket tunnel | Needs reachable web front; still classifiable |

1. Start with Tor Browser direct connection; add a bridge only when blocking justifies it.
2. Obtain bridge lines/transports through Tor Project channels. Never download random transport binaries or public bridge lists from forums.
3. Use the least complex supported option that connects reliably; record why.
4. Keep Tor Browser otherwise standard. A bridge does not make custom extensions, account logins, or unusual settings safe.
5. Test reconnect and clock correctness.
6. Do not repeatedly cycle transports — a distinctive sequence to the same local observer is itself a signal.
7. Reassess when network policy changes; bridge use may be restricted locally.

Limits: transports add no anonymous layers after entry and do not defeat an observer capable of broader timing correlation.

## Onion services as a private rendezvous

**When to use:** an engagement intake portal, private repository, admin interface, or evidence drop that must not expose the origin IP or accept inbound public ports.

Preconditions: official Tor v3 onion-service setup (v2 instructions are obsolete); host/VM for the origin.

1. Run the application on a dedicated host/VM; bind to loopback or an isolated Unix socket.
2. Install Tor from the official repository; follow the official v3 setup.
3. Protect the onion service private key like a TLS/signing key. Back it up only if stable identity is required.
4. Add onion-service client authorization for a closed group; deliver credentials over an independently authenticated channel.
5. Prevent the origin from fetching third-party fonts, analytics, updates, or webhooks that reveal the public IP or operator account.
6. Keep authentication and authorization in the application — possession of the onion address is not access control.
7. Patch, rate-limit, and monitor without embedding third-party telemetry.
8. From a separate test context, confirm DNS, email, error pages, file metadata, and response headers disclose no origin.
9. List service, owner, purpose, and shutdown time in the ROE. Do not use it to conceal out-of-scope C2.

## Remote browser and disposable workspace

**When to use:** content or files from untrusted sites must not touch the local endpoint.

Preconditions: organization-controlled workspace tenant; approved egress path.

1. Use one org-controlled workspace per engagement.
2. Restrict downloads, uploads, and clipboard.
3. Disable personal identity providers (no personal SSO accounts).
4. Send the workspace's fixed egress through the approved bastion.
5. Export evidence, then expire the workspace.
6. Treat the provider console, IdP, and administrator as observers — the provider may collect portal, identity, policy, preference, and session-log data even after the browser instance is discarded.

## I2P and internal overlays

**When to use:** both endpoints are built for I2P. Not a drop-in replacement for public web browsing.

1. Use I2P only when both ends intentionally support it.
2. Isolate the long-lived router from personal applications.
3. Assume peers and local networks can observe I2P participation.
4. Do not raise hop counts or hand-tune peer selection without evidence — unusual settings reduce performance and anonymity set.
5. Avoid outproxies; they introduce a trust point.

## Correlation-resistant operations

**When to use:** any operation where the target or a passive observer could link activity across identities.

1. Prefer a common, supported client configuration over a unique build.
2. Separate identities at the endpoint — routing does not fix account, payment, recovery, or content reuse.
3. For non-interactive tasks, use a reviewed asynchronous protocol/mixnet instead of manual sleeps or fake traffic.
4. Never operate supposedly separate identities in a synchronized pattern from the same physical context.
5. Use a one-way export gate: untrusted content enters a disposable renderer; only reviewed, sanitized output leaves.
6. Keep clocks correct for protocol security; strip unnecessary precise timestamps from published artifacts.
7. Minimize session duration and stale infrastructure, but avoid rapid fast-flux rotation — conspicuous and damaging to accountability.

## Owned-substitute adversary techniques

**When to use:** an authorized exercise must reproduce observable behavior of real adversary tradecraft without involving uninvolved third parties.

1. Model residential/mobile exit churn with controlled relay pools, not markets of unclear consent.
2. Model open proxies, compromised routers, and botnets with owned VMs/routers.
3. Model stolen cloud accounts with a designated exercise tenant and synthetic victim identity.
4. Model domain fronting on an owned reverse proxy, not an unwilling CDN.
5. Model third-party Wi-Fi with two isolated lab-owned APs.
6. Treat custom encryption, multi-VPN chains, and identifier rotation as test hypotheses whose flow, account, and endpoint artifacts remain detectable.
7. Put every traffic-obfuscation attempt in the ROE as an explicit detection objective, backed by a controller-held attribution map and a stop/deconfliction mechanism.

## Verification matrix

**When to use:** before and during each engagement to prove the architecture did what the ROE claims.

| Test | Expected result | Failure means |
|---|---|---|
| Tunnel/bridge stopped | No direct IPv4/IPv6/DNS path from workload | Route enforcement incomplete |
| Target log inspected | Only planned egress/application identity appears | Header, route, or account leak |
| Ingress log inspected | Source present; clear target/request absent | Trust split failed at ingress |
| Egress log inspected | Relay/request present; source identity absent | Trust split failed at egress |
| Onion origin scanned externally | No reachable/linked public origin service | Origin leaked or dual-homed |
| Disposable session ended | Instance state gone; evidence retained separately | Persistence boundary failed |
| Controller lookup exercised | Activity maps promptly to engagement/operator | Accountability failed |
