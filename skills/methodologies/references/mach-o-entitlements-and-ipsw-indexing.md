# Mach-O Entitlement Extraction & Firmware Indexing — Field Playbook

## 1. Quick Entitlement Triage (no code)

**When to use:** You have one binary on disk and want entitlements in 30 seconds, before writing any parser.

**Preconditions:** macOS host with Xcode Command Line Tools (`xcode-select --install`), target file readable.

1. Dump the embedded signature entitlements:

```bash
codesign -d --entitlements :- /path/to/binary
```

2. If the output is empty or binary, re-run against the raw slot and confirm the signature is present:

```bash
codesign -dvvv /path/to/binary 2>&1 | sed -n '1,40p'
otool -l /path/to/binary | grep -A5 LC_CODE_SIGNATURE
```

3. Confirm the entitlements slot exists (slot type 5 = entitlements, 7 = DER entitlements) with `otool -l` output showing `dataoff`/`datasize` for `cmd 0x1d`.

4. For a fat binary, select a slice first:

```bash
lipo -archs /path/to/binary
lipo -thin arm64e -output /tmp/slice.macho /path/to/binary
codesign -d --entitlements :- /tmp/slice.macho
```

5. Cross-check the decoded key set against a public entitlement dictionary (see §7) to spot rare/private keys.

**Notes:** `codesign` reads the *first* slice on fat binaries by default; use `lipo -thin` for a specific architecture. Signed-but-not-ad-hoc binaries show the full entitlement set; ad-hoc signatures often carry none.

---

## 2. Programmatic Entitlement Extraction (Python)

**When to use:** Batch extraction over thousands of files, or files you cannot run `codesign` against (firmware images, corrupt containers, non-macOS hosts).

**Preconditions:** Python 3.9+ with `plistlib` (stdlib). No root. Input is a single-arch Mach-O slice (see §3 for fat input).

1. Walk the Mach-O load commands to `LC_CODE_SIGNATURE`.
2. Read `linkedit_data_command.dataoff` / `datasize` → the Code Signing SuperBlob in `__LINKEDIT`.
3. Validate `magic == 0xfade0cc0` (CSMAGIC_EMBEDDED_SIGNATURE); all code-signing integers are **big-endian**.
4. Iterate `count` `CS_BlobIndex` entries `{type, offset}`.
5. Take `type == 5` (CSSLOT_ENTITLEMENTS) and assert blob magic `0xfade7171` (CSMAGIC_EMBEDDED_ENTITLEMENTS).
6. Parse the blob payload as a property list (XML or binary) via `plistlib`.

Working implementation:

```python
import plistlib, struct, sys

LC_CODE_SIGNATURE = 0x1d
CSMAGIC_EMBEDDED_SIGNATURE = 0xfade0cc0
CSSLOT_ENTITLEMENTS = 5
CSMAGIC_EMBEDDED_ENTITLEMENTS = 0xfade7171
CSSLOT_DER_ENTITLEMENTS = 7
CSMAGIC_EMBEDDED_DER_ENTITLEMENTS = 0xfade7172

MH_MAGIC_64 = 0xfeedfacf
MH_CIGAM_64 = 0xcffaedfe

be32 = lambda b, off: struct.unpack_from(">I", b, off)[0]

def parse_entitlements(macho: bytes):
    magic = struct.unpack_from("<I", macho, 0)[0]
    if magic == MH_CIGAM_64:
        raise ValueError("big-endian mach-o not supported")
    if magic != MH_MAGIC_64:
        raise ValueError("not a 64-bit mach-o slice")
    ncmds = struct.unpack_from("<I", macho, 16)[0]

    off = 32
    sig = None
    for _ in range(ncmds):
        cmd, cmdsize = struct.unpack_from("<II", macho, off)
        if cmd == LC_CODE_SIGNATURE:
            dataoff, datasize = struct.unpack_from("<II", macho, off + 8)
            sig = (dataoff, datasize)
            break
        off += cmdsize
    if sig is None:
        return None, None

    dataoff, datasize = sig
    blob = macho[dataoff:dataoff + datasize]
    if be32(blob, 0) != CSMAGIC_EMBEDDED_SIGNATURE:
        raise ValueError("bad superblob magic")
    count = be32(blob, 8)
    out = {}
    for i in range(count):
        slot = be32(blob, 12 + i * 8)
        boff = be32(blob, 16 + i * 8)
        bmagic = be32(blob, boff)
        blen = be32(blob, boff + 4)
        data = blob[boff + 8: boff + blen]
        if slot == CSSLOT_ENTITLEMENTS and bmagic == CSMAGIC_EMBEDDED_ENTITLEMENTS:
            out["entitlements"] = plistlib.loads(data)
        elif slot == CSSLOT_DER_ENTITLEMENTS and bmagic == CSMAGIC_EMBEDDED_DER_ENTITLEMENTS:
            out["der_entitlements_raw"] = data
    return out.get("entitlements"), out.get("der_entitlements_raw")

if __name__ == "__main__":
    ents, der = parse_entitlements(open(sys.argv[1], "rb").read())
    print(ents if ents is not None else {})
```

