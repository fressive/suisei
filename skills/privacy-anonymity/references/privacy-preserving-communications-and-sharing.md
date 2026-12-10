# Privacy-Preserving Communications and Sharing — Operator Playbook

E2EE hides content only. Account identity, phone number, contact graph, IP, push token, notification preview, timing, file metadata, and recipient behavior all leak by default. Pick a technique by the metadata it strips and the observers it adds.

## Tool selection matrix

| Technique | Metadata removed | Observers added / hard limits | Required access & precondition |
|---|---|---|---|
| Signal usernames + sealed sender | Number disclosure to new contacts; some service-side routing metadata | Service, push provider, contacts, endpoints; phone number mandatory at registration | Own phone number, lawfully held; updated OS + official app build |
| SimpleX | Global user identifier; per-contact queues | Relay timing/transport, push service, invitation delivery, endpoints | Maintained official client; Tor transport supported on that platform |
| Briar | Central message store; server-side relay | Local radio observers, endpoints, contacts; Android-focused | Supported Android device, both peers reachable or Mailbox |
| OnionShare | Storage provider; upload retention | Sender host is the service; link bearer; timing, endpoints | Official signed build + Tor Browser on recipient side |
| age file encryption | Content exposure at transport/storage provider | Transport still sees sender, recipient, timing, size, filename | `age` CLI; recipient public key out-of-band verified |
| Metadata stripping | Embedded EXIF/XMP/properties | Visible content, writing style, rasterization loss | ExifTool + format tooling; disposable renderer |
| Privacy Pass | Linkage between issuance and redemption | Issuer/origin logs, collusion, token reuse, timing | Server-side integration; RFC 9576/9577/9578 |

## Signal — contact without number disclosure

**When to use:** You need a chat with a target or handler who must not learn your number, and the target must not learn yours.

Preconditions: a phone number you lawfully own (rented SMS activations, borrowed numbers, and provider accounts under false identity are out of scope); official app; OS patched.

1. Install Signal from the official app store/project. Update the OS first.
2. Register with the number you are entitled to use.
3. Settings → Privacy → Phone Number: set who can see the number and who can discover the account by number to match the threat model.
4. Create a username for new-contact discovery. Usernames can change and are not the profile name.
5. Deliver the exact username link or QR over an already authenticated channel — never over an email or ticket system you also use for work.
6. Disable contact upload and contact permissions where convenience does not justify the linkage; add contacts manually where supported.
7. Open contact details and compare the safety number / QR over a second channel or in person before sending sensitive content.
8. Review linked devices, registration lock and PIN, notification previews, screen security, call relaying, disappearing-message defaults, and backup behavior.
9. Send a non-sensitive test message and test call. Inspect lock-screen, desktop, wearable, and cloud-notification traces on both sides.
10. Treat a changed safety number or an unexpected linked device as an investigation event — capture it, do not dismiss it.

## SimpleX — per-contact connections, no global identifier

**When to use:** You need several unrelated personas that must not be joinable by one identifier, and per-contact addressing is acceptable.

Preconditions: maintained official client with verified publisher; dedicated OS/app profile when identities must not mix.

1. Download the official client; verify the publisher. Use a dedicated app profile.
2. Create a local profile with a context-specific display name and image. Deleting the app without a backup can destroy the profile and its connections — back up or accept the loss explicitly.
3. At first launch, choose notification mode deliberately. Instant mobile push exposes additional metadata to Apple/Google infrastructure.
4. Create a one-time invitation link for a single contact. Anyone holding a live invitation may attempt to use it — treat the link as a short-lived secret.
5. After connecting, open contact details and compare the security code in person or over an independent verified channel.
6. Use an incognito per-group profile where supported instead of recycling one profile across unrelated groups.
7. Enable the client's supported Tor transport if the local network or server must not see your direct IP. Confirm the connection actually changed; do not force an unsupported system proxy.
8. Review delivery receipts, link previews, calls, automatic downloads, and database export/backup — each is a metadata or endpoint exposure.
9. Test recovery on a spare isolated device without duplicating live profile state; the project warns concurrent copies disrupt conversations.

