# iOS Backup Forensics — Messaging Attachment Triage

## Reconstructing a backup into readable paths

**When to use:** You hold an iTunes/Finder/MobileSync backup directory whose objects are stored under hashed filenames and need original logical paths before any artifact hunting.

**Preconditions:** Backup acquired and, if encrypted, already decrypted. A reconstruction tool that parses `Manifest.db` and materialises the tree (e.g. ElegantBouncer `--ios-extract`).

**Steps:**
1. Locate `Manifest.db` at the backup root and open it read-only with SQLite tooling.
2. Read the file records to recover each object's `domain`, `relativePath`, `flags`, and `fileID`/hash.
3. Rebuild the original folder hierarchy as `domain + relativePath`.
4. Copy or hardlink each stored object to its reconstructed path, preserving timestamps and ACLs where possible (evidentiary value).
5. Run the reconstruction tool end-to-end:

```bash
# Rebuild the backup into a readable folder tree
elegant-bouncer --ios-extract /path/to/backup --output /tmp/reconstructed
```

**Validation:** confirm `Library/SMS/Attachments`, `AppDomainGroup-group.net.whatsapp.WhatsApp.shared/Message/Media/`, and the app container paths exist in the output before querying databases.

## Acquiring and decrypting a backup

**When to use:** You need a fresh backup from a connected device, or an encrypted backup whose contents must be opened.

**Preconditions:** macOS with Finder/Apple Devices/iTunes for the GUI path; Linux/macOS with libimobiledevice **1.4.0 or later** (earlier `idevicebackup2` builds lack the relevant fixes) for the CLI path; USB trust pairing established; a backup password chosen if encrypting.

**Steps:**
1. GUI route: enable "Encrypt local backup" in Finder (or Apple Devices / iTunes) and create a new backup. Encrypted backups may include saved passwords and Health data that unencrypted backups omit.
2. CLI route, pair the host with the device.
3. Enable encryption interactively — keep the target directory as the last argument.
4. Force a full encrypted backup over USB.

```bash
idevicepair pair
idevicebackup2 -i encryption on ~/backups/iphone17
idevicebackup2 backup --full ~/backups/iphone17
```

**Caveat:** an encryption-enabled backup directory is created only after step 3 completes; a full backup into a plain directory yields an unencrypted backup.

## Decrypting and IOC-scanning with MVT

**When to use:** The backup exists but is encrypted, and you have STIX2 indicators to match against its contents.

**Preconditions:** Amnesty Mobile Verification Toolkit installed; the backup password available (the documented invocation uses a single space as the password for backups without one).

**Steps:**
1. Optionally export the encryption key to a reusable key file.
2. Decrypt into a separate destination directory, leaving the original untouched.
3. Scan the decrypted tree with a STIX2 indicator file, writing JSON results to an output directory.

```bash
mvt-ios extract-key -k /tmp/keyfile ~/backups/iphone17
mvt-ios decrypt-backup -p ' ' -d /tmp/dec-backup ~/backups/iphone17
mvt-ios check-backup -i indicators.stix2.json -o /tmp/mvt-results /tmp/dec-backup
```

**Validation:** JSON results land under `/tmp/mvt-results/`; IOC matches carry a `_detected` suffix — correlate those hits against the attachment paths enumerated below.

## General artifact parsing with iLEAPP

**When to use:** You need timeline and metadata beyond messaging (contacts, installed apps, network artifacts) from the same backup.

**Preconditions:** iLEAPP current release; input type `itunes` accepts iTunes/Finder backups; iOS/iPadOS 11 through current versions supported.

**Steps:**
1. Create an empty report output directory.
2. Run iLEAPP against the decrypted backup folder.

```bash
mkdir -p /tmp/ileapp-report
python3 ileapp.py -t itunes -i /tmp/dec-backup -o /tmp/ileapp-report
```

## Enumerating messaging attachments (overview)

**When to use:** You have a reconstructed tree and need a list of attachment files plus their message metadata to prioritise scanning.

**Preconditions:** Reconstructed backup (or decrypted backup). App SQLite schemas change between versions — confirm table and column names against the device build before trusting a query.

**Steps:**
1. For each target app, open its chat database with SQLite.
2. Join message rows to attachment rows through the app's join table (naming varies by app and version).
3. Resolve the resulting path against the reconstructed tree; paths may be absolute or relative to the app's attachment directory.
4. Collect: message row id, attachment path, chat/contact name, timestamp, direction.
5. Export the list and feed the file paths to the structural scanners.

## iMessage (sms.db)

**When to use:** The target iPhone used Messages and you need attachment paths plus chat context.

**Preconditions:** `Library/SMS/sms.db` present in the reconstructed tree. Key tables: `message`, `attachment`, `message_attachment_join` (MAJ), `chat`, `chat_message_join` (CMJ).

**Steps:**
1. Enumerate attachments with basic message linkage.
2. Join through `chat_message_join` to add chat display names.
3. Resolve `attachment.filename` — absolute, or relative to `Library/SMS/Attachments`.

```sql
-- List attachments with basic message linkage
SELECT
  m.ROWID AS message_rowid,
  a.ROWID AS attachment_rowid,
  a.filename AS attachment_path,
  m.handle_id,
  m.date,
  m.is_from_me
FROM message m
JOIN message_attachment_join maj ON maj.message_id = m.ROWID
JOIN attachment a ON a.ROWID = maj.attachment_id
ORDER BY m.date DESC;

-- Include chat names via chat_message_join
SELECT
  c.display_name,
  a.filename AS attachment_path,
  m.date
FROM chat c
JOIN chat_message_join cmj ON cmj.chat_id = c.ROWID
JOIN message m ON m.ROWID = cmj.message_id
JOIN message_attachment_join maj ON maj.message_id = m.ROWID
JOIN attachment a ON a.ROWID = maj.attachment_id
ORDER BY m.date DESC;
```

