# Flutter Application Pentesting Field Playbook

Target profile: Android/iOS apps built on Flutter, where networking and TLS live in `libflutter.so` (Android) / `Flutter.framework` (iOS) rather than the Java/Kotlin/Swift layers. Java-level Frida SSL hooks and system-CA installation alone do not affect Flutter's certificate checks.

## Fingerprint the Flutter/BoringSSL stack

**When to use:** Before patching, hooking, or downloading a prebuilt engine — you need the exact Flutter version, engine commit, and BoringSSL revision for the target ABI.

**Preconditions:** `apktool`/`unzip`, Python 3, `curl`. reFlutter scripts (`get_snapshot_hash.py`, `gen_enginehash.py`) available locally.

1. Confirm packaging and ABI, and that both libraries exist:

```
unzip -l app.apk | grep -E "libapp.so|libflutter.so"
```

2. Extract the target-ABI libraries:

```
unzip -j app.apk "lib/arm64-v8a/libapp.so" "lib/arm64-v8a/libflutter.so" -d extracted_libs/
```

3. Compute the engine snapshot hash — **use `libapp.so`, not `libflutter.so`**. A bogus hash of repeated values means the wrong input was used.

```
python3 get_snapshot_hash.py libapp.so
```

4. Map hash to Flutter version and engine commit:

```
curl -s https://raw.githubusercontent.com/Impact-I/reFlutter/refs/heads/main/enginehash.csv | grep <hash>
```

5. If the hash is absent (newer or debug engine), generate a fresh local table:

```
python3 gen_enginehash.py in reFlutter scripts/
```

6. From the Flutter release `DEPS` file for that version, read the exact `dart_boringssl_rev` / BoringSSL commit.

## Option A — Binary patching with reFlutter

**When to use:** You have the exact engine hash and want a durable bypass without live hooking; preferred when the app resists Frida or you need repeatable builds.

**Preconditions:** Exact Flutter + Dart sources for the app's version; Android NDK matching the target ABI; release-mode `libflutter.so` for that version. Pre-patched builds exist in the reFlutter GitHub releases for common versions.

1. Clone the matching Flutter Engine and Dart sources.
2. In `ssl_x509.cc`, patch `ssl_crypto_x509_session_verify_cert_chain` to force `return 1;`.
3. Optionally in `socket_android.cc`, hard-code a proxy (e.g. `"10.0.2.2:8080"`).
4. Rebuild `libflutter.so` for the target ABI.
5. Replace `libflutter.so` in the APK/IPA, re-sign, reinstall.

## Option B — Live hooking with Frida (pattern scan)

**When to use:** You need a quick bypass without rebuilding the engine; the symbol is stripped/mangled so you pattern-scan the loaded module.

**Preconditions:** Rooted device or emulator with matching `frida-server`; `frida` CLI on the host; known first-bytes pattern for the target Flutter release and ABI.

1. Grab the first ~16–32 bytes of `ssl_crypto_x509_session_verify_cert_chain` from Ghidra (same function exists on all CPU architectures; only opcodes differ).
2. Convert to a space-separated hex string, e.g. for x86-64:

```
// attach & locate libflutter.so
var flutter = Process.getModuleByName("libflutter.so");

// x86-64 pattern of the first 16 bytes of ssl_crypto_x509_session_verify_cert_chain
var sig = "55 41 57 41 56 41 55 41 54 53 48 83 EC 38 C6 02";

Memory.scan(flutter.base, flutter.size, sig, {
onMatch: function (addr) {
console.log("[+] found verifier at " + addr);
Interceptor.attach(addr, {
onLeave: function (retval) { retval.replace(0x1); } // always 'true'
});
},
onComplete: function () { console.log("scan done"); }
});
```

3. Spawn the target and load the script:

```
frida -U -f com.example.app -l bypass.js
```

4. Keep one pattern per Flutter release in a reusable cheat-sheet; ARM64 (`arm64-v8a`, `armv7`) requires different bytes.

## Offset-based hook of BoringSSL verification

**When to use:** Pattern scans work on ARM but miss on x86_64 (opcode layout changes). The RVA method is architecture-agnostic once recalculated per build.

**Preconditions:** Ghidra with the matching-ABI `libflutter.so`; BoringSSL source revision resolved from the Flutter `DEPS` file; Frida running on the device.

1. Extract the device-matching ABI library:

```
unzip -j app.apk "lib/*/libflutter.so" -d libs/
```

