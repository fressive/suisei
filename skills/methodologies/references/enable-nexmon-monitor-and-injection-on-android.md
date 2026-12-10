## Pre-flight verification

**When to use:** Before flashing anything or debugging Hijacker/aircrack-ng, to confirm the handset actually loaded the expected firmware, driver, and security posture.

Actions:

1. Obtain a root shell.
2. Record SELinux state, NexMon utility version, and Android Wi-Fi driver/firmware properties before touching the radio.

```
# Open the root shell required by the Android radio tools.
su
# Check whether SELinux is enforcing.
getenforce
# Print the installed Nexmon utility version.
nexutil -V
# Inspect Android Wi-Fi driver and firmware properties.
getprop | grep -E 'vendor.wlan|wlan\.driver|wlan\.firmware|wifi\.interface'
```

3. Interpret the result against the published patch coverage:

| Observation | Meaning |
|---|---|
| `bcm4375b1` on 18.38.18 (Galaxy S10) | Published monitor/injection patch exists |
| `bcm4375b1` on 18.41.8.9 (Galaxy S20) | Published monitor/injection patch exists |
| `bcm4375b1` on 18.41.113 or 18.41.117 | Raw firmware blob present upstream, but no matching Android monitor/injection patch — porting required |
| `nexutil -V` shows expected version but capture yields zero frames | Driver/firmware ABI mismatch — treat version as a necessary check, not proof |
| `getenforce` = Enforcing | Helper ioctls may be blocked; scope policy narrowly to a dedicated test phone |

4. Note that model name alone is insufficient: chipset, firmware revision, driver ABI, and device integration must all match a published or correctly ported patch.

Preconditions:

- Android handset with supported Broadcom/Cypress chipset (BCM4358 / BCM4359 / BCM43596 / BCM4375B1).
- Root with Magisk ≥ 24.
- BusyBox present (most ROMs/NetHunter include it).
- NexMon Magisk ZIP or self-compiled patch providing `/system/lib*/libnexmon.so` and `/system/xbin/nexutil`.
- Hijacker ≥ 1.7 (arm/arm64) if the GUI path is used.
- Optional Kali NetHunter or other Linux chroot for classic wireless tooling.
- Recovery access confirmed before modifying the radio stack.

## Flashing the NexMon patch

**When to use:** The device passes pre-flight checks and needs patched firmware installed; a matching chipset name is not sufficient.

Actions:

1. Download the ZIP matching the exact device *and* firmware revision (example: `nexmon-s10.zip`).
2. Back up the original boot/firmware state and confirm a tested recovery path.
3. In Magisk: Modules → Install from storage → select the ZIP → reboot. The module copies `libnexmon.so` into `/data/adb/modules/*/lib*/` and applies correct SELinux labels.
4. Verify the installation and record checksums.

```
# Locate the installed Nexmon library and verify its SELinux label.
ls -lZ $(find / -name libnexmon.so 2>/dev/null)
# Record the checksum of the active nexutil binary.
sha1sum $(which nexutil)
```

## Hijacker configuration

**When to use:** A supported, patched device where GUI-driven scans are preferred; note the upstream project is discontinued, so manual `nexutil` calls are usually easier to troubleshoot on newer Android builds.

Actions:

1. Open Hijacker Settings → Advanced.
2. Set the prefix to the NexMon preload library shipped by your module.
3. Set the monitor-mode enable and disable entries.
4. Enable "Start monitor mode on airodump start" so scans run in native monitor mode on `wlan0` (there is normally no separate `wlan0mon`).
5. If Hijacker errors at launch, create its storage directory and reopen the app.

```
Prefix:
# Configure the Nexmon preload library used by Hijacker.
LD_PRELOAD=/data/user/0/com.hijacker/files/lib/libnexmon.so

Enable monitor mode:
# Disable Android Wi-Fi management before controlling the radio directly.
svc wifi disable; sleep 2; ifconfig wlan0 up; nexutil -s0x613 -i -v2

Disable monitor mode:
# Disable Nexmon monitor mode and prepare to restore Wi-Fi.
nexutil -m0; svc wifi enable
```

```
# Create the directory used to store Hijacker captures.
mkdir -p /storage/emulated/0/Hijacker
```

## nexutil flag reference

**When to use:** Reading or adapting the monitor-mode commands; use the exact semantics rather than assumptions about firmware internals.

