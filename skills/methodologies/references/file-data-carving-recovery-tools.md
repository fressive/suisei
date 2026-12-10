# File/Data Carving & Recovery — Field Playbook

## Operating Rules

- **Always carve a verified copy, never the original device.** Hash the image after acquisition and re-verify before every carving pass.
- Every output directory must live on a **separate volume** from the evidence image.
- If a tool reports a file in `PROMISING` status, or the file merely "has an expected extension", that is **not** proof of complete recovery — validate content before use.
- Legacy write-up commands drift from current tool CLIs. Check `--version` before following any recipe.

| Need | Tool | Mode |
|---|---|---|
| Full disk image + filesystem metadata | The Sleuth Kit `tsk_recover` | metadata-first |
| Known file types, contiguous | Foremost / Scalpel | signature |
| Fragmented / split files | Scalpel3 | signature + block validators |
| Network artefacts, pcap, strings | Bulk Extractor 2.x | multi-scanner |
| Embedded content in firmware/binaries | Binwalk v3 | signature + extract |
| AES key material (TrueCrypt/BitLocker) | FindAES | key-schedule search |
| Unstable physical media | ddrescue + ddrescueview | imaging |
| Journal-based EXT undelete | extundelete / ext4magic | filesystem-aware |
| Triage of carved artefacts | YARA-X (`yr`) | rule matching |
| Unknown binary structure | binvis | visualisation |

---

## Acquisition: Imaging Unstable Drives

**When to use:** The physical drive is unstable (clicking, timeouts, I/O errors). Image first, carve the image only.

**Preconditions:** Source device must not be mounted. Root privileges. Debian-family package names differ elsewhere (`gddrescue`).

1. Install tooling.
```bash
sudo apt install gddrescue ddrescueview
```
2. First pass — grab everything readable without retrying bad areas.
```bash
sudo ddrescue -f -n /dev/sdX suspect.img suspect.log
```
3. Second pass — aggressive retry of remaining bad areas, 3 attempts per sector.
```bash
sudo ddrescue -d -r3 /dev/sdX suspect.img suspect.log
```
4. Visualise the map (green = good, red = bad) and record the bad-sector count.
```bash
ddrescueview suspect.log
```
5. **Tuning:** `--cluster-size` sets how many sectors are copied per pass; reduce it for slow drives (e.g. `--cluster-size=1`).

---

## Metadata-First Recovery (tsk_recover)

**When to use:** Volume metadata is still parseable — do this *before* raw signature carving, since it preserves filesystem-derived names and paths that header/footer carving cannot.

**Preconditions:** Sleuth Kit installed. Input is either a whole-disk image (then you must supply the partition offset) or a partition image (then omit the offset).

1. Install and locate the partition start sector.
```bash
sudo apt install sleuthkit
mmls disk.img   # note the start sector, e.g. 2048
```
2. Create output targets.
```bash
mkdir recovered-deleted recovered-all
```
3. Export unallocated (deleted) files — **whole-disk image**: pass the sector offset to `-o` (sector value, *not* bytes).
```bash
tsk_recover -o 2048 disk.img recovered-deleted/
```
4. Export both allocated and deleted files.
```bash
tsk_recover -e -o 2048 disk.img recovered-all/
```
5. **Partition image:** drop `-o` entirely.
```bash
tsk_recover -e partition.img recovered-all/
```
6. Fall through to Foremost/Scalpel/PhotoRec for entries with missing or unusable metadata.

---

## Signature Carving: Foremost

**When to use:** You want fast recovery of specific known file types from an image or a raw file.

**Preconditions:** Config at `/etc/foremost.conf`. If you uncomment nothing, Foremost uses its default configured types — commenting out a type *disables* it, so enable the types you need.

1. Install.
```bash
sudo apt-get install foremost
```
2. Edit `/etc/foremost.conf` and uncomment the file types you want to search for.
3. Run with verbose logging.
```bash
foremost -v -i file.img -o output
```
4. Recovered files land under `output/`.

---

## Signature Carving: Scalpel

**When to use:** Same class of task as Foremost, with a different signature set and config layout.

**Preconditions:** Config at `/etc/scalpel/scalpel.conf`; the file types you want must be uncommented there.

1. Install.
```bash
sudo apt-get install scalpel
```
2. Edit `/etc/scalpel/scalpel.conf`, uncomment the desired file types.
3. Carve.
```bash
scalpel file.img -o output
```

---

## Fragmented Carving: Scalpel3

**When to use:** Metadata-first recovery and contiguous carvers left split files incomplete. Scalpel3 reassembles supported formats using file/block validators.

**Preconditions:** Separate codebase from the legacy `scalpel` binary. Requires a **blockmap** built with the *same* block size used for carving — use the filesystem cluster size from `fsstat` when known, otherwise establish a defensible value before scanning. Run against a verified copy; output on a separate volume.

1. Fetch and initialize.
```bash
git clone https://github.com/nolaforensix/scalpel3-release.git
cd scalpel3-release && ./init_scalpel3.sh && cd src
```
2. Build the blockmap with the chosen block size.
```bash
./crblockmap -q 4096 /evidence/partition.img /analysis/partition.blockmap
```
3. Carve.
```bash
./scalpel3 -Y cpu -q 4096 -w -b -o /analysis/scalpel3 \
/evidence/partition.img /analysis/partition.blockmap
```
4. **Flags:** `-w` retains `PROMISING` candidates alongside validated ones; `-b` writes blockvectors to reconstruct/verify layout. Replace `4096` with your selected block size.
5. Validate every recovered file's content before use — extension match and `PROMISING` status are not proof.

