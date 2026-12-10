# Android Burp CA Installation Field Playbook

Goal: get Burp's CA trusted by the Android device so HTTPS from the target app can be decrypted. Stop when the app's traffic decrypts in Burp. If the app still rejects the CA after the CA is system-trusted, the blocker is certificate pinning, not CA trust — pivot to the pinning bypass workflow.

---

## Global HTTP proxy via ADB

**When to use:** Any test device/emulator that can reach your workstation; no root needed. First check whether the app trusts user-installed CAs — many do, and no root is required.

**Preconditions:** ADB connectivity to the device; your Burp listener reachable from the device (use the LAN IP of your host, or `10.0.2.2` on a standard AVD).

1. Bind Burp's listener so LAN devices can connect: `Proxy -> Options -> Proxy Listeners -> bind to 0.0.0.0`, port 8080.
2. Set the device proxy:

```
adb shell settings put global http_proxy 192.168.1.2:8080
```

3. On an AVD, the host loopback is reachable as `10.0.2.2`:

```
adb shell settings put global http_proxy 10.0.2.2:8080
```

4. Clear the proxy when done:

```
adb shell settings put global http_proxy :0
```

**Note:** Do not use `emulator -http-proxy` for HTTPS interception. That flag tunnels TLS without decrypting it; you get a CONNECT tunnel, not plaintext.

---

## Install CA as a user certificate (no root)

**When to use:** Non-rooted device, or rooted device where you want the fastest path. Works only if the app's Network Security Config permits user CAs.

**Preconditions:** Burp CA exported in DER (`Proxy -> Options -> Import/Export CA certificate`).

1. Rename the exported file to `.crt` (DER content with a `.crt` extension), push it to the device, and open it:

```
adb push burp_cacert.der /sdcard/Download/burp_cacert.crt
```

2. On the device: `Settings -> Security -> Encryption & credentials -> Install a certificate -> CA certificate`, pick the file from Downloads.
3. Verify: `Settings -> Security -> Encryption & credentials -> Trusted credentials -> USER` — the Postswigger CA must be listed.
4. Set the proxy (see above) and confirm decryption in Burp.

**Caveat:** On Android 7+ apps that opt out of user CAs (or on Android 14+ where the system store lives in Conscrypt APEX) will still reject the CA. Escalate to a system-trust method below.

---

## System-trusted CA on a writable-system AVD (Android 13 and below)

**When to use:** Emulator with a writable `/system`, i.e. pre-Android-14 images where `/system/etc/security/cacerts` is the real store. No Magisk required.

**Preconditions:** AVD started with `-writable-system`; `adb root` + `adb remount` must succeed; Burp CA exported as DER.

1. Boot the AVD writable:

```
emulator -avd "AVD9" -writable-system
```

2. Convert DER to PEM and compute the Android legacy CA hash filename (`<subject_hash_old>.0`):

```
openssl x509 -inform DER -in burp_cacert.der -out burp_cacert.pem
CERTHASHNAME="`openssl x509 -inform PEM -subject_hash_old -in burp_cacert.pem | head -1`.0"
mv burp_cacert.pem $CERTHASHNAME
```

3. Remount and install into the system store:

```
adb root && sleep 2 && adb remount
adb push $CERTHASHNAME /sdcard/
adb shell mv /sdcard/$CERTHASHNAME /system/etc/security/cacerts/
adb shell chmod 644 /system/etc/security/cacerts/$CERTHASHNAME
adb reboot
```

4. After reboot, set the proxy and verify the CA appears under `Trusted credentials -> SYSTEM`.

---

## Magisk module to promote user CAs to system trust (Android 7–16)

**When to use:** `/system` is read-only and remounting fails. Preferred over hand-written nsenter when the module exists — it handles the Android 14+ Conscrypt APEX case automatically.

**Preconditions:** Magisk-installed root; the CA already installed as a user cert (previous technique).

1. Install the user CA first (`Settings -> Security -> Install a certificate -> CA certificate`), confirm under `Trusted credentials -> USER`.
2. Install the Magisk module: Magisk app -> `Modules` -> `Install from storage` -> select the module zip -> reboot.
   - `AlwaysTrustUserCerts`: mirrors user CAs into system trust and injects mounts into Zygote/app namespaces.
   - `MagiskTrustUserCerts`: simpler variant; use when AlwaysTrustUserCerts is unavailable.
3. If the module offers a mount-mode choice, prefer `--rbind` so nested mounts from other Magisk modules remain visible inside app namespaces.
4. Verify: `Trusted credentials -> SYSTEM` shows the Postswagger/Postswigger CA.

---

## Rooted Play Store AVD without Frida (runtime CA injection)

**When to use:** Google Play Store AVD images (`google_apis_playstore`), where `adb root` fails. These are production builds: root them with rootAVD + Magisk, then inject the CA at runtime.

**Preconditions:** rootAVD-patched Play Store image, cold-booted, Magisk setup completed, root verified.

1. Confirm root:

```
adb shell
su
whoami # root
```

2. Prepare the CA in Android's system CA naming format (`.0`):

```
# Burp DER -> Android CA filename
openssl x509 -inform DER -subject_hash_old -in cacert.der | head -1
mv cacert.der .0

# Caido PEM -> DER -> Android CA filename
openssl x509 -in ca.crt -outform DER -out caido.der
openssl x509 -inform DER -subject_hash_old -in caido.der | head -1
mv caido.der .0

adb push .0 /storage/self/primary/
```

