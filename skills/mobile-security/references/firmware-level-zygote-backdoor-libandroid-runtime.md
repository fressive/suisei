# Android Firmware-Level Backdoors: libandroid_runtime Zygote Injection

## Firmware-Level Android Backdoor via libandroid_runtime Zygote Injection

### When to use

Use this playbook when you suspect a device executes attacker code inside every Zygote-forked app: a vendor/carrier firmware image under suspicion, a device that self-restores a replaced system library, apps whose processes show unexplained native mappings, or a factory reset that does not clear the compromise.

### Model in one table

| Layer | What it is | Why it matters |
|---|---|---|
| Tampered `/system/lib[64]/libandroid_runtime.so` | Hooked `android.util.Log.println_native` | Every Zygote child inherits the implant and runs it under its own UID/SELinux domain |
| `libVndxUtils.a` (static) | Malicious lib linked into `libandroid_runtime.so` at build time | The dropper hook source; absent from legitimate vendor builds |
| RC4 blob → `classes.jar` | Decrypted DEX dropped to dalvik-cache | On-disk artifact of the dropper chain |
| `AKServer` in `system_server` | Privileged central component | Centralizes privilege bypass and module serving |
| `AKClient` in every app | Binder client receiving server handle | Lets the server load arbitrary DEX inside any chosen app process |
| Binder services | `com.action.SystemOptimizeService`, `com.action.SystemProtectService` | Client rendezvous and module download channels |
| C2 | Encrypted host discovery + delayed module delivery | Modules arrive ~2.5 months after activation, frustrating sandbox detonation |
| Watchdog daemon + patched recovery | Self-heal and re-seed on boot | Manual cleanup fails; reflashing is required |

---

## Injection scope: ABI, USAP, and process ancestry

### When to use

Before concluding "the whole device is infected" or "the device is clean," establish which Zygote variants actually carry the implant.

### Actions

1. Enumerate advertised ABIs — a 64-bit-only implant misses apps assigned to the 32-bit Zygote.
2. Enumerate all Zygote flavors and their children: `zygote`, `zygote64`, WebView Zygote, USAP pool.
3. Remember USAPs originate from Zygote, so preloaded malicious mappings are inherited when a pooled process is specialized for an app.
4. Do not equate "Zygote-wide" with "device-wide": native daemons started directly by `init` are not ordinary Zygote children. Confirm reach from the process tree and `/proc/<pid>/maps`.
5. A clean secondary ABI or a specialized Zygote explains a hook appearing in only a subset of apps.

```
adb shell getprop ro.product.cpu.abilist
adb shell 'ps -A -o PID,PPID,NAME | grep -E "zygote|usap"'
adb shell 'for f in /system/lib/libandroid_runtime.so /system/lib64/libandroid_runtime.so; do [ -r "$f" ] && sha256sum "$f"; done'
```

---

## Firmware image extraction and static audit

### When to use

Use for images shipped as Android sparse `super.img`, or whenever you need to diff the device's system partition against a trusted factory image.

### Preconditions

- `simg2img` and `lpunpack` on the analysis host; `lpunpack` requires a sparse or raw super image.
- A factory image for the exact SKU, region, build fingerprint, and active slot.

### Actions

1. Convert sparse to raw if needed, then unpack dynamic partitions.
2. Extract both `lib64` and `lib` copies of `libandroid_runtime.so` and `libmedia_jni.so`.
3. Audit `println_native`: in AOSP it is a minimal JNI wrapper whose relevant job is calling `__android_log_buf_write`. Any extra helper call or added branch around this path is a review trigger.
4. Search for the high-signal strings below; legitimate builds do not contain them.
5. Diff extracted `system*.img` contents against the factory image, including `oat/odex/vdex` artifacts — restoring the `.so` may leave bytecode-level redirections active.
6. Compare hashes of privileged system APKs (launcher, facial-recognition utilities, OTA/update components) — recent firmware families used them as bootstrap or fallback footholds, so a "clean" shared library does not clear the image.

```
simg2img super.img super.raw
lpunpack super.raw
strings -a system/lib64/libandroid_runtime.so | rg 'AK_CPP|com.action.SystemOptimizeService|com.action.SystemProtectService|vndx_10x|com.ak.test.Main'
```

High-signal strings:

| String | Meaning |
|---|---|
| `AK_CPP` | Runtime log tag of the dropper |
| `com.action.SystemOptimizeService` | Binder rendezvous for clients |
| `com.action.SystemProtectService` | Binder rendezvous for downloaded modules |
| `system@framework@vndx_10x.jar@classes.jar` | Dropped DEX path |
| `com.ak.test.Main` | Loaded DEX entry point |

### Supply-chain placement note

The malicious static library is linked into `libandroid_runtime.so` during the vendor build, e.g. `vendor/mediatek/proprietary/external/libutils/arm[64]/libVndxUtils.a`. Audit the vendor tree, not only the shipped `.so`.

---

## Pre-root staging: SDK init hijack and PNG tail polyglot

### When to use

Use during APK triage when an app behaves benignly but persists, or when the app's first launch needs no user interaction.

### Actions

