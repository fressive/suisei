# Image Acquisition & Mount — Field Playbook

Operate on verified copies only. The source device stays write-blocked; every downstream step runs against a working copy whose hash matches the acquisition baseline.

## Evidence handling preconditions

Before touching any tool, capture and store the following in the case log:

| Field | Why it matters |
|---|---|
| Source make / model / serial / size | Chain-of-custody identifiability; disambiguates the correct disk |
| Tool + version | Reproducibility; behaviour differs across releases (AFF4 output support, `bufsz` semantics) |
| Acquisition timestamp (UTC) | Ordering relative to incident activity |
| Operator | Attribution |
| Destination path | Relocation integrity |
| Errors encountered | Completeness of the record |
| Acquisition hash + verification hash | Baseline for every later comparison |

Maintain two artifacts: an archive image (retained, unmodified) and a separate working copy used for analysis.

## dd

**When to use:** No acquisition tooling available; you need a bit-exact raw copy and can hash separately afterward.

`dd` gives no on-the-fly hashing — the hash is a separate step, so integrity is only proven after the copy completes.

```
# Generate a raw, bit-by-bit image (no on-the-fly hashing)
dd if=/dev/sdb of=disk.img bs=4M status=progress conv=noerror,sync
# Verify integrity afterwards
sha256sum disk.img > disk.img.sha256
```

`conv=noerror,sync` keeps a damaged area from aborting the run and pads short reads. It does not guarantee a clean image — record any read errors separately.

## dc3dd / dcfldd

**When to use:** You want `dd` semantics plus built-in hashing, output verification, split output and error logging.

Each option is a separate operand: `hof=` is the hash-verified output path, while `hash=`, `hlog=`, `log=` and `bufsz=` are independent. `hof=` is the one that matters for a verified write.

```
sudo dc3dd if=/dev/sdc hof=/forensics/pc.img hash=sha256 \
hlog=/forensics/pc.hashes log=/forensics/pc.log bufsz=1M
```

## Guymager

**When to use:** GUI-driven acquisition on Linux; need multithreaded raw/DD, EWF or legacy AFF output.

In the acquisition dialog: enable SHA-256 **and** destination verification, then run with `sudo guymager`.

Caveat: AFF and AFF4 are distinct formats — Guymager does not advertise AFF4 output.

## AFF4 (Advanced Forensics Format 4)

**When to use:** You need a container with virtualized storage, arbitrary metadata, extensible compression and hashing, and sustained throughput.

The AFF4 v1.0 spec defines the container. The canonical C/C++ implementation uses `-i` for the source and `-o` for the AFF4 volume. Keep an external hash of the container as the acquisition baseline.

```
sudo aff4imager -i /dev/nvme0n1 -o /evidence/nvme.aff4
sha256sum /evidence/nvme.aff4 > /evidence/nvme.aff4.sha256
```

## FTK Imager

**When to use:** Standard for E01 acquisition with case metadata attached.

Current docs advertise raw/DD, E01 and AFF output with hash verification. Its AFF output is not AFF4 — label it accordingly.

```
ftkimager /dev/sdb evidence --e01 --case-number 1 --evidence-number 1 \
--description 'Laptop seizure 2025-07-22' --examiner 'AnalystName' --compress 6
```

## EWF tools (libewf)

**When to use:** Unattended/scripted EWF acquisition with case metadata and per-acquisition hashing.

| Flag | Meaning |
|---|---|
| `-u` | unattended mode |
| `-t` | target file/path |
| `-C` | case number |
| `-D` | case description |
| `-E` | evidence number |
| `-e` | examiner name |
| `-f` | format (e.g. `encase6`) |
| `-c` | compression (e.g. `deflate:best`) |
| `-d` | digest algorithm, e.g. `sha256` |
| `-l` | acquisition log (errors + digests) |

Verify the completed segment set before any analysis step.

```
sudo ewfacquire -u -t /forensics/evidence -C 1 -D 'Seizure 2025-07-22' \
-E 1 -e 'AnalystName' -f encase6 -c deflate:best -d sha256 \
-l /forensics/evidence.acquire.log /dev/sdb
ewfverify -d sha256 -l /forensics/evidence.verify.log /forensics/evidence.E01
```

## Imaging cloud disks

**When to use:** Target is a cloud block device; the provider offers snapshot-level collection.

A snapshot is a point-in-time collection source, not automatically an application-consistent image. An EBS snapshot omits data still cached in the guest. To improve consistency: pause writes, quiesce the application, and unmount the data volume (or stop the instance when its root volume is being captured and the response plan permits it).

```
aws ec2 create-snapshot --volume-id vol-01234567 \
--description 'IR-case-1234 web-server 2025-07-22'
```

A snapshot is not a file you copy to S3. To rebuild the block image without creating a volume: enumerate allocated blocks with `ListSnapshotBlocks`, fetch each 512 KiB block with `GetSnapshotBlock`, validate the returned checksum, and zero-fill block indexes absent from the sparse snapshot.

Azure: snapshot, mint a short-lived read-only SAS, download the VHD, revoke access, hash. Snapshot each disk independently unless the collection mechanism guarantees coordinated consistency.

```
snap=$(az snapshot create -g IR-RG -n case123-os --source "$disk_id" --query id -o tsv)
sas=$(az snapshot grant-access --ids "$snap" --access-level Read \
--duration-in-seconds 3600 --query accessSas -o tsv)
azcopy copy "$sas" case123-os.vhd
az snapshot revoke-access --ids "$snap"
sha256sum case123-os.vhd > case123-os.vhd.sha256
```

## Treat images as hostile input

**When to use:** Any image whose origin is attacker-influenced, or whose OS you cannot confirm.

