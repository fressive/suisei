# Authorized Red-Team Infrastructure Field Playbook

Deployment baseline for a lawful engagement. The goal is controlled attribution: the target should not trivially learn the operator's home IP or personal accounts, while the engagement owner can identify the source, stop the operation, handle abuse reports, preserve evidence, and prove authorization. Privacy architecture never expands the authority granted by the rules of engagement (ROE).

## Egress pattern selection

**When to use:** picking the source of egress before any infrastructure is provisioned.

| Pattern | Best use | Target sees | Provider/local observer sees | Accountability |
|---|---|---|---|---|
| Client-provided VPN/jump host | Most assessments | Client address range | Client identity and operator access | Strongest |
| Red-team org bastion | Repeatable controlled egress | Org range | Hosting provider and organization | Strong |
| Engagement-specific VPS | Isolate clients/campaigns | VPS address | Host account, billing, control-plane, access logs | Strong if documented |
| Approved commercial VPN | Research/scanning allowed by provider and ROE | Shared/dedicated VPN egress | VPN account and source connection | Medium |
| Tor Browser | Web research needing destination unlinkability | Tor exit | Local network sees Tor/bridge | Poor fit for allowlist attribution |
| Client-approved on-site drop | Internal simulation | On-site device/address | Site network and remote tunnel provider | Strong if inventoried |
| Lawful guest Wi-Fi | Low-risk admin/research | Venue public IP or tunnel egress | Venue, ISP, VPN/Tor | Weak, physically observable |

For most engagements prefer client-provided or organization-controlled fixed egress over consumer anonymity services; defenders can allowlist, monitor, or deliberately not allowlist known source ranges per exercise design.

## ROE infrastructure annex

**When to use:** before deploying any infrastructure. Record every item below.

| Item | Value to record |
|---|---|
| Authority | Legal entities granting and receiving authorization |
| Scope | Exact targets and explicit exclusions |
| Time | Start/end times, time zone, permitted techniques |
| Sources | Source IPs, AS/provider names, domains, redirectors, mail infra, on-site device identifiers |
| Permitted classes | Phishing, C2, credential capture, wireless, physical, DoS, persistence, third-party services |
| Approvals | Client and provider approvals, pre-notification reference |
| Emergency | Stop phrase, 24/7 client + provider abuse contacts, max response time |
| Data | Collectable data classes, encryption, access, retention, deletion |
| Evidence | Logging requirements; who holds the public-infra → operator mapping |
| Teardown | Domain expiry, cert revocation, credential rotation, device recovery, final attestation |