---

## Multi-Scanner Extraction: Bulk Extractor 2.x

**When to use:** You need pcap fragments, network artefacts (URLs, domains, IPs, MACs, e-mails) and many other object types carved in parallel from an image.

**Preconditions:** Ships in Kali. Source build of v2.1.1 requires C++17. `jpeg_carve_mode=2` carves all contiguous JPEGs.

1. Build from source.
```bash
git clone --branch v2.1.1 --recurse-submodules https://github.com/simsong/bulk_extractor.git
cd bulk_extractor
./bootstrap.sh
./configure
make -j"$(nproc)"
sudo make install
```
2. Scan an image with JPEG carving.
```bash
bulk_extractor -o out_folder -S jpeg_carve_mode=2 /evidence/disk.img
```
3. Diff two runs / read the report.
```bash
python bulk_diff.py
python bulk_extractor_reader.py
```

---

## Embedded Content: Binwalk v3

**When to use:** Binary or firmware contains embedded content you want identified or extracted.

**Preconditions:** v3 is a Rust rewrite. `cargo install binwalk` gives the CLI **only** — external extractors are separate; use the project's Docker build when all extractors are required.

**Security note:** Versions **2.1.2b through 2.3.3** are affected by a path traversal vulnerability (CVE-2022-4510), and the advisory lists **no patched pip release**. Do not extract untrusted samples with affected releases; isolate the tool in a container or run it as a non-privileged UID.

1. Install.
```bash
cargo install binwalk   # CLI only; install extractors separately
```
2. Identify embedded content.
```bash
binwalk firmware.bin
```
3. Extract recognised objects.
```bash
binwalk -e firmware.bin
```
4. Carve known and unknown objects.
```bash
binwalk -c -d carved firmware.bin
```
5. Extract and recursively (Matryoshka) scan.
```bash
binwalk -Me -d extracted firmware.bin
```
6. Emit a log/report.
```bash
binwalk -e -l results.json firmware.bin
```
7. **Version check:** the legacy v2 `--dd='.*'` recipe is **not** the v3 equivalent of `-c`. Run `binwalk --version` before applying old CTF/write-up commands.

---

## AES Key Material Search: FindAES

**When to use:** You suspect AES key material in an image (TrueCrypt volumes, BitLocker) and need the key.

**Preconditions:** FindAES binary; target is an image or volume blob.

1. Obtain FindAES from its project page.
2. Point it at the target and let it search for 128/192/256-bit AES key schedules.
3. Candidate keys are reported for verification against the suspected container.

---

## Filesystem-Aware Undelete (EXT3/4)

**When to use:** Source filesystem is Linux EXT-based and you want recently deleted files recovered without full carving.

**Preconditions:** Filesystem must be unmounted, or operate on a read-only image. Metadata must still be present.

1. Journal-based undelete.
```bash
extundelete disk.img --restore-all
```
2. Multi-stage ext4 recovery.
```bash
ext4magic disk.img -M -d ./recovered
```
3. **Compatibility:** ext4magic is abandoned; its project page warns current filesystems are no longer compatible with it. Treat it as best-effort.
4. **If the filesystem was mounted after the deletion**, data blocks may already be reused — fall back to Foremost/Scalpel.

---

## Forensic Case Manager: Autopsy

**When to use:** You want a GUI ingest workflow over a disk image to surface deleted/hidden files.

**Preconditions:** Autopsy is built for **disk images and other image types — not simple files**. A single extracted file will not ingest.

1. Download and install Autopsy.
2. Create a case, add the disk image as a data source, run ingest with the desired modules.
3. Review results under deleted files / file-system artifacts.

---

## Triage of Carved Artefacts: YARA-X

**When to use:** You have many carved objects and want to classify them by rule before manual review.

**Preconditions:** YARA-X is the Rust rewrite of YARA (introduced 2024); CLI binary is `yr`. Complex-loop and regex rules run significantly faster than in legacy YARA.

1. Scan a carved output tree recursively with 8 threads and metadata output.
```bash
yr scan --recursive --threads 8 --print-meta rules/index.yar out_folder/
```

---

## Binary Structure Exploration: binvis

**When to use:** You recovered an unknown binary and need to understand its layout before analysis — no prior knowledge of the format.

**Preconditions:** binvis installed; target is a sample file.

1. Open the sample and use the visual/active structure viewer.
2. Focus on specific portions of the sample; view multiple plots for different focus points.
3. Extract patterns for cryptanalysis.
4. Spot packer/encoder algorithms from signature shapes.
5. Identify steganography by regularity in the pattern plots.
6. Perform visual binary-diffing between two samples.
7. Follow up: run the steganography triage workflow to distinguish embedded/appended content from in-content hiding.

---

## Complementary Utilities

**When to use:** Quick triage of recovered artefacts.

1. View images in the terminal.
```bash
viu
```
2. Extract text from a recovered PDF.
```bash
pdftotext input.pdf output.txt
```
