# ZIP Field Playbook

Working notes for triage of ZIP/APK artifacts: inspection, repair, password recovery, and detection of ZIP-header tampering used to defeat static analysis.

## ZIP Tooling Reference

| Tool | Purpose | One-liner |
|---|---|---|
| `unzip` | Test extraction; explains failure reasons | `unzip <file>` |
| `zipinfo` | List entries without extracting | `zipinfo <file>` |
| `zipdetails` | Dump per-field ZIP structure | `zipdetails -v <file>` |
| `zip -F` / `zip -FF` | Repair damaged archives | `zip -F in.zip --out out.zip` |
| `fcrackzip` | Dictionary / brute-force password cracking | `fcrackzip <file>` |
| `bkcrack` | Known-plaintext attack on ZipCrypto | `bkcrack -C <zip> -c <member> -p <plain> ...` |

Traditional password-protected ZIPs leave filenames and uncompressed sizes readable in the central directory. Only header-encrypted formats (RAR, 7z) hide them.

---

## Diagnose a ZIP That Will Not Extract

**When to use:** An archive is reported corrupt, hangs, or refuses to decompress, and you need the parser's own diagnosis before touching bytes.

**Preconditions:** Read access to the file; `unzip` installed.

1. Attempt a listing test; the parser reports why it cannot process the archive.
   ```
   unzip sample.zip
   ```
2. Read the error text: `invalid CEN header`, `bad CRC`, `extra bytes at beginning or within zipfile`, or a "skipped" entry each point at a different defect class.
3. Do not extract into a directory of record yet — run the listing and inspection passes first.
4. If the archive is a suspected APK, also check for fake encryption (see below) before assuming corruption.

---

## Inspect ZIP Structure Field by Field

**When to use:** You need the exact flag bytes, extra fields, offsets, and compression methods for each entry — the ground truth for both repair and tamper analysis.

**Preconditions:** `zipdetails` (Info-ZIP) installed; for large files, `less` is preferred over a full dump.

1. Dump verbose structure and page through it.
   ```
   zipdetails -v sample.apk | less
   ```
2. Locate the per-entry blocks and read, for each entry:
   - `General Purpose Flag` — bit 0 encryption, bits 1–2 compression method, bit 3 data descriptor/streamed, bit 11 language encoding.
   - `Extra` field presence and length.
   - Compression method and CRC.
3. Compare the Local File Header (LFH) values against the Central Directory (CD) values for the same entry; any divergence means one side was edited.
4. Record entry names, sizes, and offsets for later repair or patch operations.

---

## List Entries Without Extracting

**When to use:** You want filenames, sizes, and timestamps from an untrusted archive without writing anything to disk (malware staging, evidence triage).

**Preconditions:** `zipinfo` installed; archive readable.

1. List contents.
   ```
   zipinfo sample.apk
   ```
2. Optionally use verbose mode for per-entry detail.
   ```
   zipinfo -v sample.apk
   ```
3. Compare the name list against expected structure for the format (e.g. an APK must contain `AndroidManifest.xml`, `classes.dex`, `resources.arsc`).
4. Note duplicate names, names with trailing slashes, and names that look like directories but carry data — these are the collision hiding technique.

---

## Repair a Corrupted Archive

**When to use:** A ZIP has bad offsets, a shifted central directory, or garbage at the head/tail and you need a best-effort salvage of intact entries.

**Preconditions:** `zip` (Info-ZIP) installed; work on a copy — both modes rewrite the container.

1. Copy the artifact to a working name.
   ```
   cp broken.zip work.zip
   ```
2. Try the fast fix: rescans for the central directory and rebuilds offsets.
   ```
   zip -F work.zip --out repaired.zip
   ```
3. If that fails, run the full scan (slower; reconstructs entries byte-by-byte).
   ```
   zip -FF work.zip --out repaired_salvaged.zip
   ```
4. Validate the result by listing and by extracting to a scratch directory.
   ```
   zipinfo repaired.zip
   unzip -t repaired.zip
   ```
5. If the salvage output yields zero entries, the header region is unrecoverable — pivot to carving the embedded files from the raw bytes rather than repairing the container.

---

## Crack a ZIP Password by Dictionary or Brute Force

**When to use:** A password-protected archive must be opened and the password space is small enough to search.

