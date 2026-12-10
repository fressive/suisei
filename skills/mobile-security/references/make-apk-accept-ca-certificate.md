# Make an Android APK Trust a User-Installed CA

## Scope and Limitations

- **What this does:** makes the app trust user-installed CAs, so an intercepting proxy's CA is accepted for HTTPS.
- **What this does NOT do:** bypass certificate pinning. Pinning is enforced in app code or via the security library, not by the trust config. If pinning is present, use the pinning-bypass workflow after this.
- **Authorization:** only in test environments you own or are permitted to test.

## Preconditions

| Requirement | Detail |
|---|---|
| App package | APK you can rebuild and re-sign; the debug/release keystore must be available or a new keystore generated |
| Tooling | `apktool` (2.x), `apksigner` (Android SDK build-tools), `keytool` (JDK), `adb` |
| Device | Android device/emulator with **user** CA support. Android 7+ (API 24) is the practical target; on API 24+ apps opt in to user CAs by default unless the app restricts them |
| Root alternative | Not required — this method avoids root entirely |
| Proxy | Interception proxy running on a reachable host, e.g. Burp on `127.0.0.1:8080` or workstation LAN IP |
| Device trust | Interception CA installed as a **user** credential via `Settings > Security > Encryption & credentials > Install a certificate > CA certificate` (paths vary by OEM/Android version) |
| Connectivity | Device can reach the proxy host; device proxy set to the workstation IP and proxy port |

Verify the CA is actually in the user store before patching:

```bash
adb shell cmd credential list-user 2>/dev/null || settings list global | grep -i trusted
```

## Automatic: apk-mitm

**When to use:** fastest path; handles manifest injection, NSC generation, rebuild, re-sign, and several common pinning implementations.

```bash
apk-mitm app.apk -o out/
```

Options:

| Flag | Effect |
|---|---|
| `-o <dir>` | output directory for the patched, signed APK |
| `--no-cdn` | do not fetch unpacking scripts from a CDN (offline/isolated envs) |
| `--unpack` | also unpack resource-heavy/protected apps |

Then install and launch:

```bash
adb install out/app.apk
adb shell am start -n <package>/<activity>
```

If the app still fails TLS, do not keep re-running apk-mitm; switch to the manual path plus the pinning-bypass workflow.

## Manual: Patch the APK

### 1. Decompile

**When to use:** you need control over the NSC contents, or apk-mitmit failed and you want a different trust configuration.

```bash
apktool d app.apk -o app
```

### 2. Declare the network security config

**When to use:** the app has no `<application android:networkSecurityConfig=...>` attribute, so its trust anchors are whatever the platform defaults are.

Open `app/AndroidManifest.xml` and add the attribute to the `<application>` element:

```xml
<application
    android:networkSecurityConfig="@xml/network_security_config"
    ... >
```

### 3. Write the trust configuration

**When to use:** always — this file is what actually adds the user store to the app's trust anchors.

Create or replace `app/res/xml/network_security_config.xml`:

```xml
<?xml version="1.0" encoding="utf-8"?>
<network-security-config>
    <base-config cleartextTrafficPermitted="false">
        <trust-anchors>
            <certificates src="system" />
            <certificates src="user" />
        </trust-anchors>
    </base-config>
</network-security-config>
```

Semantics:

| Element | Meaning |
|---|---|
| `<certificates src="system" />` | keep preinstalled platform trust anchors |
| `<certificates src="user" />` | additionally trust CAs the user installed |
| `cleartextTrafficPermitted="false"` | keep HTTPS-only behavior; set `true` only if the target app legitimately needs HTTP |

Optional hardening if the app ships its own pinning config: keep the app's existing `<pin-set>` blocks inside the same file so you are adding a trust anchor, not deleting pins.

### 4. Rebuild

**When to use:** after every manifest/NSC change.

```bash
apktool b app -o patched-unsigned.apk
```

### 5. Re-sign

**When to use:** always — repackaging invalidates the original signature, so the rebuilt APK will not install until it is signed with a key the device accepts.

Generate a keystore (if none exists):

```bash
keytool -genkeypair -v -keystore debug.keystore -storepass android -alias androiddebug \
  -keypass android -keyalg RSA -keysize 2048 -validity 10000 -dname "CN=Debug,O=Test"
```

Sign:

```bash
apksigner sign --ks debug.keystore --ks-pass pass:android --out app-signed.apk patched-unsigned.apk
apksigner verify --print-certs app-signed.apk
```

Zipalign before signing if required by the build-tools version in use:

```bash
zipalign -f -p 4 patched-unsigned.apk aligned.apk
apksigner sign --ks debug.keystore --ks-pass pass:android --out app-signed.apk aligned.apk
```

### 6. Install and route traffic

**When to use:** after signing, to confirm interception works.

```bash
adb install -r app-signed.apk
adb shell pm clear <package>   # clear stale state / cached trust decisions
```

Set the device proxy to the workstation address (not `127.0.0.1` unless the proxy runs on the device):

```bash
adb shell settings put global http_proxy <WORKSTATION_IP>:8080
```

Launch the app and watch proxy logs for CONNECT requests. Reset afterwards:

```bash
adb shell settings put global http_proxy :0
```

## Verification Checklist

| Check | Expected result |
|---|---|
| Certificate chain accepted | No `SSLHandshakeException` / `Trust anchor not found` in proxy logs |
| Manifest carries the attribute | `aapt dump xmltree app-signed.apk AndroidManifest.xml` shows `networkSecurityConfig` |
| Config shipped in resources | `aapt dump resources app-signed.apk` lists `res/xml/network_security_config.xml` |
| Signature accepted by device | `adb install` reports `Success` (no `INSTALL_PARSE_FAILED_NO_CERTIFICATES`) |
| Pinning absent | App runs normally behind the proxy with no pinning error dialog |

## Troubleshooting

| Symptom | Cause | Action |
|---|---|---|
| `Trust anchor not found` / handshake fails | CA not installed in **user** store, or NSC missing `user` anchor | Reinstall CA via Settings; confirm `network_security_config.xml` is packaged |
| `INSTALL_PARSE_FAILED_NO_CERTIFICATES` | APK not signed or signed with an unsupported scheme | Re-run `apksigner sign` with `--v1-signing-enabled true --v2-signing-enabled true --v3-signing-enabled true` |
| `INSTALL_FAILED_UPDATE_INCOMPATIBLE` | Original app signed with a different key | `adb uninstall <package>` first, then install |
| App crashes immediately after install | Missing resources, bad manifest edit | Inspect `adb logcat -b crash`; rebuild from a clean `apktool d` output |
| TLS still fails although trust is configured | App implements pinning | Go to the pinning-bypass workflow; the NSC change is a precondition, not the bypass |
| Some hosts fail, others work | Per-domain overrides or cleartext blocks in the app's own NSC | Merge the app's original NSC rules into your patched file rather than replacing them |
| App refuses to run on the device | Debuggable/anti-tamper checks | Hook the check, or debug on a rooted emulator image |

## Related Workflows

- Device-side Burp CA installation and proxy configuration (setup step for this workflow).
- Android SSL pinning bypass — required when the app pins; run after this trust-config patch.
- `apk-mitm` as the automated alternative, including built-in patches for several common pinning implementations.