Verify public IPs and domains are actually controlled by the authorizing party or explicitly in scope (NIST SP 800-115 requires confirming public target addresses are under the organization's purview before testing).

## Engagement-specific fast egress

**When to use:** standing up a repeatable, attributable egress for one engagement.

### Provisioning workflow

1. Create an engagement account/project under the red-team org with accurate billing and ownership details. Separate roles, API keys, budgets, and audit logs from other clients.
2. Review every provider policy. Cloud, VPS, CDN, domain, email, and VPN providers differ; e.g. AWS permits specified assessments but requires prior approval for hosted C2/covert simulations and prohibits listed activities.
3. Allocate fixed egress addresses and enter them in the ROE annex. Avoid rapid IP/resource cycling — it complicates incident response and may breach provider policy.
4. Harden management: key-only SSH or identity-aware management plane, phishing-resistant MFA, separate admin network, least privilege, patched images, no public admin ports, encrypted secret storage.
5. Build a full-tunnel path from operator endpoint to bastion. Route DNS and IPv6 deliberately; enforce firewall deny when the tunnel is down.
6. Restrict outbound destinations and ports to authorized scope where feasible. Rate-limit scanners; put irreversible/destructive techniques behind a separate approval gate.
7. Log for accountability, not surveillance: operator authentication, config changes, start/stop, source address, scoped destination, tool/job IDs. Avoid payload/credential capture unless the exercise requires it and the data plan protects it.
8. Validate via a controlled endpoint owned by the organization: observed IPv4/IPv6, DNS path, reverse DNS, clock, source-port behavior, failure/reconnect, provider abuse contact.
9. Share the attribution map securely with the exercise controller or agreed escrow contact. Do not publish to the target team if blind detection is part of the test.

### Architecture

```
dedicated operator context
|
fail-closed tunnel
|
engagement bastion / fixed egress ---- management + audit plane
|
scope allowlist / rate limits
|
authorized targets
```

A VPS is pseudonymous only to the destination. The host can hold contact, billing, identity, source-IP, API, device, location, and usage records; customer-visible AWS CloudTrail history alone can expose management activity. Cryptocurrency payment does not erase those records.

## Domains and certificates

**When to use:** registering engagement-scoped domains for redirectors, C2, or mail.

1. Use an engagement-specific registrar account owned by the organization.
2. Enable registrar lock, DNSSEC where supported, MFA/security keys, and auto-renew only for the approved period.
3. Apply registration privacy to reduce public exposure only — never to misrepresent registrant information. ICANN policy requires registrars to collect registration data even when public display is redacted or proxied.
4. Avoid names that unlawfully impersonate unrelated parties. Typosquat/lookalike domains require explicit client and provider approval.
5. Inventory DNS, certificates, CDN/redirector configuration, and third-party analytics that could leak operators or clients.
6. At teardown: remove records, revoke certificates/tokens, preserve agreed evidence, decide whether the domain is defensively retained.

## Authorized on-site drop nodes

**When to use:** placing a Raspberry Pi-class appliance on a client site. Requires explicit written authorization of the exact placement and behavior by the property/network owner and client.

1. Record device serial, MAC/private-MAC policy, photo, owner, exact approved location, power source, retrieval deadline, tamper contact.
2. Flash a minimal signed image: encrypted secrets, read-only or recoverable storage, host firewall, automatic security updates where practical, no default credentials.
3. Configure outbound-only communication to a named engagement endpoint. Never expose an unauthenticated listener.
4. Allowlist destinations and capabilities. Packet capture, credential collection, wireless impersonation, and lateral movement each need separate explicit authorization.
5. Use mutual authentication, short-lived keys, remote kill, health reporting, bandwidth limits.
6. Ensure loss or theft cannot reveal reusable credentials or client data.
7. Calendar the retrieval and secure wipe/decommission date; obtain a signed recovery record.

Never hide hardware at a café, hotel, shared office, neighbor's property, or public venue without written owner/operator permission.

## Guest networks and travel routers

**When to use:** an authorized scenario requires guest Wi-Fi.

1. Verify the SSID and acceptable-use policy with the venue/client.
2. Use an organization-owned travel router or low-trust bridge device to isolate the privileged workstation.
3. Complete captive portals outside the privileged workstation.
4. Start the approved tunnel before assessment traffic.
5. Confirm tethered devices actually traverse that tunnel.
6. Assume the venue can correlate radio association, portal use, physical presence, and camera/payment records.
7. Never bypass access control, clone another device, attack Wi-Fi, or leave equipment behind.

## Operational separation

**When to use:** every engagement, at every layer.

- One client/engagement per endpoint compartment, cloud project, secrets set, domain group, redirector set, and evidence store.
- No personal email, browser sync, phone number, cloud drive, SSH/GPG key, code-signing identity, or payment reimbursement outside approved organization systems.
- Do not reuse distinctive payload configuration, callback paths, certificates, or public repositories across clients unless the exercise design accepts fingerprinting.
- Give infrastructure a kill date and a budget alert; orphaned systems become risk to both client and Internet.
- Preserve enough internal attribution to investigate accidents. "No logs" is usually incompatible with professional evidence and safety obligations.

## Blind to defenders, attributable to the controller

**When to use:** the objective is to measure detection rather than test an allowlist; the target SOC stays blind but the operation stays accountable.

1. The exercise controller approves every public source, domain, certificate, and on-site device, and withholds the list from the SOC.
2. The controller stores the source → engagement/operator map in a separate encrypted vault with two-person emergency access.
3. Each operator job receives a signed manifest containing scope, time window, source compartment, and irreversible job ID. The target never sees the manifest during normal operation.
4. Bastion audit events are chained or sent append-only to controller storage so an operator cannot silently rewrite attribution after an incident.
5. A 24/7 provider-abuse contact holds a verification phrase/reference that confirms authorization without publicly disclosing the client.
6. Every path implements an out-of-band stop channel that does not depend on the assessment C2, target network, or a single operator's account.
7. Before live testing, send benign canaries from every source; confirm the controller can resolve and stop them within the ROE response time.
8. After the exercise, compare SOC telemetry with the controller ledger, disclose the source list, and explain missed or incorrect detections.

Do not add anti-forensics, log destruction, compromised relays, or false subscriber identities — they defeat accountable testing rather than improve it.

## Teardown checklist

**When to use:** at exercise close, verified by a second operator.

- [ ] Exercise controller confirms stop.
- [ ] C2, tunnels, redirectors, mail, VPN, and scheduled jobs disabled.
- [ ] On-site devices physically recovered and reconciled.
- [ ] Tokens, API keys, SSH keys, certificates, and captured credentials revoked/rotated.
- [ ] DNS and cloud resources removed or transferred for defensive retention.
- [ ] Client data returned, retained, or destroyed per contract.
- [ ] Required financial, audit, and authorization records retained encrypted and access-controlled.
- [ ] Provider abuse cases closed; client receives final source indicators.
- [ ] Second operator confirms no infrastructure remains active.
