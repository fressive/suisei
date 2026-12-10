# Partitions, File Systems & Carving — Field Playbook

Operational procedures for offline examination of acquired disk images. All commands assume a **verified working copy** (never the original evidence) and read-only access unless explicitly stated.

## Preconditions & Ground Rules

| Requirement | Detail |
|---|---|
| Working copy | Bit-for-bit clone; keep the original write-protected. Run `sha256sum` before and after every session. |
| Tools | Sleuth Kit (`mmls`, `fsstat`, `fls`, `icat`, `blkls`, `tsk_recover`), `sgdisk`, `mount`, `exiftool`, `testdisk`, `photorec`, `foremost`/`scalpel`, `strings`, `bulk_extractor` |
| Mount policy | Prefer loop mount `ro,noatime` on a copy. For untrusted or journaled filesystems, avoid kernel mounting — parse with Sleuth Kit tooling (`fls`/`icat`) instead. |
| Sector size | Never assume 512. Probe it first; both MBR and GPT examples below are parameterized on this value. |
| Write discipline | Never run `Write` in TestDisk, never use `photorec` on the evidence image, never let `sgdisk --zap-all` touch the source. |

---

## Partition Table Triage

**When to use:** First step on any whole-disk image — you need the partition map, the logical sector size, and the unallocated ranges before touching any file system.

1. Identify the container type and sector size.
2. List the volume system.
3. Record every partition start LBA and length.
4. List unallocated ranges separately from allocated ones — hidden data usually lives in gaps.

```bash
file /path/to/image.dd
fdisk -l /path/to/image.dd            # sector size + partition table
mmls -b 512 /path/to/image.dd          # full volume listing; -b takes logical sector size
mmls -b 512 -A /path/to/image.dd       # unallocated ranges: report "Start" and "Length"
```

- On GPT images, `mmls` prints the protective MBR at 0 plus the GPT partition list; the primary header sits at LBA 1.
- Compare `fdisk -l` against `mmls`. Disagreement means a hybrid or hand-edited table — treat the layout as hostile.

---

## MBR (Master Boot Record)

**When to use:** Legacy BIOS systems, disks ≤2 TiB, or images whose LBA 0 carries a boot signature but no `EFI PART` at LBA 1.

Preconditions: MBR lives in the **first logical sector** (LBA 0) and is 512 bytes regardless of the disk's logical sector size.

### Sector layout

| Offset | Length | Contents |
|---|---|---|
| 0 (0x00) | 446 (0x1BE) | Boot code |
| 446 (0x1BE) | 16 (0x10) | Partition entry 1 |
| 462 (0x1CE) | 16 (0x10) | Partition entry 2 |
| 478 (0x1DE) | 16 (0x10) | Partition entry 3 |
| 494 (0x1EE) | 16 (0x10) | Partition entry 4 |
| 510 (0x1FE) | 2 (0x02) | Boot signature `0x55 0xAA` |
| 440 (0x1B8) | 4 | Windows Disk Signature (0–3 in some layouts; commonly 0x1B8) |

### 16-byte partition entry

| Offset | Length | Contents |
|---|---|---|
| 0 (0x00) | 1 | Active flag (`0x80` = bootable; at most one entry set) |
| 1 (0x01) | 1 | Start head |
| 2 (0x02) | 1 | Start sector (bits 0–5) + upper cylinder bits (6–7) |
| 3 (0x03) | 1 | Start cylinder, low 8 bits |
| 4 (0x04) | 1 | Partition type code (`0x83` = Linux, `0x07` = NTFS/exFAT, `0x0B`/`0x0C` = FAT32, `0xEE` = protective GPT) |
| 5 (0x05) | 1 | End head |
| 6 (0x06) | 1 | End sector (bits 0–5) + upper cylinder bits (6–7) |
| 7 (0x07) | 1 | End cylinder, low 8 bits |
| 8 (0x08) | 4 | Sectors preceding partition (LE) |
| 12 (0x0C) | 4 | Sectors in partition (LE) |

### Operational steps

1. Dump the MBR and check the boot signature.
2. Locate the Windows Disk Signature; changing it can stop Windows from booting.
3. Read the start LBA of the target partition, then mount by **byte offset** (`mount` takes bytes, not LBAs).

```bash
xxd -l 512 /path/to/image.dd | head -40        # boot code + entries + 55 AA
sudo mount -o ro,loop,offset=$((63 * 512)),noatime /path/to/image.dd /media/part/
```

