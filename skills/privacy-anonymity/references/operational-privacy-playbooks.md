# Operational Privacy Field Playbook

A field-oriented rewrite of the operational privacy material. Treat each playbook as a starting control set, not a guarantee: re-run the threat model whenever a new observer, account, device, location, payment rail, file, or counterparty enters the workflow.

---

## Threat Model and Preflight

**When to use:** Before any activity whose linkage to a civil identity would cause harm, and again whenever the set of observers, assets, or counterparties changes.

| Field | What to record |
|---|---|
| Objective | Legitimate goal in one sentence |
| Must-stay-private | Which party must not learn what |
| Identities | Accounts, aliases, IDs, handles |
| Devices | Endpoints, phones, keys, VMs |
| Networks | Egress, VPN, DNS, IPv6, cellular |
| Payment rails | Cards, wallets, bank, crypto |
| Counterparties | Platforms, merchants, hosts, providers |
| Locations | Physical places, venues, jurisdictions |
| Strongest observer | Most capable likely adversary |
| Consequence of failure | Legal, financial, physical, career |

1. Write the objective and name the observer for each piece of data. "Private from family," "private from the platform," and "private from a capable investigator" require different controls.
2. Inventory every identity, device, network, account, payment rail, counterparty, physical location, and data store the activity touches.
3. Identify the strongest likely observer and the consequence of failure (loss of anonymity, legal exposure, physical risk, asset loss).
4. Confirm written authorization, applicable law, provider terms, and organizational policy. Record the authorizer and date.
5. Decide what must remain internally attributable for safety, incident response, accounting, and audit — and who holds that mapping.
6. Select the smallest workable compartment. Write its recovery path and shutdown path before first use.
7. Test the compartment against a controlled service. Check the following leak surfaces from outside the compartment:

```bash
curl -4 -s https://ifconfig.me        # IPv4 egress
curl -6 -s https://ifconfig.me        # IPv6 egress (must fail if you claim v4-only)
dig +short myip.opendns.com @resolver1.opendns.com
dig +short whoami.cloudflare @1.1.1.1
whois "$(curl -s https://ifconfig.me)"
```

8. Also verify: browser identity (sync off, cookies cleared), document metadata, payment statement descriptor, and notification preview leakage.

---

## Everyday Privacy Baseline

**When to use:** Baseline hardening for routine personal and work computing; applies before any compartmentalized work begins.

1. Hardening the endpoint:
   - Maintained OS, automatic updates, full-disk encryption, screen lock, secure boot where available.

```bash
# Linux
sudo systemctl enable --now fstrim.timer
lsblk -f                        # confirm LUKS/crypt on root
sudo ufw default deny incoming
sudo ufw default deny outgoing
sudo ufw allow 22/tcp           # add only required egress rules
sudo ufw enable

# macOS
fdesetup status                 # FileVault
csrutil status                  # SIP
```

   - Verify remote wipe and remote lock are enabled and that a recovery contact is outside the compartment.
2. Secrets first: password manager, separate recovery email, phishing-resistant MFA (hardware key preferred over TOTP).

```bash
passctl --list                  # or: keepassxc-cli
ykman list devices              # hardware key inventory
```

3. Inventory and reduce app permissions: location history, contacts, camera/mic, advertising IDs, cloud sync, third-party account linking. Revoke unused OAuth grants in the identity provider's security page.
4. Browser: mainstream browser, minimal extensions, tracking protection, HTTPS-only, separate profiles for work / personal / high-risk.

```bash
# audit browser extensions and content-script reach quickly
ls ~/.mozilla/firefox/*/extensions 2>/dev/null
```

5. Use relay aliases or distinct addresses per relationship. Do not supply a personal phone number when a relay or alias works.
6. Use end-to-end encrypted messaging for content. Assume participants, timestamps, group membership, and endpoints remain metadata.
7. Strip metadata deliberately, then inspect the exported copy rather than the original.

```bash
exiftool -all= photo.jpg
exiftool out.pdf                       # confirm removal
qpdf --qdf --object-streams=disable in.pdf out.pdf
pdfinfo out.pdf
strings out.pdf | grep -iE 'author|creator|printer|company'
```

8. Payment compartmentalization: virtual cards or wallet tokens. They separate credentials; they are not anonymous.
9. Back up encrypted recovery material and test restoration end to end.

```bash
age -p -o recovery.age secret.txt
age -d -o restored.txt recovery.age
sha256sum restored.txt
```

---

## Pseudonymous Publication

**When to use:** Publishing content where casual readers or platform moderation should not trivially link it to a civil identity. Does not defeat a capable targeted investigation.

**Prerequisite:** Tor Browser or an equivalent compartment from the baseline section; a payment method that exposes only what is necessary.

