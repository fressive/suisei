# Android Forensics Field Playbook

## Locked-Device Credential Access

**When to use:** Device is seized locked, and you need to determine which acquisition paths remain open before touching storage.

| Precondition | Requirement |
|---|---|
| ADB path | USB debugging previously enabled; workstation RSA key already authorized on the device; user must still unlock and confirm the prompt on-device |
| Biometric path | Biometrics enrolled and hardware present; legal authority covers compelled biometric use |
| Smudge path | Screen not cleaned, pattern (not PIN) used, few touches since last use |
| Brute-force tooling | Tool explicitly supports this model + Android build; retry/delay/wipe behavior understood |

Actions:

1. Confirm the legal/procedural basis for the examination and record which acquisition method you selected and why (model, Android version, patch level, pre-seizure configuration all factor in).
2. Check ADB viability: verify USB debugging was enabled and the acquisition host is already in the device's authorized list. If the workstation key is new, the device will prompt for confirmation and a human unlock is required — plan for that.
3. Assess biometric availability under the applicable rules; do not proceed without explicit authorization.
4. Attempt a smudge attack only if the pattern is a drawable gesture: hold the device at a low angle under oblique light, photograph residue, and test candidate traces on the screen itself. Note that later touches and any cleaning degrade the residue sharply.
5. If approved tooling supports this exact model and software build, use it for PIN/password/pattern recovery. Do not assume results transfer between devices.
6. Expect hardware-backed credential verification, retry backoff, and remote-wipe triggers; capture the device state before repeated attempts.

## Legacy ADB Backup Extraction

**When to use:** Target runs Android 11 or earlier and the legacy `adb backup` path is still available; you need a quick triage pull before a full image.

Preconditions: `adb` installed, USB debugging authorized on the host, `abe.jar` (Android Backup Extractor) available, `java` present.

```
adb backup -f file.backup -noapk <package>
java -jar abe.jar unpack file.backup file.tar
```

Actions:

1. Attempt `adb backup` against the package of interest. If the device rejects with a deprecation/unsupported error, record it and move on.
2. Unpack the `.backup` container to a `.tar`, then extract the tar.
3. Expect partial coverage: apps targeting API level 31 or later have their data excluded on Android 12 unless the app is debuggable. Record which packages returned empty or absent payloads.

## Root / Debug Shell Filesystem Acquisition

**When to use:** You have a root shell or physical debug access to a live device and need a verifiable copy of userdata storage.

Preconditions: confirmed root (`su`), sufficient free space on the destination volume for the image, and a validated block device (verified — never assumed).

Actions:

1. Inventory partitions and mounts before reading anything.

```
cat /proc/partitions
df /data
```

2. Identify the correct whole-device source from that inventory. Block names are hardware-dependent; `/dev/block/mmcblk0` is only correct when the partition table confirms it is the whole flash device.
3. Image only the verified source:

```
dd if=/dev/block/mmcblk0 of=/sdcard/blk0.img bs=4096
```

4. Treat `bs=4096` as a default, not a requirement — tune it for throughput on the actual device.
5. Hash the output and record the exact command, device identifiers, timestamps, and every change made during acquisition.

Do not apply these commands to a JTAG acquisition: JTAG reads through the hardware test-access interface with compatible equipment, and the pinout, chipset support, device state, and volatile vs. non-volatile target differences are model-specific. Use a validated per-model procedure and document the hardware path used.

## LiME Physical Memory Acquisition

**When to use:** You need RAM-resident artifacts (running processes, encryption keys in memory, network state) and the target kernel is compatible with a loadable LiME module.

Preconditions: `lime.ko` built against the exact target kernel; module loading permitted (no enforced module signing / kernel lockdown blocking it); root on device; adequate free space on the capture host; `netcat` on the host.

1. Push the module and forward the port:

```
adb push lime.ko /sdcard/lime.ko
adb forward tcp:4444 tcp:4444
adb shell
su
insmod /sdcard/lime.ko "path=tcp:4444 format=lime"
```

2. Capture the stream on the examination host:

```
nc localhost 4444 > ram.lime
```

3. Alternative: write directly to device storage with `path=/sdcard/ram.lime`. This mutates device storage and requires sufficient free space — record the side effect explicitly and hash the resulting image.
4. If the module refuses to load, capture the `insmod` error: it usually means kernel version mismatch, enforced module signature, or kernel lockdown.

## Acquisition Documentation Checklist

| Item | Value to record |
|---|---|
| Device identifiers | Make, model, IMEI/serial, Android version, build fingerprint, patch level |
| Method | ADB backup / root dd / LiME / JTAG / credential access |
| Commands | Exact command strings as executed |
| Source | Verified block device path or capture interface |
| Destination | Output file path and media |
| Integrity | SHA-256 of each acquired image |
| Timing | Start/end timestamps (UTC), operator, location |
| Side effects | Files written to device, modules loaded, wipe attempts, unlocked state |