> The `offset=$((63 * 512))` value is valid **only** for a 512-byte-sector image whose partition starts at LBA 63. Recompute as `start_LBA * sector_size` for any other layout.

Constraints worth carrying into a report:
- Maximum 4 primary entries; more partitions require an extended partition chain.
- 32-bit LBA fields cap addressability at ~2 TiB with 512-byte sectors.
- The boot code region may hold a disk signature that the OS depends on.

---

## GPT (GUID Partition Table)

**When to use:** UEFI systems, disks >2 TiB, any image where LBA 1 contains the `EFI PART` signature.

Preconditions: 64-bit LBA fields; logical sector size still governs byte-level offsets.

### Layout

| LBA | Contents |
|---|---|
| 0 | Protective MBR (`0xEE` type entry) — blocks old MBR tools from writing |
| 1 | Primary GPT header |
| 2–33 | Partition entry array (typically 128 entries × 128 bytes) |
| Last LBA | Backup entry array |
| Last LBA − 1 | Backup GPT header |

### GPT header (LBA 1)

| Offset | Length | Contents |
|---|---|---|
| 0 (0x00) | 8 | Signature `EFI PART` (`0x5452415020494645ULL` LE) |
| 8 (0x08) | 4 | Revision 1.0 = `00h 00h 01h 00h` (UEFI 2.8) |
| 12 (0x0C) | 4 | Header size in bytes (usually `5Ch 00h 00h 00h` = 92) |
| 16 (0x10) | 4 | CRC32 of header (offset 0..header size, this field zeroed during calculation) |
| 20 (0x14) | 4 | Reserved; must be zero |
| 24 (0x18) | 8 | Current LBA (location of this header copy) |
| 32 (0x20) | 8 | Backup LBA (location of the other header copy) |
| 40 (0x28) | 8 | First usable LBA |
| 48 (0x30) | 8 | Last usable LBA |
| 56 (0x38) | 16 | Disk GUID (mixed endian) |
| 72 (0x48) | 8 | Starting LBA of entry array (2 in primary copy) |
| 80 (0x50) | 4 | Number of partition entries |
| 84 (0x54) | 4 | Size of a single entry (usually `80h` = 128) |
| 88 (0x58) | 4 | CRC32 of the partition entries array |
| 92 (0x5C) | * | Reserved; must be zero for the rest of the block |

### GUID partition entry (LBA 2–33)

| Offset | Length | Contents |
|---|---|---|
| 0 (0x00) | 16 | Partition type GUID (mixed endian) |
| 16 (0x10) | 16 | Unique partition GUID (mixed endian) |
| 32 (0x20) | 8 | First LBA (LE) |
| 40 (0x28) | 8 | Last LBA (inclusive, usually odd) |
| 48 (0x30) | 8 | Attribute flags (bit 60 = read-only) |
| 56 (0x38) | 72 | Partition name, 36 UTF-16 LE code units |

### Operational steps

1. Verify the header signature and CRCs, and confirm main/backup agreement.
2. If the primary copy is invalid, validate the backup at the last LBA **before** any repair attempt on the working copy.
3. Note: a CRC detects inconsistency, it does not monitor or self-repair. A backup header may be legitimately stale after repartitioning — corroborate boundaries with file system structures, not the header alone.

```bash
xxd -s 512 -l 92 /path/to/disk.img            # primary header at LBA 1
sgdisk --verify /path/to/disk.img            # CRC + main/backup agreement
sgdisk --print /path/to/disk.img             # parsed partitions with type GUIDs
```

- Entry count is recorded in the header, not fixed by the specification; a common array holds 128 entries of 128 bytes.
- With 512-byte sectors the addressable ceiling is ~9.4 ZB.
- Hybrid MBR (LBA 0 boot code + GPT) exists on BIOS-booted GPT disks; the MBR bootloader must not assume 512-byte sectors.

---

## Data Outside the Partition Map

**When to use:** A deleted partition entry, a manually carved gap, or unexplained sectors where the user claims files existed.

Preconditions: verified raw working copy; `mmls`/`fsstat` take **sector offsets**, so pass the real logical sector size.

1. List unallocated ranges from `mmls -A`.
2. For each candidate gap start LBA, probe it as a file system.
3. If the gap start is not a file system boundary, fall back to TestDisk search.
4. Confirm any candidate with an actual file system structure before recovering — do not mistake GPT metadata sectors for a hidden volume.