3. Run the Android 14+ bind-mount injection below as root (`adb shell su -c ...`) so `/system/etc/security/cacerts` is overlaid with tmpfs, the original certs are restored, the new CA is added, and the directory is bind-mounted into `/apex/com.android.conscrypt/cacerts` for Zygote/Zygote64 and already-running apps.
4. This is runtime-only on the emulator: after every reboot, rerun the injection script before testing.
5. Point the device at Burp/Caido and clean up afterwards:

```
adb shell settings put global http_proxy 10.0.2.2:8080
adb shell settings put global http_proxy :0
```

**Limit:** This only defeats trust decisions based on the Android system CA store. Apps with hardcoded, public-key, or native pinning still require Frida hooks or APK patching.

---

## Android 14+ / Conscrypt APEX CA injection (root, manual)

**When to use:** Android 14+ devices, and Android 12/13 devices that received Conscrypt Mainline updates, where `/apex/com.android.conscrypt/cacerts` exists. `/apex` is immutable and mounted `PRIVATE`, so a plain remount/overlay does not work; the fix is a tmpfs overlay plus per-namespace bind mounts injected via `nsenter`.

**Preconditions:** Root shell (Magisk/`su`); `nsenter` available; the CA file present locally and pushed to the device; execute fast enough to avoid system instability.

**Detection:** if `/apex/com.android.conscrypt/cacerts` exists on the device, this technique is mandatory — the legacy `/system/etc/security/cacerts` write path will not apply.

1. Copy out the existing APEX certs to a temp dir (do this first; after the tmpfs overlay the originals are unreadable):

```
mkdir -p -m 700 /data/local/tmp/tmp-ca-copy
cp /apex/com.android.conscrypt/cacerts/* /data/local/tmp/tmp-ca-copy/
```

2. Overlay tmpfs on the legacy system certs dir and restore original + new CA:

```
mount -t tmpfs tmpfs /system/etc/security/cacerts
mv /data/local/tmp/tmp-ca-copy/* /system/etc/security/cacerts/
mv $CERTIFICATE_PATH /system/etc/security/cacerts/
```

3. Fix permissions and SELinux labels:

```
chown root:root /system/etc/security/cacerts/*
chmod 644 /system/etc/security/cacerts/*
chcon u:object_r:system_file:s0 /system/etc/security/cacerts/*
```

4. Inject the bind mount into the Zygote namespaces (apps inherit Zygote's mounts at start), then into every already-running app:

```
ZYGOTE_PID=$(pidof zygote || true)
ZYGOTE64_PID=$(pidof zygote64 || true)
for Z_PID in "$ZYGOTE_PID" "$ZYGOTE64_PID"; do
  if [ -n "$Z_PID" ]; then
    nsenter --mount=/proc/$Z_PID/ns/mnt -- \
      /bin/mount --bind /system/etc/security/cacerts /apex/com.android.conscrypt/cacerts
  fi
done

APP_PIDS=$(echo "$ZYGOTE_PID $ZYGOTE64_PID" | xargs -n1 ps -o 'PID' -P | grep -v PID)
for PID in $APP_PIDS; do
  nsenter --mount=/proc/$PID/ns/mnt -- \
    /bin/mount --bind /system/etc/security/cacerts /apex/com.android.conscrypt/cacerts &
done
wait
```

5. If `/system/etc/security/cacerts` contains nested mounts (common with Magisk modules), use `--rbind` instead of `--bind` so those propagate into app namespaces:

```
nsenter --mount=/proc/$ZYGOTE_PID/ns/mnt -- /bin/mount --rbind /system/etc/security/cacerts /apex/com.android.conscrypt/cacerts
nsenter --mount=/proc/$APP_PID/ns/mnt -- /bin/mount --rbind /system/etc/security/cacerts /apex/com.android.conscrypt/cacerts
```

6. Confirm the CA is visible system-wide and set the proxy; verify decryption in Burp.

**Alternative — soft reboot via init namespace:** bind-mount inside PID 1's mount namespace, then soft-reboot the framework so all apps restart with the new namespace. Cleaner coverage, but slower and less convenient than per-PID injection:

```
nsenter --mount=/proc/1/ns/mnt -- /bin/mount --bind /system/etc/security/cacerts /apex/com.android.conscrypt/cacerts
adb shell stop && adb shell start
```

---

## Decision table

| Situation | Technique | Root required |
|---|---|---|
| App trusts user CAs | Install CA as user cert | No |
| Plain AVD, `/system` writable | System-trusted CA on writable-system AVD | No (emulator `adb root`) |
| Read-only `/system`, remount fails | Magisk module (AlwaysTrustUserCerts / MagiskTrustUserCerts) | Yes |
| Google Play AVD, `adb root` fails | Rooted Play Store AVD runtime injection | Yes (rootAVD + Magisk) |
| Android 14+ or Conscrypt Mainline present | Android 14+ APEX CA injection (nsenter) | Yes |
| CA trusted system-wide but app still rejects | Not a trust problem — certificate pinning; use the pinning bypass workflow | — |

---

## Verification checklist

| Check | Command / location | Expected |
|---|---|---|
| Proxy active | `adb shell settings get global http_proxy` | `host:port` |
| User CA installed | `Settings -> Security -> Trusted credentials -> USER` | CA listed |
| System CA installed | `Settings -> Security -> Trusted credentials -> SYSTEM` | CA listed |
| APEX path present | `ls /apex/com.android.conscrypt/cacerts` | non-empty (triggers APEX technique) |
| Root available | `adb shell su -c whoami` | `root` |
| Decryption working | Burp Proxy -> HTTP history | Plaintext request bodies for the target app |
| Cleanup | `adb shell settings put global http_proxy :0` | proxy cleared |