**Preconditions:** `fcrackzip` installed; a candidate wordlist available for the dictionary pass; feasibility depends entirely on the password search space.

1. Identify the encryption scheme first — ZipCrypto entries start with the known `PK\x03\x04` magic; AES entries carry the extra AES header.
   ```
   unzip -l protected.zip
   ```
2. Run the dictionary attack.
   ```
   fcrackzip protected.zip -D -p /path/to/wordlist.txt
   ```
3. Run a brute-force pass if the password is short/numeric.
   ```
   fcrackzip protected.zip -b -c aA1 -l 1-8
   ```
4. Add a character set and length range appropriate to the suspected policy.
   ```
   fcrackzip protected.zip -b -c 'aA1' -l 4-10
   ```
5. Recover the recovered password into a file for reuse.
   ```
   fcrackzip protected.zip -D -p wordlist.txt -o cracked.txt
   ```
6. Confirm the password against the archive.
   ```
   unzip -P "$(cat cracked.txt)" -l protected.zip
   ```
7. If the password resists dictionary and brute force but the archive is ZipCrypto, switch to the known-plaintext method below.

---

## Known-Plaintext Attack on ZipCrypto

**When to use:** A ZipCrypto-protected ZIP resists password cracking but you can supply the exact plaintext bytes of at least one member (e.g. you know the original content of a stored file, or you can reconstruct the compressed stream byte-for-byte).

**Preconditions / limits:**
- Applies to **ZipCrypto only**. It does **not** apply to AES-encrypted ZIP entries.
- The attack recovers internal encryption **keys**, not the password. Those keys decrypt any entry encrypted with the same password.
- You need **known bytes of the plaintext stream as it existed before encryption**:
  - stored member (no compression) → the original file bytes;
  - DEFLATE member → the **compressed** bytes, which may require recreating the exact compression output (same compressor, level, and implementation).
- Without an exactly reproducible plaintext, the attack does not apply.

1. Extract the target member's ciphertext to a file.
   ```
   unzip protected.zip classes.dex
   ```
2. Reconstruct the matching plaintext:
   - stored member: use the original file verbatim.
   - DEFLATE member: regenerate with identical settings and verify byte equality against a known-good copy of the container if one exists.
3. Run the known-plaintext attack against that pair.
   ```
   bkcrack -C protected.zip -c classes.dex -p plaintext.bin -o cracked.zip
   ```
4. Keep the recovered key material for the remaining entries.
5. Decrypt other entries with the recovered keys, or use the output archive `cracked.zip`.
   ```
   unzip -l cracked.zip
   ```
6. If the plaintext cannot be reproduced exactly, gather a second known-plaintext pair (a second member, or a header/offset pair) and retry before abandoning the approach.

---

## Detect Fake Encryption (GPBF Bit 0) in APKs

**When to use:** An APK installs and runs on-device, but `jadx`/`jadx-gui`, `apktool`, or `unzip` fail or prompt for passwords on core entries — a strong sign the General Purpose Bit Flag was tampered with, not real cryptography.

**Preconditions:** `zipdetails` installed; sample APK available.

1. Confirm the symptom with the parser.
   ```
   jadx-gui sample.apk
   ```
   ```
   unzip sample.apk
   [sample.apk] classes3.dex password:
   skipping: classes3.dex incorrect password
   skipping: AndroidManifest.xml/res/vhpng-xhdpi/mxirm.png incorrect password
   skipping: resources.arsc/res/domeo/eqmvo.xml incorrect password
   skipping: classes2.dex incorrect password
   ```
2. Dump the structure and read the General Purpose Flag for both local and central headers.
   ```
   zipdetails -v sample.apk | less
   ```
3. A telltale flag value is bit 0 set on core entries:
   ```
   Extract Zip Spec 2D '4.5'
   General Purpose Flag 0A09
   [Bit 0] 1 'Encryption'
   [Bits 1-2] 1 'Maximum Compression'
   [Bit 3] 1 'Streamed'
   [Bit 11] 1 'Language Encoding'
   ```
4. Cross-check the entry list for the mandatory core files.
   ```
   zipinfo sample.apk
   ```
5. Heuristic to apply: if the APK installs and runs on-device, yet `classes*.dex`, `resources.arsc`, and `AndroidManifest.xml` appear "encrypted" to tooling, the GPBF was manipulated. A valid APK cannot carry encrypted core entries.
6. Note that a valid APKs' `classes*.dex` entries are usually stored (method 0) or deflated — if the flag says "encrypted" while the method is uncompressed, it is fake.