Run it:

```bash
python3 extract_ent.py /path/to/binary
```

**Preconditions/notes:**

- Code-signing blobs are big-endian *regardless* of host; Mach-O headers are little-endian. Swap accordingly (see §3 for big-endian fat slices).
- `plistlib.loads` handles both XML and binary plist payloads.
- Modern Apple platforms often emit **DER entitlements** (slot 7). The DER blob is ASN.1-wrapped; decode it with an ASN.1 tool, then look for the embedded plist/XML:

```bash
python3 extract_ent.py /path/to/binary --der > der.bin
openssl asn1parse -inform DER -in der.bin -i
```

- Entitled binaries also carry a Code Directory (magic `0xfade0c02`) with hashes and flags; use it to detect ad-hoc vs Apple-signed and to compare across builds.

---

## 3. Fat / Universal Binaries

**When to use:** Target is a universal binary and you need per-architecture entitlements (arm64 vs arm64e entitlements differ).

**Preconditions:** A parser or `lipo`; slice offsets come from `fat_header`/`fat_arch` (32-bit, `FAT_MAGIC 0xcafebabe`) or `fat_arch_64` (`FAT_MAGIC_64 0xcafebabf`). Fat headers are big-endian.

1. Read `fat_header.magic` and `nfat_arch`.
2. For each `fat_arch`: `cputype`, `cpusubtype`, `offset`, `size`, `align`.
3. Choose the slice by `cputype`/`cpusubtype` (arm64 = `0x0100000c`, arm64e = `0x0100000c` subtype `2`), pass `macho[offset:offset+size]` to the parser in §2.

Header form for the 64-bit case:

```python
FAT_MAGIC_64 = 0xcafebabf
# fat_header: magic(be32), nfat_arch(be32)
# fat_arch_64: cputype(be32), cpusubtype(be32), offset(be64), size(be64), align(be32), reserved(be32)
```

CLI shortcut when you only need one architecture:

```bash
lipo -detailed_info /path/to/binary
lipo -thin arm64e /path/to/binary -output /tmp/arm64e.macho
python3 extract_ent.py /tmp/arm64e.macho
```

---

## 4. Mounting Apple IPSW Firmware

**When to use:** You need to search entitlements across an entire OS image without extracting gigabytes to disk.

**Preconditions:** Linux or macOS host; `ipsw` (blacktop) installed and on `PATH`; FUSE support (`apfs-fuse` bundled or installed); write access to a scratch dir; a device identifier (e.g. `iPhone11,2`).

1. Download a firmware image:

```bash
ipsw download ipsw -y --device iPhone11,2 --latest
```

2. Mount the filesystem (uses `apfs-fuse` under the hood):

```bash
ipsw mount fs
```

3. Record the mount point printed by `ipsw` and keep it as `$IPSW_MNT` for later steps.

4. Enumerate volumes inside the image, then locate Mach-O files by magic rather than by extension:

```bash
find "$IPSW_MNT" -type f -print0 | xargs -0 file --mime-type 2>/dev/null | grep -i 'application/x-mach-binary'
```

5. Filter to executable Mach-O (skip `.dylib`/bundle data) by checking the `filetype` field of the header (`2` = executable, `6` = dylib, `8` = bundle).

**Pitfalls:** mounting is read-only and lazy — do not `cp -r` the tree; FUSE reads can be slow, so process files in batches and cache results. Some images contain multiple APFS volumes (`/private/preboot`, cryptexes); entitlements often live in preboot/cryptex payloads, so enumerate all volumes, not just the root.