1. Inspect `Application.onCreate`, third-party SDK bootstrap paths, and native `JNI_OnLoad` handlers for asset reads that write `*.apk` / `*.jar` into the app sandbox.
2. For each PNG in `assets/`, locate the `IEND` marker and check for trailing bytes. Android decoders ignore trailing data.
3. If bytes right after `IEND` begin with a magic such as `CAFEBABE`, treat the image as a polyglot carrier for a Java class / JAR / APK payload.
4. Look for the carve-decrypt-load-delete sequence: the loader carves the tail into `enc.apk`, decrypts it into `h.apk`, loads it, then deletes staging files.

```
pngcheck -v suspicious.png
tail -c +1 suspicious.png | xxd | tail
binwalk -e suspicious.png
```

### Hunt heuristics

| Heuristic | Interpretation |
|---|---|
| PNG with high-entropy bytes after `IEND` | Encrypted payload appended to media asset |
| App writes `*.apk` / `*.jar` at first launch | Dynamic code load from assets |
| No permission prompt, no user action required | Tampered SDK init path (`auto-exec`) |

---

## Dropper path: native patch → RC4 → DexClassLoader

### When to use

Use when a device-side indicator suggests the dropper ran: the `classes.jar` path exists, or `AK_CPP` appears in logcat.

### Chain stages

| Stage | Detail |
|---|---|
| Hooked entry | Extra call inside `println_native` to `__log_check_tag_count` (injected static lib `libVndxUtils.a`) |
| Payload storage | RC4-encrypted blob embedded in the `.so` |
| Drop path | `/data/dalvik-cache/arm[64]/system@framework@vndx_10x.jar@classes.jar` |
| Load & execute | `DexClassLoader` loads the jar, invokes `com.ak.test.Main.main` |
| Anti-analysis | Aborts in Google/Sprint/T-Mobile system apps, or when kill-switch files exist |
| Role split | `system_server` → `AKServer`; any other app → `AKClient` |

### Actions

1. Pull the dropped artifact and confirm it is a DEX/JAR container.
2. Search logcat for the triage tag.
3. Note the role split: the server side is privileged, the client side is present in every app.

```
adb shell ls -l /data/dalvik-cache/arm*/system@framework@vndx_10x.jar@classes.jar
adb shell logcat -d | rg 'AK_CPP|SystemOptimizeService|SystemProtectService'
```

### Newer-Android adaptations

| Android version | Behavior | Consequence |
|---|---|---|
| Android 14+ | Apps using dynamic code loading must mark DEX/JAR/APK payloads read-only before loading | A writable dropped jar is anomalous; chains had to adapt |
| Adaptation | Final payload kept off disk, last stage switched to `InMemoryDexClassLoader` | If the zygote hook is confirmed but no stable `classes.dex` is recovered, assume the decrypted DEX exists only in a `ByteBuffer` at runtime; hunt fileless DEX |

---

## Binder-based client/server backdoor

### When to use

Use when a compromised device must execute attacker code inside a chosen app (Chrome, YouTube, launcher, shopping apps) while keeping privileged operations centralized.

### Actions

1. `AKServer` runs in `system_server` and sends protected broadcasts to advertise its binder interfaces.
2. `AKClient` in each app receives the interface via broadcast and performs an attach transaction, handing the server an IPC wrapper so it can load arbitrary DEX inside the current app process.
3. Enumerate exposed privileged operations delivered via `SystemProtectService`: grant/revoke any permission for any package, retrieve geolocation, exfiltrate device info.
4. Treat the server as the privilege-bypass choke point even though code executes inside the target app's own sandbox.

---

## C2 staging, crypto, and gating

### When to use

Use when you have a suspected C2 endpoint or want to reproduce the module-serving logic to decrypt captured traffic.

### Host discovery

- Base64 → gzip → AES-128-CFB decrypt, key `MD5("ota.host.ba60d29da7fd4794b5c5f732916f7d5c")`, IV `0102030405060708`.

### Victim registration

- Collect IMEI / MAC / model / OS.
- Encrypt with key `MD5("ota.api.bbf6e0a947a5f41d7f5226affcfd858c")`.
- POST to `/ak/api/pts/v4` with params `m=MD5(IMEI)` and `n=w|m` (network type).
- Response `data` is encrypted identically.

### Activation delay

- The C2 serves modules only after ~2.5 months from an "activation time" in the request. Sandboxes that detonate quickly see no payload; wait out the window or derive the activation time from captured traffic.

### Module container

```c
struct KeenaduPayload {
    int32_t version;
    uint8_t padding[0x100];
    uint8_t salt[0x20];
    KeenaduChunk config;    // size + data
    KeenaduChunk payload;   // size + data
    KeenaduChunk signature; // size + data
} __packed;
```

### Integrity and decryption

| Property | Value |
|---|---|
| Integrity | MD5 file check + DSA signature (only the holder of the private key can issue modules) |
| Decryption | AES-128-CFB |
| Key | `MD5("37d9a33df833c0d6f11f1b8079aaa2dc" + salt)` |
| IV | `0102030405060708` |

---