---

## Patch Fake Encryption Out of an APK

**When to use:** GPBF bit 0 is confirmed as the blocker and you need the APK readable by jadx/apktool, or you need to modify the sample for analysis.

**Preconditions:** The archive is otherwise structurally intact; you have write access; work on a copy. GPBF bit 0 must be cleared in **both** the Local File Header and the Central Directory entry for the affected file.

1. Back up the original.
   ```
   cp sample.apk sample.orig.apk
   ```
2. Clear bit 0 in every LFH and CD record (LFH: GPBF at offset 6; CD: GPBF at offset 8).
   ```python
   import sys

   src, dst = sys.argv[1], sys.argv[2]
   data = bytearray(open(src, 'rb').read())

   LFH = b'PK\x03\x04'   # GPBF at +6
   CD  = b'PK\x01\x02'   # GPBF at +8
   patched = 0

   i = 0
   while i < len(data) - 4:
       if data[i:i+4] == LFH:
           data[i+6:i+8] = bytes([data[i+6] & 0xFE, data[i+7]])
           patched += 1
           i += 4
           continue
       if data[i:i+4] == CD:
           data[i+8:i+10] = bytes([data[i+8] & 0xFE, data[i+9]])
           patched += 1
           i += 4
           continue
       i += 1

   open(dst, 'wb').write(data)
   print(f"patched flag records: {patched}")
   ```
3. Run the patcher.
   ```
   python3 clear_gpbf.py sample.apk sample.fixed.apk
   ```
4. Verify the flag is cleared and the archive still parses.
   ```
   zipdetails -v sample.fixed.apk | less
   ```
   ```
   unzip -l sample.fixed.apk
   ```
5. Confirm static tooling now works.
   ```
   jadx-gui sample.fixed.apk
   ```
   ```
   apktool d sample.fixed.apk -o out_dir
   ```
6. If the patched archive now fails with "extra bytes" or offset errors, the patch script matched a false signature inside compressed data — re-derive offsets from `zipdetails -v` output instead of scanning raw bytes.
7. Keep the original and the patched copy as separate artifacts; record the patch operation as a derived sample.

---

## Detect Abusive Extra Fields

**When to use:** Parsers crash, hang, or misparse an archive and you suspect oversized or custom Extra fields are confusing them rather than a corrupt payload.

**Preconditions:** `zipdetails -v` available.

1. Dump the structure.
   ```
   zipdetails -v sample.apk | less
   ```
2. Inspect each entry's `Extra` field: length, and whether it is a recognized ID (e.g. ZIP64 extended information, Unix timestamps) or an unknown/custom ID.
3. Flag entries where Extra length is large relative to the entry, or where an unrecognized extra-field ID appears in every entry (a marker of a toolchain).
4. Re-test extraction with the Extra fields removed; if extraction then succeeds, the Extra fields were the trigger.

---

## Detect Name and Directory Collisions

**When to use:** Expected APK/JAR artifacts appear absent or duplicated, and you want to know whether a real payload is hidden behind a colliding name.

**Preconditions:** `zipinfo` or `zipdetails -v` available.

1. List all entry names.
   ```
   zipinfo sample.apk
   ```
2. Look for pairs where one name is a directory-style name (trailing `/`) matching another entry's filename — e.g. a directory named `classes.dex/` sitting next to the real `classes.dex`.
3. Confirm with the per-entry dump, comparing the CD names against the LFH names.
   ```
   zipdetails -v sample.apk | less
   ```
4. Extract to an empty directory and observe what actually lands on disk — one of the colliding entries will overwrite or shadow the other depending on the tool.
   ```
   mkdir -p extract && cd extract && unzip ../sample.apk
   ```
5. Record both the colliding entries; treat the overwritten artifact as the real payload and the shadowed one as the decoy (or vice versa) and preserve both.

---

## ZIP Format Reference

Consult the ZIP file format specification for the authoritative layout of Local File Headers, Central Directory records, Extra field IDs, and the General Purpose Bit Flag. Use it to validate offsets, flag semantics, and field lengths when a record cannot be explained from tool output alone.
]<]minimax[>[<path>/home/rina/Code/suisei/zips-tricks.md