---

## 5. Extracting Entitlements Across a Mounted Image

**When to use:** You want the entitlement surface of an entire firmware: which binaries hold which keys.

**Preconditions:** Mounted IPSW (§4), `extract_ent.py` from §2, and a writable output directory.

1. Enumerate candidate Mach-O files:

```bash
find "$IPSW_MNT" -type f -print0 | xargs -0 file --mime-type 2>/dev/null \
  | awk -F': ' '/application\/x-mach-binary/{print $1}' > /tmp/machos.txt
```

2. Extract per file and emit one JSON line each:

```bash
mkdir -p /tmp/ents
while IFS= read -r f; do
  python3 extract_ent.py "$f" > "/tmp/ents/$(printf '%s' "$f" | sha256sum | cut -c1-16).json" 2>/dev/null
done < /tmp/machos.txt
```

3. Flatten into a normalized `executable, entitlement_key, entitlement_value` table:

```bash
python3 - <<'PY'
import json, glob, os
rows = []
for p in glob.glob("/tmp/ents/*.json"):
    d = json.load(open(p))
    for k, v in (d or {}).items():
        rows.append((os.path.basename(p), k, json.dumps(v)))
with open("/tmp/entitlements.csv", "w") as f:
    for r in rows:
        f.write(",".join(r) + "\n")
PY
```

4. Query for the high-value keys (private entitlements indicate the broadest kernel/filesystem reach):

```bash
grep -Ei 'com\.apple\.private\.|com\.apple\.security\.|rootless|pmap|trust-cache' /tmp/entitlements.csv
```

**Expected high-signal entitlements** (found in macOS 14.0 `launchd` and similar system daemons):

| Key | Meaning / interest |
|---|---|
| `com.apple.security.network.server` | inbound listener capability |
| `com.apple.rootless.storage.early_boot_mount` | early-boot mount of system volumes |
| `com.apple.private.kernel.system-override` | kernel-level override |
| `com.apple.private.pmap.load-trust-cache` | may load trust caches (list of cryptex names) |

---

## 6. Normalized Firmware Index (relational)

**When to use:** You need to query across many IPSWs — "which OS versions ship binary X", "when did entitlement Y appear", "which binaries changed between releases".

**Preconditions:** Any SQL engine; SQLite is sufficient. ORM optional (SeaORM in Rust keeps the indexer DB-agnostic across SQLite/PostgreSQL).

1. Create the schema:

```sql
CREATE TABLE device (id INTEGER PRIMARY KEY, name TEXT UNIQUE NOT NULL);
CREATE TABLE operating_system_version (
  id INTEGER PRIMARY KEY,
  device_id INTEGER REFERENCES device(id),
  version TEXT NOT NULL,
  build TEXT
);
CREATE TABLE executable (id INTEGER PRIMARY KEY, name TEXT NOT NULL, path TEXT);
CREATE TABLE entitlement (id INTEGER PRIMARY KEY, key TEXT NOT NULL, value TEXT);
CREATE TABLE framework (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
CREATE TABLE executable_operating_system_version (
  executable_id INTEGER REFERENCES executable(id),
  operating_system_version_id INTEGER REFERENCES operating_system_version(id),
  PRIMARY KEY (executable_id, operating_system_version_id)
);
CREATE TABLE executable_entitlement (
  executable_id INTEGER REFERENCES executable(id),
  entitlement_id INTEGER REFERENCES entitlement(id),
  PRIMARY KEY (executable_id, entitlement_id)
);
CREATE TABLE executable_framework (
  executable_id INTEGER REFERENCES executable(id),
  framework_id INTEGER REFERENCES framework(id),
  PRIMARY KEY (executable_id, framework_id)
);
```

2. List all OS versions containing a given executable:

```sql
SELECT osv.version AS "Versions"
FROM device d
LEFT JOIN operating_system_version osv ON osv.device_id = d.id
LEFT JOIN executable_operating_system_version eosv ON eosv.operating_system_version_id = osv.id
LEFT JOIN executable e ON e.id = eosv.executable_id
WHERE e.name = 'launchd';
```

3. Diff entitlement sets between two builds (version-to-version surface change):