1. Fix the threat model. Decide which of these are in scope: the platform, hosting provider, readers, contacts, local network, payment provider, legal process.
2. Build a dedicated endpoint/account context from a clean baseline. Disable personal browser sync, cloud documents, contact upload, notification previews, and OS account sign-in.
3. Create the pseudonymous account from inside the chosen network compartment. Do not reuse usernames, avatars, recovery channels, boilerplate, or a personal identity-provider login.
4. Prefer Tor Browser when destination unlinkability outranks speed. Do not add extensions, resize the window, or open downloaded documents while online in an ordinary desktop session.
5. Draft with a process that embeds no personal template names, revision authors, printer paths, GPS/EXIF, thumbnails, or hidden layers. Export a copy, then inspect it.

```bash
exiftool -all= draft.docx
unzip -l draft.docx | grep -iE 'author|comments|custom'
strings draft.docx | grep -iE '/home/|C:\\\\Users|Printer'
```

6. Scan content for self-identifying facts: unique dates, workplace detail, local weather or time zone, personal reflections, background audio, linguistic habits, and reused text from prior publications.
7. Set up a separate reply channel. Treat every direct contact, attachment, and link as a correlation or phishing attempt.
8. If money is involved, use the lawful method disclosing the minimum. Assume the platform and regulated intermediary may know the payee even when readers do not.
9. Publish, then open the public result from a different clean context and record what the platform added or transformed (canonical URL, EXIF stripping, image re-encoding, timestamp).
10. Keep a cadence only if it does not form a stable behavioral fingerprint. Retire the compartment rather than silently repurposing it.

Escalate to an experienced digital-security organization for serious journalism, activism, domestic abuse, or state-level risk. Static checklists cannot model local law or a live adversary.

---

## Authorized Red-Team Engagement

**When to use:** Client-authorized testing where operator identity and home network must stay out of target telemetry, while retaining authorization, control, and incident response.

### Before the start window

**Prerequisite:** Signed rules of engagement with an emergency stop and third-party/provider permissions; named exercise controller.

1. Finalize the ROE infrastructure annex: targets, exclusions, source ranges, dates, emergency stop, third-party and provider permissions.
2. Allocate dedicated infrastructure: operator profile or VM, engagement secrets, evidence store, cloud project, domains, budget.

```bash
# Operator profile isolation
sudo useradd -m -s /bin/bash ops-engagement
sudo passwd ops-engagement
```

3. Prefer client-provided egress or an organization-controlled fixed bastion. Test full-tunnel IPv4/IPv6/DNS and fail-closed behavior.

```bash
curl -4 -s https://ifconfig.me; curl -6 -s https://ifconfig.me
dig +short example.com
systemctl is-active nftables || sudo systemctl enable --now nftables
sudo nft list ruleset
```

4. Store the operator → public infrastructure mapping with the exercise controller or the agreed escrow contact, not locally.
5. Set rate limits, destination allowlists, and separate approval gates for destructive, wireless, physical, phishing, or credential-collection actions.
6. Use an organization-controlled payment rail and record approvals internally.

### During the engagement

1. Start from the approved endpoint and tunnel. Verify observed egress before any assessment traffic.
2. Keep personal accounts, devices, phone numbers, repositories, SSH/GPG keys, and cloud sync out of the compartment.

```bash
ls -la ~/.ssh ~/.gnupg 2>/dev/null      # expect empty or engagement-only material
ssh -F /etc/ssh/ssh_config engagement-bastion
```

3. Log operator, job, start/stop, source, scoped destination, and configuration change — without collecting client content.
4. Stop immediately on: scope ambiguity, unexpected third-party systems, provider abuse notification, safety impact, lost equipment, or loss of controller contact. Trigger the emergency stop, not improvisation.
5. Never improvise with a neighbor's Wi-Fi, stolen credentials, an unapproved SIM or account, or hardware hidden at a venue.

### End of engagement

1. Stop jobs and C2; recover approved drop devices; revoke tokens, credentials, and certificates.

```bash
docker ps -a
kubectl config get-contexts
aws iam list-access-keys --query 'AccessKeyMetadata[].[AccessKeyId,Status]'
```

2. Reconcile infrastructure, domains, source addresses, expenses, data, and provider cases against the inventory.
3. Return, delete, or retain client data per contract; preserve the minimum audit evidence; have a second operator verify shutdown.

---

## Lawful Private Purchase or Donation

**When to use:** Buying or donating where the merchant or public should not learn the buyer's identity, while meeting issuer, accounting, tax, and sanctions obligations.

1. List who must not learn what: public audience, merchant, payment intermediary, employer/family delegate, delivery service, or blockchain observer.
2. Check local rules, the recipient/counterparty, provider terms, cash limits, and recordkeeping duties.
3. Choose the rail:

