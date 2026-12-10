# Capture-Resilient Authorized Field Nodes

Operational playbook for deploying a field node (Raspberry Pi, mini-PC, travel router, cellular appliance) inside an authorized engagement.

**Scope limit:** only equipment placed with the site owner's written authorization. Reachable network ≠ in scope. Never hide hardware in an unconsenting venue, bypass a captive portal, use another party's credentials, interfere with monitoring, or destroy evidence after discovery.

**Design objective:** stable, controlled access with minimal authority on the node. Not an untraceable implant.

> No dependable "leave no traces" setting exists. Radio association, DHCP/NAT, carrier, camera, purchase, device, provider, controller, and destination records can survive the device. The defensible posture is: strip personal/unrelated secrets, retain controller-side attribution, make capture cheap to contain.

---

## Trade-offs

| Pros | Cons |
|---|---|
| Realistic internal / target-adjacent vantage point | Physical placement is strong evidence |
| Stable high-speed testing | Loss exposes device credentials, network profiles, cached data |
| Validates NAC, egress, physical inventory, SOC coverage | Repeated control traffic is detectable |
| Survives operator address changes | Power, portals, radio changes impair reliability |
| Access revocable centrally | A broad tunnel becomes an uncontrolled pivot |

---

## Design invariants

Assume the finder can pull storage, inspect firmware, copy every software-held secret, observe later network behavior, and hand the device to the client or law enforcement. Full-disk encryption protects a powered-off device only under its stated threat model; a running unlocked node and keys released to memory are separate cases.

| Invariant | Practical consequence |
|---|---|
| No operator-to-node identity | Operator signs into the org gateway; node holds a different device identity |
| No personal workstation material | No personal SSH key, browser profile, email, password manager, phone pairing, cloud CLI cache |
| No controller master secret | One node cannot enroll another, change policy, or decrypt other engagements |
| Outbound-only, narrow | No management listener on the field network; node reaches only named rendezvous/update/time services |
| Short-lived, scoped authority | Each credential: one device, one audience, one service, one expiry, one revocation path |
| Minimal local data | Results stream to controller; caches encrypted, size/TTL bounded, non-authoritative |
| Controller accountability survives capture | Asset→engagement mapping, approvals, operator access, commands stored centrally, access-controlled |
| Loss stops work | Discovery or unexplained state change → stop, revoke, notify, preserve evidence |

---

## Reference architecture

```
operator workstation
  | phishing-resistant MFA; named user; no field-device key
  v
organization access gateway ----> immutable audit / alerting
  | per-engagement authorization
  v
rendezvous / broker
```

The gateway must know which named operator reached which named device. The field node needs only a device credential for the rendezvous. It never learns the operator's source address or authentication secret, and the operator never copies a private management key to it.

For a larger fleet, use a workload-identity system issuing short-lived X.509 SVIDs with automatic rotation. A private CA with automated per-device certificates satisfies the same properties for a small team; SPIRE is not required to satisfy the pattern.

**Preconditions:** gateway MFA enforcement, per-engagement authorization records, centralized immutable audit store.

---

## Step 1: Authorize and register the placement

**When to use:** before any hardware enters a client site or partner venue.

1. Record owner, site, exact allowed placement zone, allowed networks, assessment window, allowed destinations/actions, emergency contacts.
2. Record model, serial, storage serial, wired/wireless MACs, modem IMEI/eSIM/SIM ICCID, power supply, current photograph.
3. Assign a non-personal engagement identifier, e.g. `E2026-014-DROP03`. Do not encode a client name in hostnames or SSIDs.
4. Brief the exercise controller and the smallest necessary physical-security/SOC deconfliction group; define what "lost," "moved," and "discovered" mean for this test.
5. Pre-agree who may retrieve the device and how a finder reports it. Use a safety label that omits sensitive client detail but provides a controlled callback.
6. Set an automatic authorization expiry. Connectivity continuing past scope end must not extend permission.

---

## Step 2: Build a minimal recoverable image

**When to use:** image build and refresh, before deployment and after any incident.

**Preconditions:** vendor-documented checksum/signature channel; reproducible build manifest; hardware that genuinely supports the secure-boot claims you write down.