| Flag | Effect |
|---|---|
| `-s0x613` | Select custom set-command/ioctl number `0x613` (hex prefix parsed) |
| `-i` | Interpret the custom-command value as an integer |
| `-v2` | Supply integer value `2` to the selected custom command |
| `-m2` | Enable monitor mode via nexutil's dedicated monitor option (upstream flow) |
| `-m0` | Set monitor mode value `0`, returning to managed mode |
| `-k<chanspec>` | Set the chanspec; string forms such as `6/20` or `36/80` are accepted |

The parser does not define the firmware-specific meaning of custom command `0x613`; do not label it `FCAP_FRAME_INJECTION` without verifying the exact patch source. The `-s0x613 -i -v2` sequence comes from the Kali Galaxy S10 guide; the upstream `-m2` path is a separate flow.

## Manual monitor-mode activation

**When to use:** Individual pre-flight checks succeeded and you need to bypass the GUI, or you are troubleshooting firmware control versus tool problems.

Actions:

1. Disable Android Wi-Fi management and let the framework release the interface.
2. Bring the wireless interface up.
3. Request monitor mode.
4. Validate capture before opening attack tooling.
5. Pin the chanspec manually if only one band or channel appears.
6. Restore normal Wi-Fi when finished.

```
# Open the root shell required by the Android radio tools.
su
# Disable Android Wi-Fi management before controlling the radio directly.
svc wifi disable
# Wait for Android Wi-Fi services to release the interface.
sleep 2
# Bring the Android wireless interface up.
ifconfig wlan0 up
# Enable monitor mode using this NexMon build.
nexutil -m2
# Capture frames through the ioctl compatibility layer.
LD_PRELOAD=/path/to/libfakeioctl.so tcpdump -i wlan0 -c 20
# Optional: force a chanspec if only one band/channel appears
nexutil -k6/20
# Tune the radio to channel 36 at 80 MHz.
nexutil -k36/80
```

S10-guide equivalent one-liner:

```
# S10 guide monitor-mode setup command
svc wifi disable && sleep 2 && ifconfig wlan0 up && nexutil -s0x613 -i -v2

# Disable and return to normal Wi-Fi
nexutil -m0 && svc wifi enable
```

Prefer the upstream-documented `-m2` flow for passive monitor mode; omitting the S10-specific custom command is not equivalent on every patched firmware.

Validation notes:

- `nexutil -m2` is the fastest passive-monitor sanity check. Validate by receiving raw 802.11/radiotap frames — the interface type reported by `iw` does not reliably represent firmware NexMon mode on every Android integration.
- Expect to use `wlan0` directly; many Android builds never create `wlan0mon`.
- Some recent S10 NetHunter builds keep scanning on the band/channel Android was using; if 5 GHz results look incomplete, restart the scan or pin the chanspec.

## LD_PRELOAD library selection

**When to use:** A tool behaves differently depending on the preloaded helper, or capture tooling returns no frames; try both names before assuming the patch is broken.

| Context | Preload library |
|---|---|
| Upstream NexMon documentation | `libfakeioctl.so` |
| Android/Magisk bundles, Hijacker examples | `libnexmon.so` |

```
# Run Airodump-ng through the Nexmon preload library.
LD_PRELOAD=/path/to/libnexmon.so airodump-ng wlan0
# Capture frames through the ioctl compatibility layer.
LD_PRELOAD=/path/to/libfakeioctl.so tcpdump -i wlan0
```

## Kali NetHunter / chroot integration

**When to use:** Classic Kali user-space tools must drive the patched internal radio instead of an external USB adapter.

Actions:

1. Copy the pre-built shared object into the chroot.
2. Enable monitor mode from the Android host (manual `nexutil` sequence or via Hijacker).
3. Enter the chroot, export the preload, and run the wireless tool against `wlan0`.
4. Disable monitor mode from Android when finished.

```
# Install the Nexmon preload helper inside the Kali chroot.
cp /sdcard/Download/kalilibnexmon.so /lib/
```

```
# Open a root shell inside the Kali environment.
sudo su
# Preload the Nexmon compatibility library for subsequent tools.
export LD_PRELOAD=/lib/kalilibnexmon.so
# Start the selected wireless workflow on the internal radio.
wifite -i wlan0 # or aircrack-ng, mdk4 …
```

## Porting the patch to newer firmware

**When to use:** `nexutil -V` reports a `bcm4375b1` firmware newer than the flashed patch (e.g. 18.41.113 / 18.41.117). The failure is firmware porting, not a GUI problem.