## Post-root persistence: wrapper libraries, framework patching, self-heal

### When to use

Use after confirming root or a replaced system library. Restoring one file is not enough; the implant may re-seed itself.

### Persistence layers

| Layer | Behavior | Implication |
|---|---|---|
| Wrapper replacement | Original system library backed up and replaced with an architecture-matched hook wrapper | Inline-only patch assumptions fail |
| Second library | `libmedia_jni.so` also replaced | Multiple code-execution choke points in the framework |
| Framework bytecode patch | Dedicated patcher modified pre-compiled Android framework bytecode on disk | Restoring the `.so` leaves redirections active |
| Watchdog daemon | Checks installation ~every 60 s, restores missing components, can force reboot | Manual cleanup reverts |
| Recovery/crash-handler replacement | Rebooting re-launches the rootkit | Reboot is not a remediation |
| Runtime payload assembly | Secondary payloads stored as fragments in the malicious library, assembled in memory, disk copies deleted immediately after load | No file to recover on disk |

### Actions

1. Diff `/system/lib*/libandroid_runtime.so` **and** `/system/lib*/libmedia_jni.so`.
2. Diff framework `oat/odex/vdex` artifacts for hook redirections.
3. Hunt for a watchdog daemon, modified recovery scripts, or a replaced crash-handler path that re-seeds the implant on boot.
4. Treat factory reset as insufficient once the system partition or framework artifacts are modified — reflash the firmware.
5. Expect per-app payload assembly at runtime after reboot, so absence of disk artifacts does not indicate a clean boot.

---

## Verified Boot as an integrity signal

### When to use

Use to characterize the boot trust chain. Do not use it as a malware verdict.

### Preconditions and limits

- Verified Boot reports whether the device booted through its configured chain of trust and whether the bootloader is locked.
- It does not decide whether vendor-signed code is benign. Analyzed Keenadu firmware images carried valid digital signatures, consistent with malicious code inserted before the OEM signing step.
- A green state can detect neither a compromised build pipeline nor an intentionally backdoored vendor image.

### Actions

1. Record boot state, verity mode, and build fingerprint.
2. Treat an unlocked / custom-root device as making post-sale partition replacement easier.
3. Do not treat green as a negative malware indicator.
4. For provenance, compare hashes from the exact SKU, region, build fingerprint, and active slot against an independently obtained factory image. Comparing two downloads from the same compromised OTA channel only proves they match.
5. Compare `ro.build.fingerprint` with vendor-published factory images; near-match fingerprints in counterfeit-device cases were a useful clue the device was not running a legitimate build.

```
adb shell getprop ro.boot.verifiedbootstate # green=locked OEM trust root; yellow=custom root; orange=unlocked
adb shell getprop ro.boot.veritymode # record the device-reported dm-verity mode
adb shell getprop ro.build.fingerprint
```

---

## Rooted-device triage runbook

### When to use

Use as the first-pass check on a device you already have root or `adb` access to.

### Steps

1. Record the build fingerprint and compare against vendor-published firmware.
2. Hash the framework libraries on device.
3. Pull the suspect library and grep for the high-signal strings.
4. Search logcat for the dropper tag and binder service names.
5. Check for the dropped DEX jar in dalvik-cache.
6. If the device ships as `super.img`, extract dynamic partitions (`simg2img` when needed, then `lpunpack`) and diff the resulting `system*.img` contents against a trusted factory image.

```
adb shell getprop ro.build.fingerprint
adb shell 'for f in /system/lib*/libandroid_runtime.so /system/lib*/libmedia_jni.so; do [ -e "$f" ] && sha256sum "$f"; done'
adb pull /system/lib64/libandroid_runtime.so . 2>/dev/null || adb pull /system/lib/libandroid_runtime.so .
strings -a libandroid_runtime.so | rg 'AK_CPP|com.action.SystemOptimizeService|com.action.SystemProtectService|vndx_10x|com.ak.test.Main'
adb shell logcat -d | rg 'AK_CPP|SystemOptimizeService|SystemProtectService'
```

---

## Indicator checklist

| Indicator | Location | Confirms |
|---|---|---|
| `libVndxUtils.a` | vendor tree, e.g. `vendor/mediatek/proprietary/external/libutils/arm[64]/` | Build-time supply-chain injection |
| `__log_check_tag_count` call inside `println_native` | `libandroid_runtime.so` | Dropper hook |
| `system@framework@vndx_10x.jar@classes.jar` | `/data/dalvik-cache/arm*/` | Dropper execution |
| `AK_CPP` | logcat | Dropper execution |
| `com.action.SystemOptimizeService` / `com.action.SystemProtectService` | broadcasts / binary strings | Binder backdoor present |
| `com.ak.test.Main` | binary strings, DEX | Loaded payload |
| Replaced `libmedia_jni.so` | `/system/lib*/` | Second framework choke point |
| Modified `oat/odex/vdex` | `/system/framework*/` | Bytecode persistence layer |
| Watchdog rewriting removed files, forced reboots | process table | Self-heal persistence |
| PNG with appended bytes after `IEND` | APK `assets/` | Pre-root polyglot staging |
