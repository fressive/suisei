# Bypass Biometric Authentication (Android) — Field Playbook

## Scope and Preconditions

| Item | Requirement | Notes |
|---|---|---|
| Injection surface | Rooted device with `frida-server` running, **or** a debuggable/rebuilt APK containing Frida Gadget | "User-space" hooking does not work on an unmodified, non-rooted, non-debuggable production build |
| Frida versions | `frida` CLI and `frida-server` must be the same major/minor | Mismatch → "unable to connect to frida-server" |
| Target | Package with a declared `<uses-permission android:name="android.permission.USE_BIOMETRIC">` | Verify first |
| Device | Android 9+ (API 28) for `BiometricPrompt`; ≤ API 28 legacy `FingerprintManager` | Scripts must cover both paths |
| Emulator | Hardware fingerprint can be enrolled/emulated, but biometric HAL behavior differs from real sensors | Prefer a physical device for vendor-specific paths |
| Account | Lab/test account in the target app, plus known backend credentials | Needed to distinguish local-only bypass from real authorization |
| Traffic | mitmproxy/Burp + the app's pinning status (pinning blocks observation, not the local hook) | Observe whether the backend re-authorizes |
| Artifacts | `apktool`, `jadx`/`dex2jar` + `jd-gui`, `apksigner`, `keytool`, `adb` | For the static/repack path |
| Legal | Written authorization, owned device or lab tenant | Non-negotiable |

Baseline check before hooking:

```bash
adb shell pm list packages | grep -i <vendor>
adb shell dumpsys package <pkg> | grep -E 'versionName|versionCode|USE_BIOMETRIC|USE_FINGERPRINT'
adb shell getprop ro.build.version.sdk
frida --version && adb shell ps | grep frida-server
```

---

## 1. Bypass Without CryptoObject Usage

**When to use:** Target calls `BiometricPrompt.authenticate()` with a `PromptInfo` and, in `onAuthenticationSucceeded`, proceeds without ever touching `result.getCryptoObject()` — i.e. no keystore-bound operation.

**Steps**

1. Confirm no crypto binding by static review: search decompiled sources for `getCryptoObject`, `getCipher`, `getSignature`, `setUserAuthenticationRequired`.
2. Write a Frida script that hooks the callback and invokes `onAuthenticationSucceeded` with a fabricated `AuthenticationResult` whose `CryptoObject` is null.
3. Launch and drive the target:

```bash
frida -U -f com.generic.insecurebankingfingerprint --no-pause -l fingerprint-bypass.js
```

4. Trigger the app's biometric action; the success path executes with no user interaction and no system dialog.

**Expected hook shape (target-side Java):**

```java
biometricPrompt = new BiometricPrompt(this, executor, new BiometricPrompt.AuthenticationCallback() {
    @Override
    public void onAuthenticationSucceeded(@NonNull BiometricPrompt.AuthenticationResult result) {
        Toast.makeText(MainActivity.this, "Success", Toast.LENGTH_LONG).show();
    }
});
```

**Defect to report:** sensitive action unlocked by a callback with no proof of biometric verification.

---

## 2. Exception-Handling Bypass (Fabricated CryptoObject)

**When to use:** Target *does* use `result.getCryptoObject()` but never validates that the cipher was authorized by a real biometric sample. The app encrypts/decrypts with the object it received.

**Steps**