```bash
mmls -b 512 -A disk.img                 # unallocated ranges: Start and Length
fsstat -b 512 -o 2048 disk.img          # replace 2048 with a candidate Start LBA
```

TestDisk procedure:
1. Open the image; select the disk and the correct partition table type.
2. **Analyse → Quick Search** over the whole disk.
3. If nothing is found, run **Deeper Search** (slower, may run hours).
4. Press **P** on a candidate to browse its files and confirm it is the real volume.
5. **Never select Write** on the evidence image; recover by copying files out or write to a separate destination.

---

## File System Identification

**When to use:** Before parsing metadata or carving — the right tool and interpretation depend on the file system.

```bash
fsstat -b 512 -o <start_LBA> disk.img     # type, block size, cluster size, volume metadata
file -s <start_LBA * sector_size> disk.img
blkid -p -o <start_LBA * sector_size> disk.img
```

### Windows file systems and their vintages

| File system | Associated Windows releases |
|---|---|
| FAT12/16 | MS-DOS, Win95/98/NT/2000 |
| FAT32 | 95/2000/XP/2003/Vista/7/8/10 |
| exFAT | 2008/2012/2016/Vista/7/8/10 |
| NTFS | XP/2003/2008/2012/Vista/7/8/10 |
| ReFS | 2012/2016 |

### FAT

**When to use:** Removable media, legacy boot volumes, camera cards, cross-platform shares.

Key facts:
- The allocation table sits at the volume start; a volume normally holds **two FAT copies**, though the BPB permits one.
- FAT12/16 keep the root directory in a fixed region; FAT32 stores it in the data area at the cluster named by `BPB_RootClus`.
- Cluster size = `BPB_BytsPerSec × BPB_SecPerClus` — not necessarily 512 bytes.
- FAT type is derived from the **number of data clusters**, not from a version string in the boot sector.
- The 32-bit size field caps a regular file at 2³²−1 bytes (just under 4 GiB).

| FAT type | Data cluster count |
|---|---|
| FAT12 | fewer than 4,085 |
| FAT16 | 4,085 – 65,524 |
| FAT32 | 65,525 or more (only 28 of 32 FAT entry bits carry the cluster number) |

Root directory entries in FAT12/16 carry: name (8 chars), attributes, creation/modification/last-access dates, first-cluster pointer, and file size.

### EXT

**When to use:** Linux targets.

- **ext2** — non-journaling; typical for small, mostly-static partitions such as `/boot`.
- **ext3/ext4** — journaling; default for general-purpose partitions.

Journaling means the on-disk state can differ from the last consistent state; prefer Sleuth Kit parsing over a kernel mount when the image is untrusted.

---

## Metadata Extraction

**When to use:** The artifact's own metadata often identifies authorship, timeline, device, or location without touching the payload.

Common metadata classes: title, producing application and version, author, creation and modification timestamps, camera model, GPS coordinates, image dimensions.

```bash
exiftool -a -u -g1 /path/to/file.docx              # all groups, duplicated tags resolved
exiftool -r -ext jpg -ext png -ext docx /case/     # recursive sweep across a directory
exiftool -T -FileName -CreateDate -GPSLatitude -GPSLongitude -Make -Model /case/
```

- `exiftool` writes in place only with the `-overwrite_original` flag — omit it to stay safe.
- `Metadiver` (Windows GUI) is an alternative when triaging large collections interactively.

---

## Deleted File Recovery

**When to use:** The question is whether a file existed and what it contained, even after deletion.

Rationale: on most file systems, deletion marks metadata as free but leaves the data blocks and the metadata records themselves in place (e.g. NTFS `$MFT`, directory index `$I30`). The OS also keeps change journals, backups, and shadow copies.

### Metadata-record recovery (NTFS)

```bash
fls -r -p -o <start_LBA> disk.img            # recursive, with full paths
fls -m / -o <start_LBA> disk.img              # include MFT entry numbers
istat -o <start_LBA> disk.img <inode>         # MFT record detail: times, sizes, runs
icat -o <start_LBA> disk.img <inode> > /out/file.bin
blkls -o <start_LBA> disk.img > /out/unalloc.bin    # dump unallocated space
```

### Journal / log recovery

```bash
# NTFS USN journal (on-disk, requires volume access)
python3 usn.py --image disk.img --partition 1
# NTFS $LOGFILE (transaction log)
icat -o <start_LBA> disk.img 8 > $LOGFILE.bin
```

### Shadow copies and backups

```bash
vssadmin list shadows /for=C:          # live host
ls -la /var/lib/vmware/                # VMware snapshots (host access)
```

