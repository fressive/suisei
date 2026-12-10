# Privacy Threat Modeling & Identity Separation — Field Playbook

Anonymity failures rarely come from broken crypto. They come from **linkage**: one identifier, timing pattern, device, account, payment instrument, file, or habit connecting two contexts that must stay separate.

---

## Build a privacy threat model

**When to use:** Before any engagement, investigation, or account creation that must not be attributable to your person, your employer, or your client.

1. Enumerate the six planning axes (EFF base): what must be protected, from whom, impact of failure, likelihood of failure, effort available, allies who can assist.
2. Convert each axis into a row of the operational table below. One row per asset/action.
3. Identify the *correlation route* — the specific artifact that joins two contexts.
4. Pick one control per row, then name the residual risk the control does **not** remove.
5. Re-review the table whenever location, provider, device, counterpart, or consequences change.

| Asset/action | Observer | Observable data | Correlation route | Control | Residual risk |
|---|---|---|---|---|---|
| Researching a client | ISP | Destination/timing metadata | Home subscriber record | Tor Browser | Tor use visible to client; end-to-end correlation |
| Pseudonymous account | Platform | IP, browser, recovery data | Reused phone/email/photo | Dedicated context + alias | Writing/social-graph correlation |
| Online purchase | Merchant | Account, delivery, tokenized card | Address + account history | Guest checkout, minimal fields, virtual card | Issuer and carrier retain records |
| Red-team traffic | Target/client | Source IP + behavior | Provider/engagement records | Dedicated authorized egress | Deliberately attributable under escalation |

---

## Draw the linkability graph

**When to use:** Whenever a new identifier, account, device, or payment method enters an existing context — before you use it, not after.

1. Treat each identity as an isolated node.
2. Add an edge for **every** shared attribute. An edge is not automatically fatal, but it names the observer who can make the connection.

| Edge class | Examples |
|---|---|
| Contact | Email or recovery address; phone number; contact-book upload |
| Persona | Username, avatar, photo, bio, writing/code style |
| Credential | Password, passkey-sync account, recovery question |
| Device | Hardware, advertising ID, browser profile, cookies, fonts, extensions |
| Network | IP address, time zone, language, schedule, simultaneous-online status |
| Financial | Bank card, exchange account, wallet cluster, shipping address, loyalty program |
| Document | Author fields, EXIF GPS, printer marks, cloud-share owner |
| Social | Colleague, group membership, social graph |

3. Re-verify the graph at compartment teardown and before each new channel touches an old one.

> Phone numbers, email addresses, and reused photographs are the most commonly abused linkers of unrelated profiles. Treat them as high-value edges and remove or consciously accept them.

---

## Create a compartment step by step

**When to use:** Before the first action in a new client engagement, research context, or pseudonymous identity.

1. **Name the context and prohibited links.** Example: `client-red-2026`. Write down explicitly what is forbidden — personal email, home browser profiles, personal payment methods, unrelated clients.
2. **Choose the isolation boundary**, in increasing strength: separate browser profile → separate OS account → separate VM/qube → dedicated device. A separate tab or private window is **not** a boundary.
3. **Create fresh identifiers inside that boundary.** Context-specific email/alias, username, password-manager vault or collection, authentication keys. Do not add a personal recovery channel if unlinkability from the provider matters.
4. **Choose one network policy.** Client VPN, engagement VPS, trusted VPN, or Tor — one, enforced fail-closed where the platform allows.
5. **Choose a payment policy** that matches the observer model. A virtual card can hide the PAN from a merchant while still identifying the customer to the issuer.
6. **Set data-transfer rules.** Prefer narrow, deliberate transfers. Treat clipboard, shared folders, USB, cloud sync, printers, and screenshots as bridges.
7. **Record creation and teardown dates.** Define what evidence must be retained for contract/tax/compliance and what transient data expires.
8. **Test for links before use.** Inspect account settings, recovery fields, public profile, IP/DNS path, browser state, file metadata, and provider dashboards.

> A privacy compartment is data minimization and separation — not identity fraud and not a way around customer due diligence. Where a service or law requires accurate identification, supply accurate information.

---

## Endpoint and account baseline

**When to use:** At compartment setup, before the first sensitive login, and after any device change or rebuild.

1. Use supported hardware; install OS, browser, wallet, and firmware updates promptly.
2. Enable full-disk encryption and set a strong device passcode. Encryption at rest protects a powered-off device lost or seized; it does not protect against malware or an unlocked session reading plaintext.
3. Generate unique, random passwords in a password manager. Never reuse across contexts.
4. Prefer phishing-resistant authentication (WebAuthn/passkeys, hardware security keys) where the threat model tolerates their recovery/sync model. Manually entered OTPs are **not** phishing-resistant — an impostor can relay them in real time.
5. Store recovery codes offline, physically separated from the endpoint. Audit whether a synced passkey account silently joins two identities that should stay apart.
6. Disable unnecessary permissions: location, contacts, microphone, camera, Bluetooth, advertising ID, background execution.
7. Do not mix personal cloud sync, browser sync, password-manager accounts, or app stores into a high-separation context.