2. Fetch `ssl/ssl_x509.cc` at the exact BoringSSL revision and locate `ssl_crypto_x509_session_verify_cert_chain`.
3. Use the line number of the `OPENSSL_PUT_ERROR(...)` call in that revision as a scalar search anchor in Ghidra (e.g. `239`). The line number is compiled into the error path, which is often faster than guessing byte patterns in a stripped binary.
4. If the scalar search is noisy: `Search → For Strings → ssl_client → XREFs`, keep only candidates that decompile into a 3-argument function matching `SSL_SESSION*`, `SSL_HANDSHAKE*`, `uint8_t*` semantics.
5. Compute the runtime offset: `function_address - image_base`. Example: `0x00840950 - 0x00100000 = 0x00740950`.
6. Hook at `base + offset` and force success:

```
const module = Process.findModuleByName('libflutter.so');
const addr = module.base.add(ptr('0x00740950')); // recompute per build/arch
Interceptor.attach(addr, {
onLeave(retval) {
retval.replace(0x1);
}
});
```

7. If `libflutter.so` is not loaded yet, install the hook after the linker resolves it — commonly by watching `linker64` symbols such as `do_dlopen` / `call_constructor` and calling your attach routine once the module appears.

## TLS bypass via Frida Codeshare + system CA

**When to use:** You only need to observe a pinned Flutter API and prefer not to rebuild `libflutter.so` or reverse the engine.

**Preconditions:** Rooted emulator/AVD with writable `/system` (system CA store); `frida-server` matching the host `frida` version; proxy (Burp/mitmproxy) on the host.

1. Install your proxy CA in the Android system store (hash/rename the DER certificate to the `cacerts` naming format and push it into `/system/etc/security/cacerts/`; requires writable `/system`).
2. Push and start `frida-server` as root:

```
adb push frida-server-17.0.5-android-x86_64 /data/local/tmp/frida-server
adb shell "su -c 'chmod 755 /data/local/tmp/frida-server && /data/local/tmp/frida-server &'"
```

3. Install host tooling and enumerate the package:

```
pip3 install frida-tools --break-system-packages
adb shell pm list packages -f | grep target
```

4. Spawn the app with the TLS-pinning neuter script (overrides the Flutter TLS verifier so dynamically generated proxy certs are accepted, side-stepping public-key pin comparison):

```
frida -U -f com.example.target --codeshare TheDauntless/disable-flutter-tls-v1 --no-pause
```

5. Route traffic to the proxy — emulator Wi-Fi proxy GUI, or:

```
adb shell settings put global http_proxy 10.0.2.2:8080
```

6. If direct routing fails, fall back:

```
adb reverse tcp:8080 tcp:8080
```

or a host-only VPN.

7. If the app ignores OS proxy settings, redirect sockets with a Frida shim (e.g. `frida4burp`) that hooks `dart:io` / BoringSSL socket creation and forces outbound TCP through your proxy — this defeats hardcoded `HttpClient.findProxyFromEnvironment` and Wi-Fi bypass lists. Set the proxy host/port in the script and chain it with the TLS bypass:

```
frida -U -f com.example.target --no-pause \
--codeshare TheDauntless/disable-flutter-tls-v1 \
-l frida4burp.js
```

8. iOS: use a Frida gadget or USB-attached `frida-server`; chaining socket redirect with the TLS bypass restores both routing and certificate acceptance.

9. Confirm interception in Burp/mitmproxy, then proceed to API testing (BOLA, token tampering, IDOR, authz).

## Forcing traffic through a proxy (non-hook methods)

**When to use:** The app honors proxy settings, or you need traffic to leave the device via your machine.

**Preconditions:** Physical device on a network you control, or an emulator.

| Method | Action |
| Emulator | Android Studio emulator → Settings ▶ Proxy → manual (`10.0.2.2:8080` from the guest) |
| ADB global proxy | `adb shell settings put global http_proxy 10.0.2.2:8080` |
| ADB reverse | `adb reverse tcp:8080 tcp:8080` |
| Physical device | Run an evil Wi-Fi AP with DNS spoofing, or use a Magisk module to edit `/etc/hosts` to point the API host at your machine |
| Firewall DNAT (root) | `iptables -t nat -A OUTPUT -p tcp -j DNAT --to-destination :` — forces traffic off-box to confirm TLS blocking; the BoringSSL hook is still required because verification happens inside `libflutter.so`, not the Android trust store |

## Static triage of the packaged app

**When to use:** First 10 minutes on any Flutter APK — before touching the engine, learn what is actually shipped.

**Preconditions:** `unzip`, `apktool`, `rg`.

1. Inventory the interesting entries:

```
unzip -l target.apk | grep -E "(libflutter|libapp|flutter_assets|kernel_blob)"
```

2. Extract libraries and check for version strings:

```
unzip -j target.apk "lib/arm64-v8a/libapp.so" "lib/arm64-v8a/libflutter.so" -d extracted_libs/
strings extracted_libs/libflutter.so | grep -E "^[0-9]+\.[0-9]+\.[0-9]+" | head
```

3. Decompile the host side and grep assets for hardcoded secrets:

```
apktool d target.apk -o apktool-out
rg -n -a "(https?://|api[_-]?key|token|secret|BEGIN (RSA|EC|PRIVATE)|supabase|stripe|aws)" \
apktool-out/assets/flutter_assets extracted_libs -S
```

**Notes:**

| Item | Meaning |
| `libapp.so` | AOT-compiled Dart payload |
| `assets/flutter_assets/` | Manifests, JSON/config, sometimes secrets and hidden feature flags |
| `kernel_blob.bin` | Present ⇒ debug/non-release build; prioritize it over AOT reversing |

## Reversing the Dart payload with blutter

**When to use:** ARM64 target and you need named Dart functions, the object pool, and ready-made Frida hook points from the AOT snapshot.

**Preconditions:** `blutter.py` with matching Dart/Flutter engine support; `rg`, `gitleaks` optional; output dir `extracted_libs/` containing `libapp.so` (and `libflutter.so` for the matching version).

1. Run the analyzer:

```
python3 blutter.py extracted_libs/ blutter-out
```

2. Grep the recovered data for endpoints and secrets:

```
rg -n -a "(https?://|api[_-]?key|token|secret|BEGIN (RSA|EC|PRIVATE)|supabase|stripe|aws)" \
blutter-out/pp.txt blutter-out/asm -S
```

3. Scan the object pool for secrets:

```
gitleaks detect -s blutter-out/pp.txt --no-git
```

4. Use `blutter-out/blutter_frida.js` as a starting hook set and adapt it to print arguments/return values of recovered functions.

**Outputs:**

| Artifact | Content |
| `asm/` | Annotated assembly with recovered Dart/library names |
| `pp.txt` | Object-pool dump — fastest place for endpoints, JWTs, keys, IVs, feature flags, C2 paths |
| `blutter_frida.js` | Starter hook stubs for recovered functions |

**Alternatives:** `unflutter` and `flutterdec` for fully static workflows or fast release-to-release diffs; blutter remains the shortest APK → named functions → hook points path.

## Platform-channel reconnaissance

**When to use:** You need the native attack surface — privileged platform actions are usually reached through MethodChannel/EventChannel, not the TLS layer.

**Preconditions:** `jadx` installed; device with `frida-server` for the runtime half.

1. Decompile the Android host:

```
jadx -r target.apk -d jadx-out
rg -n "MethodChannel|EventChannel|BasicMessageChannel|plugins\\.flutter\\.io|setMethodCallHandler|invokeMethod" jadx-out -S
```

2. Log channel names at runtime (fires very early during startup):

```
Java.perform(function () {
var MC = Java.use('io.flutter.plugin.common.MethodChannel');
MC.$init.overload('io.flutter.plugin.common.BinaryMessenger', 'java.lang.String')
.implementation = function (messenger, name) {
console.log('[+] MethodChannel: ' + name);
return this.$init(messenger, name);
};
});
```

3. For each channel, read the matching Java/Kotlin handler in `jadx-out` and the Dart caller in `blutter-out/asm/` to trace how sensitive data crosses the bridge.

**High-value channel semantics:** contacts, SMS, files, biometrics, device identifiers, push tokens, custom crypto helpers.

## Obfuscation and leaked build artifacts

**When to use:** The app was built with `--obfuscate --split-debug-info` and you have access to CI/CD, crash-upload buckets, update infrastructure, or build pipelines.

**Preconditions:** Access to the artifact store or pipeline workspace.

1. Search for symbol and obfuscation-map leakage:

```
rg -n -a --files-with-matches "app\\..*\\.symbols|SYMBOLS|obfuscation-map" <artifact-root>
```

2. Targets to look for:

| Artifact | Value |
| `app.*.symbols` | Dart symbol map |
| `SYMBOLS` | Dart symbol map |
| obfuscation-map JSON | Mapping of obfuscated identifiers |
| `--split-debug-info` output directory | Full symbol map |

**Scope limit:** `--obfuscate --split-debug-info` only renames symbols and stores the map externally; it does **not** encrypt `flutter_assets`, does not prevent native disassembly of `libapp.so`, and does not stop runtime hooks.