1. Use a supported OS image; verify signature/checksum via the vendor's documented channel; install security updates; keep a reproducible build manifest.
2. Prefer a read-only or immutable base with a small writable data partition where the software permits.
3. Remove default accounts, demo services, compilers, and packages not needed for the authorized workload.
4. Disable local GUI, Bluetooth, discovery protocols, file sharing, Wi-Fi P2P, and inbound administration unless the exercise explicitly requires one.
5. Enable secure boot and measured boot / TPM-backed key release only where hardware supports them. Do not claim PC-class measured boot for a Raspberry Pi configuration without validating the exact model.
6. Encrypt local writable state; configure a strict maximum size and retention time. Encryption is delay/containment, not proof that a running node reveals nothing.
7. Send important logs off-device. Bound local journals to prevent storage exhaustion. Do **not** configure log wiping or anti-forensic deletion.
8. Store image manifest, package versions, configuration hash, and recovery instructions at the controller.
9. Reimage a spare from the manifest and run the same health test. A design only its builder can recover is not field-ready.

---

## Step 3: Issue identities with one-way trust

**When to use:** enrollment and key rotation.

1. Create three distinct identities:
   - **device identity** — accepted only by the rendezvous, for this device;
   - **operator identity** — accepted by the organization gateway, protected with phishing-resistant MFA;
   - **controller/deployment identity** — signs approved jobs and configuration; held outside both operator and field node.
2. Give the node only the public key needed to verify signed jobs. Never the signing key.
3. Ensure a captured device credential authenticates to nothing else: cloud consoles, source repos, payment accounts, other nodes, client production.
4. Use short certificate lifetimes where automatic renewal is dependable.
5. When a long-lived WireGuard key is operationally necessary, treat the public key as the revocation handle; constrain with peer-specific tunnel address, firewall policy, and broker authorization.
6. Maintain and test a controller action that removes that peer immediately.

---

## Step 4: Stable outbound rendezvous

**When to use:** default management transport for the node. Ordinary WireGuard networking, not a covert reverse shell.

**Preconditions:** organization-owned endpoints only; documented (non-real) addresses below are placeholders — replace only with org-owned hosts. Node has outbound-only egress to UDP 51820.

**At the organization rendezvous** — assign `10.77.0.1/32`; the field node gets `10.77.0.20/32`. The gateway peer entry accepts only the node's single address:

```
# rendezvous: /etc/wireguard/wg-field.conf (relevant peer only)
[Peer]
PublicKey =
AllowedIPs = 10.77.0.20/32
```

**At the field node** — outbound to the rendezvous, NAT mapping retained only when required:

```
# field node: /etc/wireguard/wg-field.conf
[Interface]
Address = 10.77.0.20/32
PrivateKey =

[Peer]
PublicKey =
Endpoint = vpn.redteam.example:51820
AllowedIPs = 10.77.0.1/32
PersistentKeepalive = 25
```

`AllowedIPs = 10.77.0.1/32` deliberately makes this a management path, not a default-route pivot. WireGuard documents 25 seconds as a sensible keepalive across many NAT/firewall implementations when persistence is needed; leave it disabled when it is not needed.

Controls outside WireGuard:

1. Resolve `vpn.redteam.example` through the approved bootstrap DNS path; pin the expected organization endpoint in deployment records.
2. On the node, allow outbound DHCP/RA, required DNS/NTP, the rendezvous endpoint, and the minimum approved update path. Deny unsolicited inbound traffic on every uplink.
3. On the rendezvous, allow `10.77.0.20` to reach only the broker/health service required for the exercise. Do not forward it generally into a client network.
4. Put interactive operator access behind the organization gateway. Avoid exposing SSH from the node across the tunnel if a signed pull-job interface satisfies the assessment.
5. Configure the service manager to start the tunnel after networking, restart on failure with bounded backoff, and alert after repeated failure. A restart loop must not overwhelm the venue or hide the underlying fault.
6. Verify the peer's latest handshake, but do not treat "handshake exists" as proof the device is uncompromised.