Actions:

1. Confirm the gap: upstream ships raw firmware blobs for `18_41_113_sta` and `18_41_117_sta`, but `patches/bcm4375b1/` contains only `18_38_18_sta` and `18_41_8_9_sta`. A newer blob alone is not a patch.
2. Copy the closest working patch directory — normally `patches/bcm4375b1/18_41_8_9_sta` — as the base.
3. Rebase patch and wrapper addresses with BinDiff or IDA.
4. Review each of the following files for address/semantics updates:
   - `version.mk`
   - `patch.ld`
   - `include/local_wrapper.h`
   - `src/local_wrapper.c`
   - `src/ioctl.c`
   - `src/monitormode.c`
   - `src/injection.c`
   - related wrapper/version sources
5. On Android 12+ / One UI 4+ era ROMs, expect driver/firmware ABI changes to break monitor mode even when Wi-Fi comes up and `nexutil -V` matches. Treat community work for 18.41.117 as device- and ROM-specific until capture *and* injection are validated on the exact build.

## Injection validation

**When to use:** Before running attack tooling — monitor mode and injection are separate capabilities, and a visible beacon proves receive support only.

Actions:

1. Confirm passive capture on the intended band/channel first.
2. Use a second receiver plus `aireplay-ng --test`, or a purpose-built injection test, to prove transmitted frames preserve required fields.
3. Distinguish frames actually radiated from frames merely queued by the tool.
4. Expect specialized tooling to exceed the patch's semantics: `hcxdumptool`, Scapy, `mdk4`, and research PoCs may require capabilities a preload shim or firmware patch does not provide.
5. Keep technique boundaries in mind: capturing a SAE exchange does not make it offline-crackable like a WPA2-PSK handshake; rogue-AP mode may require leaving NexMon monitor mode and depends on separate AP-mode support.

## Troubleshooting

**When to use:** Monitor mode or capture fails after a successful flash; use the symptom to localize the fault before re-patching.

| Symptom | Cause / Action |
|---|---|
| Device or resource busy | Android Wi-Fi service still owns the interface — run `svc wifi disable` first |
| `nexutil: ioctl(PRIV_MAGIC) failed` | Library not pre-loaded — re-check `LD_PRELOAD` path |
| `nexutil -m2` succeeds but no raw 802.11/radiotap frames | Firmware/driver mismatch (e.g. 18.41.8.9 patch on 18.41.113+). `iw` may still report managed; use captured frame format as the decisive check |
| airodump-ng / tcpdump starts cleanly, captures zero frames | Wrong patched firmware for the running ROM, or channel mismatch |
| Patch seems installed, nothing changes | Wrong firmware search path — check `/vendor/etc/wifi`, `/vendor/firmware`, `/system/etc/firmware`. Right blob in wrong location = stock behavior plus confusing `nexutil` output |
| Injection works but no packets captured | ROM hard-blocks channels — set chanspec explicitly with `nexutil -k6/20`, `nexutil -k36/80`, before falling back to `iwconfig wlan0 channel` |
| SELinux blocks the helper | Fix module file context and add the minimum policy rule on the dedicated test device; use global Permissive only as a short diagnostic, then restore enforcement |

## Assessment checklist

**When to use:** Final go/no-go gate before relying on the patched handset as an assessment platform.

- [ ] Phone model, Broadcom chipset, Android build, kernel, and exact firmware blob all match a supported NexMon patch.
- [ ] Original boot/firmware state backed up and a tested recovery path confirmed.
- [ ] Root/Magisk, SELinux, and module state recorded; expected patched firmware/driver verified loaded after reboot.
- [ ] Monitor mode, channel selection, radiotap headers, and packet capture confirmed against a known nearby AP.
- [ ] Injection validated against a controlled receiver, distinguishing transmitted frames from queued frames.
- [ ] Correct `LD_PRELOAD` library name and path verified inside Android, NetHunter, or the selected chroot.
- [ ] Android Wi-Fi services confirmed not to retune or reclaim the interface during capture; internal client connection intentionally separated.
- [ ] Thermal, battery, and storage behavior tested for the expected capture duration; PCAP timestamps preserved accurately.
- [ ] Unsupported/newer ROM behavior documented; original firmware restored rather than relying on an unstable patch.
- [ ] Firmware search path confirmed correct on the target ROM before concluding a patch failed.