A crafted filesystem can target host kernel partition/filesystem parsers. QEMU explicitly warns against attaching an untrusted guest image to host NBD; libguestfs says never mount an untrusted guest filesystem with loop or kpartx.

Preferred path: `guestmount` — parses and mounts the guest inside a small appliance and exposes files over FUSE. Force the known format rather than relying on auto-detection, and keep the appliance side read-only.

```
mkdir -p /mnt/evidence
virt-filesystems --format=raw -a disk.img --all --long -h
guestmount --ro --format=raw -a disk.img -i /mnt/evidence
# Inspect/copy files, but never execute content from the image.
guestunmount /mnt/evidence
```

If the OS cannot be inferred, replace `-i` with an explicit guest device, e.g. `-m /dev/sda2`. For LUKS volumes use `--key` selectors — avoid placing a key literal in shell history.

## Choosing a direct host mount

**When to use:** Image is trusted, or you are inside a disposable analysis VM.

| Situation | Choice |
|---|---|
| Original partition table needed | Mount the whole disk |
| Only one volume needed | Mount the single partition image |
| Attach | Read-only, format forced |
| Filesystem | Read-only; use the filesystem-specific no-replay option |

`ro` alone does not stop ext3/ext4 journal replay — use `ro,noload` on dirty ext filesystems. XFS needs `norecovery` and read-only mode.

Use `mmls` when sector size is not 512 bytes or partition metadata is damaged; `-b` gives the true device-sector size.

## Raw images (dd, AFF4-extracted)

**When to use:** Working with a raw image and the partition layout must be established first.

```
# Identify partitions without attaching the image
mmls -b 512 disk.img

# Attach a known raw image read-only and force its format
sudo modprobe nbd max_part=16
sudo qemu-nbd --connect=/dev/nbd0 --read-only --format=raw disk.img
lsblk /dev/nbd0 -o NAME,SIZE,RO,TYPE,FSTYPE,LABEL,UUID

# Example ext4 partition: prevent journal replay
sudo mount -o ro,noload /dev/nbd0p2 /mnt/evidence
```

Detach when finished:

```
sudo umount /mnt/evidence
sudo qemu-nbd --disconnect /dev/nbd0
```

For qcow2, VMDK or VHD/VHDX, derive the format from trusted provenance or determine it inside the disposable analysis VM, then substitute `--format=qcow2` (etc.) for `--format=raw`. Host-side format auto-detection on untrusted input is not acceptable.

## EWF (E01/EWFX)

**When to use:** Evidence is in EWF container form; raw media is nested inside.

```
# Verify, then expose the embedded raw media stream
mkdir -p /mnt/ewf /mnt/evidence
ewfverify evidence.E01
ewfmount evidence.E01 /mnt/ewf

# ewf1 is raw media data; attach it explicitly as raw and read-only
sudo qemu-nbd --connect=/dev/nbd1 --read-only --format=raw /mnt/ewf/ewf1
# Example XFS partition
sudo mount -o ro,norecovery /dev/nbd1p1 /mnt/evidence
```

Filesystem-specific no-replay options: ext3/ext4 → `noload`; XFS → `norecovery` (read-only required).

`xmount` can present a virtual raw view, but that view still carries the original partition table — feed it into the same `mmls` / `guestmount` / read-only NBD workflow rather than mounting the whole-disk file as a filesystem.

```
mkdir -p /tmp/raw_mount
xmount --in aewf evidence.E?? --out raw /tmp/raw_mount
mmls /tmp/raw_mount/evidence.dd
```

## BitLocker volumes

**When to use:** Encrypted Windows BitLocker volume inside an acquired image.

Read-only at both layers. `-u` with no value prompts for the password, keeping it out of process arguments and shell history.

```
mkdir -p /mnt/bitlocker /mnt/evidence
sudo dislocker -r -V /dev/nbd0p3 -u -- /mnt/bitlocker
sudo mount -o loop,ro /mnt/bitlocker/dislocker-file /mnt/evidence
```

For LUKS or LVM, prefer `guestmount -i --ro`: the appliance understands common encrypted and logical-volume layouts without activating a foreign volume group on the host.

## kpartx helpers

**When to use:** Direct device-mapper mapping is justified (trusted image, disposable VM). Not appropriate for hostile images — `kpartx` creates host device-mapper nodes.

When used, add `-r` for read-only mappings and remove mappings by passing the same image path used to create them.

```
sudo kpartx -arv disk.img
sudo mount -o ro,noload /dev/mapper/loop0p2 /mnt/evidence
sudo umount /mnt/evidence
sudo kpartx -dv disk.img
```

## Common mount errors and fixes

| Error | Typical cause | Safe next step |
|---|---|---|
| `cannot mount ... read-only` | Dirty journaled filesystem | Apply the filesystem-specific no-replay option (e.g. ext4 `ro,noload`) |
| `bad superblock ...` | Wrong partition/sector offset or damaged filesystem | Confirm sector size and offset with `mmls`; run `fsck -n` only on a verified copy |
| `unknown filesystem type 'LVM2_member'` | Selected partition is an LVM physical volume | Let libguestfs inspect it, or isolate manual LVM activation in a disposable VM |

## Clean-up

**When to use:** Always, after every mount session — and before any device reuse.

Order matters: unmount filesystems before disconnecting their backing devices. Also tear down the FUSE layer (EWF/xMount) and any crypt or device-mapper mappings you created.

```
sudo umount /mnt/evidence
sudo qemu-nbd --disconnect /dev/nbd0 # or /dev/nbd1
fusermount -u /mnt/ewf # when ewfmount was used
# fusermount -u /tmp/raw_mount # when xmount was used
```