---

## Browser privacy and fingerprinting

**When to use:** When selecting a browser profile for a compartment, or when an adversary models you by browser fingerprint.

1. Treat fingerprinting as a correlation channel, not a solvable problem. Clearing cookies or changing IP does not defeat it; the W3C holds that eliminating it with widely deployed means is implausible. Assume a stable pseudonym exists.
2. For **ordinary privacy**: use a maintained browser with HTTPS-only mode and strong tracking protection; block third-party tracking; partition state where supported; use separate profiles for genuinely separate contexts; disable unneeded permissions; clear site data on a fixed schedule.
3. Do not log into identity-rich accounts while conducting unrelated sensitive research.
4. For **web anonymity**, use Tor Browser in its standard configuration. Do not proxy a normal browser through Tor — ordinary browsers leak via DNS/WebRTC, persistent state, fonts, plugins, and fingerprint divergence.
5. Keep the Tor profile pristine: no extra extensions, no unusual window sizes, no custom fonts, no preference changes that make the browser stand out.

---

## Communications and metadata

**When to use:** When setting up contact with a client, source, target contact, or team member; when exchanging sensitive material.

1. Assume metadata matters as much as content. Sender, recipient, time, location, and routing survive even with encrypted bodies.
2. Prefer end-to-end-encrypted tools with minimized server-side metadata and open protocols/clients.
3. Verify sensitive contacts over an **independent** channel or in person. Signal safety numbers are built for this check:
   ```bash
   # Compare the safety number shown on both devices out of band before trusting the identity
   ```
4. Use Signal usernames for contact initiation without sharing a phone number, but remember a phone number is still required to register — set phone-number visibility/discoverability deliberately.
5. Use disappearing messages to reduce retained copies; recipients can still photograph, copy, forward, or archive.
6. Treat email as exposing routing metadata. Privacy-focused providers cannot deliver true E2EE to ordinary mail clients — cross-provider mail is TLS-protected and readable by the receiving provider. Use a compatible E2EE method on both ends or accept the exposure.
7. Keep address books separate; never upload personal contacts to a pseudonymous account.

---

## Files, photos, and authorship

**When to use:** Before publishing, sharing, or uploading any document, image, archive, or dataset.

1. Inspect recursively; never trust the extension alone.
2. Create a cleaned copy and verify it before publishing:
   ```bash
   # Inspect recursively; do not assume the extension tells the whole story
   exiftool -a -u -g1 path/to/file

   # Create a cleaned copy. Verify the copy before publishing.
   exiftool -all= -o cleaned-file path/to/file
   ```
3. Reopen the cleaned copy in an isolated viewer and check:
   - document properties, comments, tracked changes, hidden sheets/slides, thumbnails, attachments;
   - EXIF/XMP/IPTC, GPS, timestamps, device/software names, unique IDs;
   - visible reflections, landmarks, screen contents, voices, faces, background sound;
   - filename, archive paths, cloud-share owner, signing certificate, revision history.
4. Preserve an **encrypted original** when chain of custody or later verification matters — sanitization can damage evidence and authenticity.
5. Assume stylometry and coding style can link authorship. Metadata removal does not change human style.

---

## Common failure patterns

**When to use:** As a pre-flight self-check and as a rule-of-thumb list when triaging an apparent anonymity leak.

| Failure | Fix |
|---|---|
| Personal account opened through an "anonymous" connection | Separate profile + account boundary; never mix |
| Reused recovery phone, avatar, username, public key, wallet, donation address | Mint fresh identifiers per compartment |
| Two identities active simultaneously from correlated contexts | Stagger schedules; separate devices/networks |
| Text/files moved via personal cloud clipboard or shared folder | Local transfer only; no personal sync accounts |
| Distinctive Tor Browser extensions or mass default changes | Reinstall stock Tor Browser profile |
| "No logs" trusted without details | Determine what is logged, for how long, by which subcontractors |
| Secondary phone assumed anonymous while carried with personal phone | Cellular location and co-travel correlate the devices; do not carry both |
| Encryption treated as deletion | Endpoints and recipients may retain plaintext |

---

## Verification checklist

**When to use:** Immediately before first use of a compartment, and again at teardown.

- [ ] Context has no personal recovery address, phone, sync account, or reused media — unless intentionally accepted.
- [ ] Intended network path is active and fails closed.
- [ ] Browser/device time zone, locale, extensions, and permissions match the plan.
- [ ] No personal accounts are open in the compartment.
- [ ] Files inspected and sanitized; originals handled separately.
- [ ] Contacts authenticated through a second channel.
- [ ] Provider-visible metadata and retention period understood.
- [ ] Teardown, evidence retention, and account-recovery procedures documented.