```sql
SELECT e.name AS binary, ent.key
FROM executable e
JOIN executable_entitlement ee ON ee.executable_id = e.id
JOIN entitlement ent ON ent.id = ee.entitlement_id
JOIN executable_operating_system_version eosv ON eosv.executable_id = e.id
JOIN operating_system_version osv ON osv.id = eosv.operating_system_version_id
WHERE osv.version IN ('14.0', '15.0')
GROUP BY e.name, ent.key
HAVING COUNT(DISTINCT osv.version) = 1;
```

4. Find binaries carrying a dangerous private entitlement:

```sql
SELECT DISTINCT e.name, e.path, ent.value
FROM entitlement ent
JOIN executable_entitlement ee ON ee.entitlement_id = ent.id
JOIN executable e ON e.id = ee.executable_id
WHERE ent.key LIKE 'com.apple.private.%';
```

**Portability notes:**

- SQLite allows `AUTOINCREMENT` only on `INTEGER PRIMARY KEY`, which aliases a signed 64-bit ROWID but may be stored narrower on disk.
- With SeaORM, generate entity IDs as `i32` and cast at the boundary if the code path requires `i64`; otherwise the ORM will not map cleanly.

---

## 7. Code-Signing Slot Reference

**When to use:** You need to distinguish entitlement blob variants, or want to extract other blobs (requirements, entitlements DER, code directory).

| Slot | Magic | Blob type |
|---|---|---|
| 0 | `0xfade0c02` | Code Directory |
| 1 | `0xfade0c01` | Info Slot |
| 2 | `0xfade0c01` | Requirements |
| 3 | `0xfade0c01` | Resource Directory |
| 4 | `0xfade0c01` | Application Specific |
| 5 | `0xfade7171` | Entitlements (plist) |
| 7 | `0xfade7172` | DER Entitlements |
| 0x1000 | `0xfade0c02` | Alternate Code Directories |
| 0x10000 | `0xfade0cc1` | CMS signature |

Constants: `LC_CODE_SIGNATURE = 0x1d`; `CSMAGIC_EMBEDDED_SIGNATURE = 0xfade0cc0`; SuperBlob layout = `magic, length, count, count×{type, offset}`; GenericBlob layout = `magic, length, data`.

---

## 8. Tool Reference

| Need | Tool | Invocation |
|---|---|---|
| Dump entitlements from one binary | `codesign` (macOS) | `codesign -d --entitlements :- BIN` |
| Inspect load commands | `otool` | `otool -l BIN` |
| Split fat binaries | `lipo` | `lipo -thin arm64e BIN -output OUT` |
| Identify file type | `file` | `file --mime-type BIN` |
| Download / mount firmware | `ipsw` (blacktop) | `ipsw download ipsw -y --device iPhone11,2 --latest` / `ipsw mount fs` |
| Mach-O inspection inside images | `ipsw` | `ipsw macho --help` (subcommand set varies by release; confirm before scripting) |
| Entitlement key dictionary | Jonathan Levin entitlement DB | `https://newosxbook.com/ent.php` |
| Entitlement corpus tooling | `entdb` | `https://github.com/ChiChou/entdb` |
| Self-hosted indexer (Rust, Web UI + OpenAPI) | `appledb_rs` | `https://github.com/synacktiv/appledb_rs` |
| Structure/constants reference | XNU `mach-o/loader.h`, `osfmk/kern/cs_blobs.h` | local SDK headers |

---

## 9. Pitfalls Table

| Symptom | Cause | Fix |
|---|---|---|
| Entitlements empty on fat binary | `codesign` read another slice | `lipo -thin` first |
| `bad superblob magic` | code-signing ints read little-endian | use big-endian for all `cs_blobs` fields |
| `plistlib` parse error | payload is DER/ASN.1, not plist | read slot 7 and ASN.1-decode |
| Entitlements found but no path in image | blob inside `__LINKEDIT` of a cryptex/preboot volume | enumerate all mounted APFS volumes |
| FUSE mount empty or slow | `apfs-fuse` missing / non-root | install `apfs-fuse`, run with FUSE perms, mount read-only |
| ORM insert fails on IDs | SQLite `INTEGER PRIMARY KEY` vs `i32`/`i64` mismatch | generate `i32` entities, cast at boundary |
| Duplicate rows after re-index | missing composite keys | use the many-to-many junction PKs shown in §6 |