**Alternatives:** TURN provides relay-only reachability for a purpose-built WebRTC control plane, and a message queue tolerates intermittent service. TURN gives the client a public relay address behind NAT and its server remains an observer. Choose one control architecture rather than stacking tunnels without a stated observer or reliability benefit.

---

## Step 5: Uplink stability without personal links

**When to use:** venue connectivity design.

**Preference order:** (1) client-provided wired or dedicated test VLAN; (2) owner-approved enterprise/guest Wi-Fi profile; (3) organization-contracted cellular/private APN fallback.

**Never seed with:** personal phone hotspot, home SSID, personal eSIM, personal Apple/Google account, or a Wi-Fi profile exported from a daily laptop. Those are the artifacts a capture will join.

Per approved uplink:

1. Record SSID/BSSID or switch/VLAN and expected captive-portal behavior.
2. Set deterministic priority and a health check to an owned endpoint.
3. Make failover change only the underlay; device and operator identities remain at the broker.
4. Ensure DNS, IPv6, and application traffic do not bypass the rendezvous during transition.
5. Alert on unknown SSID/BSSID, SIM change, new default gateway, public-IP/ASN change, or simultaneous uplinks.
6. Test before deployment: power loss, DHCP renewal, AP restart, public-IP change, 24-hour idle, tunnel loss, and primary → secondary → primary recovery.

Private MAC addressing can reduce casual cross-network tracking, but a stable per-network MAC is often required for authorized NAC. Record what the chosen OS actually does; do not rotate around an owner's access control.

---

## Step 6: Constrain work and data

**When to use:** defining the job interface between controller and node.

A safe field node does not accept arbitrary shell text from a mailbox. Define signed job types such as `health`, `fetch-owned-url`, `capture-approved-interface-for-60s`, or another action explicitly named in the rules of engagement.

1. Validate destination, duration, rate, output size, and scope again on the node.
2. Give every job a unique ID, device audience, issue time, expiry, scope reference, and maximum output.
3. Sign it with the controller/deployment identity.
4. Reject unknown fields, expired or replayed jobs, and jobs addressed to another device.
5. Stream results to an owned collector; encrypt and TTL any unavoidable local spool.
6. Log accepted/rejected job ID and result hash at the controller. Do not put sensitive command parameters in a public monitoring channel.
7. Stop processing when authorization expires, identity rotation fails, or the controller marks the device quarantined.

---

## Off-device state collection

**When to use:** continuous controller-side telemetry.

Send a signed, low-volume health record at a randomized but bounded operational interval. Include only what the controller needs:

- device ID, boot ID/counter, monotonic uptime;
- configuration/image hash and software version;
- device-certificate serial and renewal state;
- uplink class, interface, BSSID or switch context as authorized, default-gateway hash, public IP/ASN as observed by an owned service;
- tunnel handshake age, packet counters, queue depth;
- enclosure switch or hardware-tamper state, if the owner approved the sensor;
- disk pressure, temperature, clock-offset estimate, last successful job ID;
- sequence number and signature to expose replay or gaps.

Store gateway authentication, policy decisions, operator access, job submission, result hashes, provider audit events, and alerts centrally. Centralize logs, protect them from deletion, baseline normal activity, and designate incident-response contacts.

---

## Discovery / compromise indicators

| Signal | Possible explanations | Controller action |
|---|---|---|
| Heartbeat absent | Power/network failure, portal change, damage, deliberate blocking, removal | Corroborate provider/site state; do not reconnect from an unapproved path |
| Boot counter changed unexpectedly | Power cut, crash, removal, maintenance | Quarantine jobs; compare time and site events |
| Config/image hash changed | Update error, storage fault, tampering | Stop work; revoke if not a controller-approved release |
| New uplink/BSSID/gateway/ASN | AP replacement, roaming, moved device, interception | Compare approved inventory; quarantine unexplained transition |
| Repeated rejected job/signature | Corruption, replay, unauthorized controller | Stop processing; investigate gateway/controller logs |
| Device credential used twice or from incompatible paths | Cloned key, snapshot reuse, network transition | Revoke immediately; retain both session records |
| Unexpected local login, interface, process, or privilege event | Maintenance or compromise | Isolate via broker policy; preserve evidence |
| Enclosure switch/state transition | Service, movement, discovery | Notify the named site contact; no destructive action |
| Provider abuse notice / account query / SOC alert | Detection, misconfiguration, out-of-scope traffic | Stop activity; invoke deconfliction/incident process |
| Sentinel credential touched | Someone read a no-privilege decoy secret unique to this node | Revoke real device identity; preserve alert trail |