**Caveat:** some iOS versions store dates in Apple epoch units — convert explicitly before reporting.

## WhatsApp (ChatStorage.sqlite)

**When to use:** The target device used WhatsApp and you need media paths plus direction/date.

**Preconditions:** `ChatStorage.sqlite` in the reconstructed tree. Media table naming varies by version; common linkage is message table ↔ media/attachment table. Belkasoft identifies `ZMEDIALOCALPATH` in `ZWAMEDIAITEM` as the media-file location; ElegantBouncer joins `ZWAMEDIAITEM.ZMESSAGE` to `ZWAMESSAGE.Z_PK` and prepends `Message/` when the path starts with `Media/`.

**Steps:**
1. Query media rows joined to messages, converting the Apple epoch offset `978307200` and flagging direction.
2. Resolve the media path against the reconstructed tree: a path beginning with `Media/` resolves under `AppDomainGroup-group.net.whatsapp.WhatsApp.shared/Message/Media/`.
3. Verify the actual spelling in the backup before assuming a layout — Belkasoft documents a `Messages/Media/` path instead. Inspect the tree, do not guess.

```sql
SELECT
  m.Z_PK AS message_pk,
  mi.ZMEDIALOCALPATH AS media_path,
  datetime(m.ZMESSAGEDATE + 978307200, 'unixepoch') AS message_date,
  CASE m.ZISFROMME WHEN 1 THEN 'outgoing' ELSE 'incoming' END AS direction
FROM ZWAMEDIAITEM mi
JOIN ZWAMESSAGE m ON mi.ZMESSAGE = m.Z_PK
WHERE mi.ZMEDIALOCALPATH IS NOT NULL
ORDER BY m.ZMESSAGEDATE DESC;
```

## Signal

**When to use:** The target device used Signal; you still need attachment payloads even if metadata is unavailable.

**Preconditions:** Reconstructed tree; Signal container and cache directories present.

**Steps:**
1. Attempt the message database for metadata.
2. If the DB is encrypted, stop pursuing metadata and pivot to the on-disk attachment cache and thumbnails, which remain readable.
3. Treat cached media files as the attachment list.

**Caveat:** Signal's message DB is encrypted; scanning cached media is the working path, not a fallback of last resort.

## Telegram

**When to use:** The target device used Telegram and you need to know whether media was left behind.

**Preconditions:** Reconstructed tree; Telegram app container and media/cache directories present.

**Steps:**
1. Inspect the Telegram media and cache directories directly for stored media.
2. Check residual files when the device ran iOS **18.0.1** with Telegram **11.2** — that version has a documented cache-cleanup bug; **11.3** contains the fix. Devices on 11.2 may retain deleted attachments.
3. Correlate any recovered files with MVT/IOC hits and Message metadata where available.

## Viber

**When to use:** The target device used Viber.

**Preconditions:** Reconstructed tree; `Viber.sqlite` present.

**Steps:**
1. Open `Viber.sqlite` and locate the message and attachment tables.
2. Extract on-disk references from the attachment records.
3. Resolve each reference against the reconstructed Viber media directories.

## Scanning attachments for structural exploits

**When to use:** You have attachment paths and need to detect format-level exploits that signature scanners miss — malformed objects that a decoder will still parse.

**Preconditions:** Reconstructed tree; a detector that validates file-format invariants rather than signatures (e.g. ElegantBouncer `--scan --messaging`); the detector must recursively extract embedded objects (PDF JBIG2 streams and embedded fonts, image payloads).

**Steps:**
1. Point the scanner at the reconstructed tree, restricted to messaging attachments.
2. Read the per-app, per-chat findings and file names.
3. Triage hits against the specific structural rule that fired.

```bash
# Recursively scan only messaging attachments under the reconstructed tree
elegant-bouncer --scan --messaging /tmp/reconstructed
```

Sample output shape:

```
[+] Found N messaging app attachments to scan
THREAT in WhatsApp chat 'John Doe': suspicious_document.pdf -> FORCEDENTRY (JBIG2)
THREAT in iMessage: photo.webp -> BLASTPASS (VP8L)
```

## Structural rules and their triggers

**When to use:** You need to know what each detection name means and which CVE it maps to when triaging a hit.

| Detection | Format | CVE | Structural invariant violated |
|---|---|---|---|
| FORCEDENTRY | PDF / JBIG2 | CVE-2021-30860 | Impossible JBIG2 dictionary states |
| BLASTPASS | WebP / VP8L | CVE-2023-4863 | Oversized Huffman table constructions |
| TRIANGULATION | TrueType | CVE-2023-41990 | Undocumented bytecode opcodes |
| (DNG/TIFF rule) | DNG / TIFF | CVE-2025-43300 | Metadata vs. stream component mismatches |

**Steps:**
1. Map the fired rule to the format and CVE above.
2. Confirm the file is not merely malformed-but-benign media before escalating.
3. Record the original attachment path, chat, sender, and timestamp alongside the rule that fired.

## Triage checklist

**When to use:** Consolidating results into a report.

| Task | Action |
|---|---|
| Date normalisation | Convert iMessage Apple-epoch values; WhatsApp uses `ZMESSAGEDATE + 978307200` |
| Schema drift | Re-verify table/column names per device build before trusting empty results |
| Embedded objects | Ensure the parser recurses into PDF streams and embedded fonts |
| False positives | Structural heuristics are conservative but can flag rare, malformed, benign media |
| Encrypted metadata | Absence of DB rows does not mean absence of payloads — always scan cache/media dirs |
| Path assumptions | Verify WhatsApp `Message/Media/` vs `Messages/Media/` in the actual backup |