### Recycle Bin / application trash

```bash
fls -r -p -o <start_LBA> disk.img | grep -i -E '\$Recycle\.Bin|trash|\.Trash-'
```

---

## File Carving

**When to use:** The file system metadata is gone, damaged, or the file's content was overwritten in place.

Three carving strategies, in increasing order of cost:
1. **Header/footer signature carving** — fastest, assumes contiguous layout.
2. **Structure-aware carving** — understands internal format (e.g. ZIP central directory).
3. **Content-based carving** — statistical/entropy matching; slowest, no signature dependency.

Precondition/limitation: naive signature carving returns only a fragment when a file is split across non-contiguous clusters. This is not absolute — PhotoRec's `Paranoid → bruteforce` mode is CPU-intensive but can rejoin fragmented JPEGs, and format-aware fragment reassembly recovers other supported types.

```bash
# PhotoRec — interactive; select the unpartitioned space, choose file types, output to a DIFFERENT medium
photorec /d /out/recov /cmd disk.img search

# foremost — signature based, by extension
foremost -t all -i disk.img -o /out/foremost/

# scalpel — signature based, configurable carving config
scalpel -c scalpel.conf disk.img -o /out/scalpel/

# bulk_extractor — content scanning, finds strings across the raw volume
bulk_extractor -o /out/bulk -S 6 disk.img
```

```bash
# carve then triage by extension
find /out/recov -type f | sed 's/.*\.//' | tr 'A-Z' 'a-z' | sort | uniq -c | sort -rn | head -40
file /out/recov/* | grep -v -i 'empty\|ASCII text' | head -50
```

---

## Data Stream Carving

**When to use:** You need the content of a deleted log or record, not a whole file. Complete-file carving will miss it.

Difference from file carving: instead of matching file boundaries, match **payload tokens** — URLs, IPs, credentials, email addresses, registry paths, coin addresses.

```bash
# Token extraction with strings, restricted to useful encodings
strings -a -n 8 disk.img | grep -E -i 'https?://[^ ]+' | sort -u > /out/urls.txt
strings -a -el disk.img > /out/utf16_strings.txt      # UTF-16LE, common in Windows artifacts

# IP addresses and credentials
strings -a disk.img | grep -E -o '\b([0-9]{1,3}\.){3}[0-9]{1,3}\b' | sort -u
grep -E -i -n 'passw|token|api[_-]?key|secret|BEGIN (RSA|OPENSSH) PRIVATE KEY' /out/utf16_strings.txt

# Browser / shell history structures
icat -o <start_LBA> disk.img <history_inode> | head -200
```

For large volumes, run a dedicated scanner (e.g. `bulk_extractor`, `hfind`, `srch_strings` from TSK) rather than a full-disk `strings` pass.

---

## Secure Deletion — What Remains

**When to use:** You suspect the actor deliberately wiped files and traces, and you need to confirm whether the wipe was effective.

A thorough wipe attempts to: overwrite file content with junk multiple times, remove the `$MFT` and `$LOGFILE` records of the file, and delete Volume Shadow Copies.

1. Enumerate residual traces despite the wipe attempt.
2. Check for overwritten-but-not-fully-copied residue in unallocated space (partial overwrites leave tails readable).
3. Confirm shadow copy removal and hunt for restoration artifacts (backup catalogs, recycle bin, USN journal, `$LogFile`).

```bash
# Residue in unallocated space after multi-pass overwrite
blkls -o <start_LBA> disk.img > /out/unalloc.bin
strings -a -n 8 /out/unalloc.bin | grep -i -E 'secret|passw|\.docx|PK\x03\x04' | head -100

# NTFS artifacts that often survive
icat -o <start_LBA> disk.img 8 > $LOGFILE.bin        # $LOGFILE
icat -o <start_LBA> disk.img 24 > $UsnJrnl.bin       # $UsnJrnl (file name + reason)

# Shadow copy presence on the live system
vssadmin list shadows
```

Also look for: secure-delete tool artifacts (e.g. `eraser`, `sdelete` logs), disk-level ATA Secure Erase evidence, encrypted containers whose keys were then discarded, and copies on synchronized cloud/backup targets.

---

## Reporting Notes

- State the logical sector size used for every LBA→byte conversion.
- Distinguish "no data present" from "data not recoverable with available tooling."
- Record tool versions and the exact offset/LBA basis for each finding.
- Preserve the original image hash alongside the working copy hash.