| Rail | Use when | Residual exposure |
|---|---|---|
| Cash | Accepted lawful local payment | Merchant, cameras, site staff |
| Regulated virtual / merchant-specific card | Online, want credential separation | Issuer, processor, merchant, statement descriptor |
| Cryptocurrency | Only after analyzing acquisition, ledger, wallet backend, network, counterparty, later spend | Full graph analysis; wallet backend; exchange KYC |

4. Use truthful required details; omit only optional loyalty or marketing fields. Never use another person's identity/address, and never split a transaction to dodge a threshold.
5. Separate the merchant browser/account context; avoid social login, loyalty enrollment, and personal recovery channels.
6. Confirm what appears on statements, receipts, notifications, shipping labels, and public donor lists.
7. Store required receipt/tax/authorization evidence encrypted; revoke disposable payment credentials after the refund window.

```bash
age -p -o receipts-2025Q1.age receipts/
age -d receipts-2025Q1.age | head
```

---

## Travel and Untrusted Networks

**When to use:** Any travel or use of networks the user does not administer. Goal is protecting data and accounts — not concealing unauthorized activity.

**Prerequisite:** Devices updated, credentials and offline maps downloaded before departure.

1. Minimize stored data; enable full-disk encryption and strong unlock; plan remote recovery; use powered-off border/physical-risk procedures consistent with legal advice.
2. Verify the venue SSID and captive portal before joining. Prefer a personal hotspot when appropriate, remembering cellular subscriber and location records.
3. Use the full/forced approved VPN for organizational data. Confirm tethered devices share the tunnel and that IPv6/DNS do not leak.

```bash
curl -4 -s https://ifconfig.me
curl -6 -s https://ifconfig.me      # expect failure if v4-only policy
dig +short example.com
```

4. Use a travel router for client isolation and repeatable policy, not as an anonymity guarantee.
5. Treat these as separate threats: public USB charging, borrowed computers, public printers, shared meeting-room systems.
6. Assume physical presence, radio identifiers, portal logins, cameras, and payment/location records can correlate the visit.

---

## Failure and Exposure Response

**When to use:** A compartment leaks, is linked, or may be linked.

1. Stop the activity if continuation increases harm. Use the engagement emergency stop where one exists.
2. Preserve necessary evidence without spreading sensitive data. Record exact time, observed indicator, and affected assets.

```bash
date -u +%FT%TZ
mkdir -p evidence/$(date -u +%Y%m%dT%H%M%SZ)
sha256sum evidence/* > evidence/SHA256SUMS
```

3. Notify the appropriate owner, controller, or security contact. Do not hide an incident to preserve a privacy narrative.
4. Revoke sessions, tokens, payment credentials, and infrastructure access; rotate secrets from a known-clean endpoint.

```bash
# revoke then rotate, from a clean machine
kubectl auth can-i --list
aws sts get-caller-identity
gh auth logout && gh auth login
```

5. Determine which edge linked: endpoint, account recovery, network, payment, metadata, content, behavior, counterparty, or physical presence.
6. Treat the entire affected compartment as burned. Changing only the username or exit IP is not remediation.
7. Meet breach, provider, client, financial, and legal notification deadlines.
8. Rebuild only after changing the process that caused the link; document the new control and test it.

---

## Periodic Audit

**When to use:** On a fixed schedule, and after any change in observers, accounts, or rails.

| Item | Check | Evidence |
|---|---|---|
| Threat model & legal assumptions | Dated review with owner sign-off | Review record |
| Device/account/alias inventory | No duplicates, no personal strays in compartments | Inventory file |
| Domain & network paths | Routes match policy | Route export |
| Payment credentials | Not expired, no cross-compartment use | Card list |
| Recovery paths | Do not cross compartments unexpectedly | Recovery test log |
| Tunnel/DNS/IPv6/fail-closed | Full-tunnel verified, IPv6 leak test | Command output |
| Public files & profiles | Metadata and content reuse scan | Scan output |
| Wallet nodes / crypto assumptions | Backend and protocol behavior current | Notes |
| Logs & receipts | Minimal, encrypted, access-controlled, within retention | Retention policy |
| Retired compartments | Fully decommissioned, not reused | Retirement checklist |

1. Run the verification set:

```bash
curl -4 -s https://ifconfig.me; curl -6 -s https://ifconfig.me
exiftool -all= published-file.pdf
ls -la ~/.ssh ~/.gnupg
```

2. Confirm every old compartment and engagement infrastructure item is retired: tokens revoked, domains parked or dropped, credentials destroyed, evidence store purged per retention.
3. Record the audit date, findings, and remediation owner.