No global identifier still permits identification through content, profile reuse, invitation delivery, timing, or social graph.

## Briar — direct and disruption-resistant messaging

**When to use:** Outage-tolerance matters, you do not want a central message store, and the local radio range is acceptable.

Preconditions: supported Android device with current security patches; official Briar distribution; strong password you can store (no password-reset path).

1. Install from the official distribution and verify the package source.
2. Create a local account with a unique context nickname and a strong password. There is no reset path — verify the secret is recoverable before relying on the account.
3. Add contacts face-to-face by scanning each other's QR codes where possible; this authenticates the contact and avoids sending a link through a correlatable channel.
4. In connectivity settings enable only the transports needed (Tor/Internet, Wi-Fi, Bluetooth). Disable local radios when not required.
5. For asynchronous delivery, evaluate Briar Mailbox on a dedicated powered device and treat it like a message server: inventory it, restrict it, protect it physically.
6. Send a benign test with Internet available, then exercise the outage path with Internet disabled in an owner-authorized location.
7. Inspect Android backups, notification previews, screenshots, and exported content. Local encrypted storage is exposed when the endpoint is unlocked or compromised.
8. Remove lost contacts and devices; retire the entire context if physical custody or the account password is compromised.

## OnionShare — direct temporary transfer

**When to use:** The file must never sit on a third-party storage provider, and a single recipient can receive it over a capability link.

Preconditions: official signed OnionShare build; Tor Browser on the recipient side; sanitized staging copy.

### GUI workflow

1. Install OnionShare from the official signed distribution; install Tor Browser on the recipient side.
2. Put sanitized copies in a dedicated staging directory. Never point OnionShare at a home directory.
3. Open Share Files, add only staged files, leave the private key / access protection enabled, and keep "Stop sharing after files have been sent" on for a single recipient.
4. Start sharing. Send the complete onion URL through an already authenticated E2EE channel — not email, not an issue tracker, not a public chat.
5. Recipient opens the URL in Tor Browser, verifies expected filenames and size with the sender, downloads.
6. Compare a pre-agreed or separately delivered SHA-256 digest when the file itself is the security boundary.
7. Confirm OnionShare stopped after the download; if not, stop it manually and close the application.
8. Delete the staged copy per retention policy; inspect OnionShare history/log settings for filename disclosure.

### CLI workflow

The CLI accepts files as positional arguments and stops after the default single completed share.

```
# Inspect the installed version and options first
onionshare-cli --help

# Share one sanitized file; stop after one hour even if unused
onionshare-cli --auto-stop-timer 3600 ./staging/report-clean.pdf
```

Do not add `--public`, `--no-autostop-sharing`, verbose filename logging, or persistence unless the threat model explicitly requires that exposure.

Treat received documents as hostile: open them in a disposable VM or Dangerzone-style renderer, never on the identity-bearing host.

## age — transport-independent file encryption

**When to use:** The storage, mail, or transfer provider may see the object, and you need content confidentiality that survives the transport.

Preconditions: `age` CLI installed; the recipient public key authenticated out of band.

### Recipient setup

```
# Creates a secret identity file; protect its permissions and backup
age-keygen -o recipient-identity.txt

# Derive a public recipient file safe to share
age-keygen -y recipient-identity.txt > recipient-public.txt
```

Authenticate the public recipient string through a second channel.

### Sender

```
age -R recipient-public.txt -o package.tar.age package.tar
```

### Recipient

```
age --decrypt -i recipient-identity.txt -o package-restored.tar package.tar.age
```

The CLI warns that `-o` overwrites an existing output: decrypt into a new directory and verify the digest before moving anything. Never send the identity file with the ciphertext.

## Metadata sanitization — format-specific

**When to use:** A file is about to leave the compartment and its embedded metadata would narrow the target set.

Preconditions: ExifTool and format tooling installed; keep an encrypted original when authenticity, forensics, or chain of custody matters — operate on a copy.

### JPEG