1. Hook `BiometricPrompt.authenticate()`/`authenticate2()` and `FingerprintManager.authenticate()`.
2. On success, build an `AuthenticationResult` carrying an **unauthorized** `CryptoObject` (cipher init'd without user auth) and call `onAuthenticationSucceeded`.
3. Install a handler for `javax.crypto.IllegalBlockSizeException` in `javax.crypto.Cipher` so the app's subsequent crypto call succeeds with the new key instead of crashing.
4. Run:

```bash
frida -U -f com.generic.insecurebankingfingerprint --no-pause -l fingerprint-bypass-via-exception-handling.js
```

5. When the fingerprint screen appears and `authenticate()` fires, type `bypass()` at the Frida prompt:

```
Spawning com.generic.insecurebankingfingerprint...
[Android Emulator 5554::com.generic.insecurebankingfingerprint]-> Hooking BiometricPrompt.authenticate()...
Hooking BiometricPrompt.authenticate2()...
Hooking FingerprintManager.authenticate()...
[Android Emulator 5554::com.generic.insecurebankingfingerprint]-> bypass()
```

**Defect to report:** exception-based control flow substitutes for real authentication; keystore operation proceeds without user-authorized key.

---

## 3. Instrumentation-Framework Callback Mocking

**When to use:** Any runtime-hookable app where you want to steer the callback outcome, or where the biometric path is only one of several checks.

**Actions and targets**

| Hook target | Effect |
|---|---|
| `BiometricPrompt$AuthenticationCallback.onAuthenticationSucceeded` | Force success |
| `...onAuthenticationFailed` | Force failure / retry loop |
| `...onAuthenticationError` | Inject error code and message |
| `FingerprintManager$Callback.onFingerprintRecognized` | Legacy (≤API 28) success |

**Steps**

1. Choose Xposed (LSPosed module, persistent, survives restarts) or Frida (ad-hoc, needs re-spawn each run).
2. Write the hook script; attach to the package:

```bash
frida -U -l script-to-bypass-authentication.js --no-pause -f com.generic.in
```

3. **Adjacent check:** capture traffic with mitmproxy/Burp. Pinning bypass is not a biometric bypass, but the capture shows whether the server treats the local callback as sufficient authorization or independently authorizes the sensitive action.

**Defect to report:** server-side action accepted without an independent authorization signal.

---

## 4. Reverse Engineering and Repackaging

**When to use:** Hooking is blocked (non-debuggable, anti-instrumentation, integrity checks) and you can rebuild and re-sign the APK yourself.

**Steps**

1. Pull and decompile:

```bash
adb shell pm path <pkg>
adb pull /data/app/<pkg>/base.apk
apktool d base.apk -o base_dec
jadx -d base_jadx base.apk
```

2. Locate the auth logic: grep for `BiometricPrompt`, `authenticate(`, `AuthenticationCallback`, `CryptoObject`, `setUserAuthenticationRequired`, `setAllowedAuthenticators`, `setDeviceCredentialAllowed`.
3. Identify weaknesses: missing crypto binding, permissive `allowedAuthenticators`, no server-side re-auth, fallback to `DEVICE_CREDENTIAL`, `onAuthenticationError` treated as success.
4. Patch (e.g. replace the callback body with the success branch).
5. Rebuild, align to the signing scheme, re-sign, install:

```bash
apktool b base_dec -o base_patched.apk
zipalign -p -f 4 base_patched.apk base_aligned.apk
apksigner sign --ks <keystore>.jks --ks-key-alias <alias> base_aligned.apk base_signed.apk
adb uninstall <pkg> && adb install base_signed.apk
```

6. If the original APK is v2/v3-signed and the app checks signature, the repack will fail by design — report pinning/integrity as a separate finding and pivot to Methods 1–3.

**Defect to report:** absence of signature/integrity verification that materially weakens the auth assessment.

---

## 5. Device-Level Spoofing and Custom Tools

**When to use:** The app cross-checks device/hardware state (sensor hardware ID, `FingerprintManager.getHardwareDetected`, system-level biometric enrollment, Play Integrity/SAFETYNET) or you need an enrolled biometric without a finger.

**Actions**

| Tool | Use |
|---|---|
| Magisk module (root) | Rewrite/spoof fingerprint hardware properties or sensor responses |
| Custom ADB script | Drive `cmd fingerprint`/enrollment flows, simulate touch/biometric events on supported builds |
| Backend-side script | Replay the app's authenticated API request with the sensitive action performed server-side |

**Steps**

1. Root the lab device (Magisk) and confirm `adb shell su -c id` succeeds.
2. Install the spoofing module; reboot; verify the app's sensor-state reads change.
3. If the app performs the sensitive action server-side, capture and replay the request with the mitm proxy instead of fighting the local UI.

**Defect to report:** client-side trust in device-reported biometric state; no server-side re-validation.

---

## 6. Universal BiometricPrompt Hook (API 28–34)

**When to use:** Default first-pass test. Covers every `BiometricPrompt.authenticate()` overload plus legacy `FingerprintManager.authenticate()`, and triggers `onAuthenticationSucceeded` with a fabricated result containing a null `CryptoObject`.

**Steps**

1. Obtain `universal-android-biometric-bypass.js` (Frida CodeShare) and review it before running.
2. Run against the target:

```bash
frida -U -f com.target.app --no-pause -l universal-android-biometric-bypass.js
```

3. Trigger the protected action. The system biometric dialog never appears; the app proceeds.
4. **Validity window:** works through Android 14 (API 34) **only if the app performs no cryptographic check** on the returned `CryptoObject`.
5. **Injection caveat:** requires a rooted/debuggable environment or a Frida-Gadget repack. "User space" does not mean it works on every unmodified, non-rooted device.

**Defect to report:** app treats a callback invocation as proof of authentication.

---

## 7. Downgrade / Fallback Manipulation

**When to use:** Target pins a strong authenticator policy (e.g. `BIOMETRIC_STRONG` only) via `setAllowedAuthenticators()` or the older `setDeviceCredentialAllowed()`, and a weaker path would still authorize the action.

**Steps**

1. Confirm the app's declared policy statically:

```bash
grep -rn "setAllowedAuthenticators\|setDeviceCredentialAllowed\|BIOMETRIC_STRONG\|BIOMETRIC_WEAK" base_jadx/sources
```

2. Hook the builder to weaken the bit-field:

```javascript
// Frida one-liner – replace strong-only policy with weak/device-credential
var PromptInfoBuilder = Java.use('androidx.biometric.BiometricPrompt$PromptInfo$Builder');
PromptInfoBuilder.setAllowedAuthenticators.implementation = function(flags){
    return this.setAllowedAuthenticators(0x00FF | 0x8000); // BIOMETRIC_WEAK | DEVICE_CREDENTIAL
};
```

3. Trigger the prompt; the device-credential fallback or a weak biometric becomes acceptable.
4. **Prerequisite for the attacker:** they must be able to satisfy that fallback (know the PIN/pattern/password) or enroll a biometric using the required device credentials. Without that, the downgrade alone grants nothing.
5. If the app cryptographically binds the result, this is moot — the prompt is only a UI policy, and the keystore still refuses unauthorized use.

**Defect to report:** weak authenticator accepted for a high-risk action.

---

## 8. Vendor and Kernel CVEs

**When to use:** You need privilege above the app sandbox (e.g. lock-screen bypass chained with an in-app flaw) or the target vendor ships a known-broken biometric HAL/FPS.

**Steps**

1. Pull the relevant bulletins (Android monthly security bulletin; vendor/Pixel bulletins) for the exact device build.
2. Triage each candidate CVE on three axes — component, prerequisites, impact — before attempting anything:

| CVE | Bulletin / component | Severity | Correct reading |
|---|---|---|---|
| CVE-2023-20995 | March 2023 bulletin, Android 13 System EoP | Moderate | **Not** attributable to `CustomizedSensor.cpp`, Pixel 8, or a biometric unlock bypass — do not assume it |
| CVE-2024-53835 | 2024-12-01 Pixel bulletin, FPS component | High EoP | Insufficient public detail to claim a universal biometric bypass |
| CVE-2024-53840 | 2024-12-01 Pixel bulletin, FPS component | High EoP | Same — confirm affected build and impact in the advisory |

3. **Do not** infer a lock-screen or in-app biometric bypass from an EoP classification alone. Confirm the affected component, required conditions, and observed impact in the advisory or by testing.
4. If a lock-screen bypass applies on a rooted device, chain it with any app-level flaw (Methods 1–7) to reach in-app biometric-gated features, and document the chain.

**Defect to report:** device/kernel-level authentication bypass enabling app-level access.

---

## Defect Criteria (App-Level Findings)

| Finding | Detection | Severity driver |
|---|---|---|
| Success callback with null `CryptoObject` | Method 6 succeeds | Any sensitive action behind it |
| Success callback with unauthorized `CryptoObject` | Method 2 succeeds | Data at rest protected by that key |
| No server-side re-authorization | Traffic shows request accepted after local bypass | Data reachable via replay/API |
| Weak authenticator accepted | Method 7 succeeds | Value of the guarded action |
| Keystore key not bound to auth | Static: no `setUserAuthenticationRequired(true)` / `setUserAuthenticationParameters(...)` | Confidentiality of keystore-backed data |
| Enrollment not invalidating key | Static: `setInvalidatedByBiometricEnrollment(true)` missing | Re-enrollment attack surface |
| `CryptoObject` not validated | Static: null/unexpected cipher or signature not rejected | Combined with above |
| Client trust in device sensor state | Method 5 | Spoofing on rooted device |

Developer-hardening references for the report body: enforce `setUserAuthenticationRequired(true)` with appropriate `setUserAuthenticationParameters(...)`; use `setInvalidatedByBiometricEnrollment(true)` where enrollment changes should invalidate biometric-only keys; reject a `CryptoObject` with a null or unexpected cipher/signature as a fatal authentication error; prefer `BIOMETRIC_STRONG` and never fall back to `BIOMETRIC_WEAK` or `DEVICE_CREDENTIAL` for high-risk actions; keep `androidx.biometric` patched but do not rely on a library upgrade to validate policy — the app must pass an auth-per-use `CryptoObject`, use the resulting authorized cipher/signature/MAC for the protected data, and re-enforce authorization on the backend.

---

## Test Execution Order

| # | Action | Command / artifact | Stop condition |
|---|---|---|---|
| 1 | Map auth surface statically | `jadx -d base_jadx base.apk` + grep | Identify `CryptoObject` usage |
| 2 | Install agent | `frida-server` on rooted device, version-matched | No injection → use Method 4/5 |
| 3 | Universal hook | `frida -U -f <pkg> --no-pause -l universal-android-biometric-bypass.js` | Bypass → finding recorded, no crypto check |
| 4 | Exception-handling variant | `frida -U -f <pkg> --no-pause -l fingerprint-bypass-via-exception-handling.js` then `bypass()` | Bypass → keystore binding absent |
| 5 | Callback mock | `frida -U -l script-to-bypass-authentication.js --no-pause -f <pkg>` | Bypass → no independent validation |
| 6 | Policy downgrade | Hook `setAllowedAuthenticators` | Fallback offered → weak-auth finding |
| 7 | Traffic capture | mitmproxy/Burp during the bypassed action | Server accepts → critical finding |
| 8 | Device spoof | Magisk module | Accepted → client-trust finding |
| 9 | Firmware path | Vendor bulletins + build check | Confirm before claiming |