**Sentinel credential:** grants no access, calls only an organization-owned alert service, and is disclosed in the rules of engagement. A tripwire for unauthorized reading — not a beacon for tracking whoever found the equipment.

Monitoring reports observed state change. It cannot reliably prove "investigators found the device," and surveilling responders or probing their systems would exceed an authorized assessment.

---

## Alert thresholds

Use stateful rules, not one dramatic "caught" alarm.

| Level | Trigger |
|---|---|
| Warning | One missed interval, normal address change, queue growth |
| Degraded | Three consecutive misses, renewal delay, primary-uplink loss, repeated restart |
| Quarantine | Unapproved hash/boot/uplink change, duplicate credential, sentinel use, unexpected privileged event |
| Confirmed discovery/loss | Site/controller report, physical inventory mismatch, device recovered by an unplanned party, validated provider/SOC escalation |

Test alert delivery through a channel independent of the field node. Avoid sensitive client/device detail in personal messaging or consumer push accounts.

---

## Suspected discovery or capture runbook

1. **Stop** — suspend new jobs and operator sessions. Do not send a "check if watched" probe.
2. **Quarantine** — broker denies the device identity and its routes; retain existing logs.
3. **Revoke** — revoke device certificate/key, queue token, update credential, any single-purpose service token. Suspend the organization SIM when physical loss is plausible.
4. **Preserve** — snapshot controller, gateway, provider, and alert records; record trusted time, who acted, last known configuration. Do **not** clear or remotely wipe the node.
5. **Notify** — contact the exercise controller, client incident contact, and legal/privacy contacts defined in the authorization. If a third party found it, use the pre-agreed recovery process.
6. **Assess** — assume every secret and cached result on the node is exposed. Enumerate exactly what each secret could reach and whether it was used after the suspicious event.
7. **Contain downstream** — rotate affected service credentials, invalidate pending jobs, inspect owned target/provider logs for unexpected behavior.
8. **Recover safely** — retrieve only through an authorized person; photograph/package it, record custody, acquire forensic evidence as the client directs.
9. **Resume with a new identity** — never silently re-enable the captured credential. Rebuild from the known manifest, fix the control failure, obtain explicit approval.

Preserve first so the client can determine what happened and choose the appropriate response.

---

## Capture drill before deployment

**When to use:** release gate before the node leaves the lab.

Hand an unlocked test unit (or a copy of its storage) to a separate reviewer and have them enumerate:

- device / site / engagement identifiers;
- operator names, personal accounts, home/workstation networks, recovery contacts;
- controller/broker destinations and credentials;
- client network profiles and cached results;
- other devices or projects reachable with each secret;
- value or payment credentials;
- what the controller can revoke, and how quickly;
- which activity remains attributable from central logs.

**Pass criteria:** zero personal accounts or workstation keys; zero cross-engagement or enrollment authority; no payment credential; bounded encrypted cache; one documented device-revocation action; complete controller-side accountability. Any unexpected personal link or lateral capability is a release blocker.

---

## Closeout

1. Stop jobs; disable the broker route at scope end.
2. Retrieve and reconcile the exact inventory; report anything missing.
3. Preserve logs/results and, if required, a forensic image per the engagement retention plan.
4. Revoke device, SIM, queue, update, and service identities even when the hardware was recovered.
5. Only after preservation/acceptance, sanitize or destroy media with the owner's approved data-disposal process; record completion. This is lifecycle management, not concealment.
6. Remove venue NAC/DHCP reservations, broker routes, DNS, cloud roles, alert rules, and temporary contacts.
7. Document observed detection, missed telemetry, time to quarantine, and every artifact that capture exposed.