```
mkdir -p ./clean

# Inventory embedded metadata
exiftool -a -u -g1 ./original/photo.jpg

# Write a new JPEG while retaining color-profile/color-space information
exiftool -all= --icc_profile:all -tagsfromfile @ -colorspacetags \
-o ./clean/photo.jpg ./original/photo.jpg

# Re-inspect the output
exiftool -a -u -g1 ./clean/photo.jpg
```

Blindly deleting every tag also removes color information — retain the color profile tags. Then visually inspect pixels for faces, reflections, screens, landmarks, and unique damage/noise patterns.

### Office / PDF

1. Keep the editable original encrypted and offline from the publication context.
2. In the authoring application remove comments, tracked changes, hidden slides/sheets, embedded files, personal templates, and document properties.
3. Export a new PDF from a dedicated clean profile. Do not "print" to a cloud printer.
4. Inspect with format-aware tools and a disposable visual renderer:

```
exiftool -a -u -g1 ./clean/report.pdf
pdfinfo ./clean/report.pdf
```

5. Search the rendered output for names, paths, email addresses, and revision text. Rasterization removes active structures but harms accessibility and search, and does not remove visible content or writing style.
6. Hash the final artifact and transfer only that copy through the publication compartment.

## Privacy Pass — anonymous authorization

**When to use:** You are building or auditing a service that must prove an eligibility property to an origin without linking the user to a specific issuance event. Note: this is a server-side feature, not something to bolt onto an arbitrary account.

Preconditions: implemented against the standardized architecture; issuer, attester, and origin roles separated where the property requires it.

1. Define the statement the token proves (for example, rate-limit eligibility) — never a hidden global identity.
2. Use the standardized architecture and issuance protocols. Do not implement blind-signature cryptography from scratch.
3. Separate issuer/attester and origin administration where the desired property requires it.
4. Minimize public and private token metadata; ensure anonymity sets are large enough.
5. Issue batches before use where supported, so issuance time does not trivially match redemption time.
6. Redeem each token once, validate the origin-bound challenge, and delete expired token state.
7. Audit that cookies, IP logging, and application accounts do not silently defeat the token privacy property.
8. Test whether issuer and origin logs can join a controlled issuance and redemption event via timing, metadata, or unique error responses.

## Metadata leakage by messenger

**When to use:** You are assessing what an observer learns from a messenger that does not deliver a message to the target.

| Leakage | Scope | Precondition / notes |
|---|---|---|
| Delivery-receipt timing | Client activity and location inference | Applies to WhatsApp, Signal, Threema; visible to the counterparty who controls receipt timing |
| Prekey-bundle depletion | Server-side refill oracle | WhatsApp-specific; does not require any message to be delivered |
| Contact-graph disclosure | Who knows whom | Signal contact upload, SimpleX invitations, Briar QR adds |
| Push-token relay | Which device, which provider | Push notifications enabled; provider sees delivery |
| Notification preview | Message content on a locked screen | Default preview settings on both sides |
| Link-preview fetches | Target-side fetch of a URL | Servers fetch the URL; recipient's resolver sees the request |
| Profile reuse | Linkage of personas | Same avatar/bio/group/schedule across contexts |

## Verification checklist

1. Contact, invitation, and key material were authenticated over an independent channel.
2. Phone number, username, profile, group membership, and contact-upload exposure are documented.
3. Direct IP, relay, Tor, push-provider, and local-radio observers are enumerated.
4. Notification previews, wearables, linked desktops, and backups were tested on both sides.
5. Files were sanitized, encrypted if needed, and opened in a disposable context.
6. Recovery works without bridging unrelated identities.
7. Logs, history, and temporary share services have a shutdown and retention rule.

## Out-of-scope / prohibited

- Rented SMS activation numbers, another person's number, or provider accounts registered under false identity.
- Sending OnionShare URLs, Signal usernames, or SimpleX invitations over email, issue trackers, or public chats.
- Shipping an age identity file alongside its ciphertext.
- Enabling `--public` or disabling auto-stop on OnionShare without an explicit threat-model requirement.
- Reusing one profile, avatar, or nickname across unrelated personas.
