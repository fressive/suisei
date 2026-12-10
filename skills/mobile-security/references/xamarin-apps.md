# Xamarin / .NET MAUI Apps — Field Playbook

## Runtime Fingerprinting (Do This First)

**When to use:** Immediately after obtaining the APK/IPA, before investing in Mono tooling. Layout determines every later step.

1. Inventory the package for runtime markers:

```
unzip -l app.apk | grep -E "assemblies(/|\.blob)|libassemblies|libassembly-store|libaot-|libmonosgen|libmonodroid|libxamarin-app|libcoreclr"
```

2. Read the result as a decision table:

| Artifact found | Runtime / layout | Tooling path |
|---|---|---|
| `assemblies/*.dll`, `unknown/assemblies/assemblies.blob` | Classic Xamarin / older MAUI (Mono) | `pyxamstore`, `xamarin-decompress`, dnSpy/ILSpy |
| `libassemblies.<abi>.blob.so` | .NET MAUI 9, MonoVM store layout | ELF payload dump → XABA → XALZ |
| `libassembly-store.so` (loadable `payload` section, `_assembly_store` exported) | .NET MAUI 9, CoreCLR layout | ELF payload dump → XABA → XALZ |
| `libaot-*.so` | Mono AOT present | Managed decompile still useful; IL patching alone may not change behavior |
| `libmonosgen-2.0.so`, `libmonodroid.so` | Mono runtime present | `frida-mono-api`, Fridax, Mono method interception viable |
| `*.aotdata.*` (iOS) | iOS full AOT | Native hooks only; IL bodies are placeholders |
| Native libs, no Mono artifacts | NativeAOT / CoreCLR-era | Start with native libs, exported bridges, Frida native hooks |

3. Confirm split packages before concluding assemblies are absent. App Bundles can ship the store and Mono runtime in `config.<abi>.apk`. Acquire all splits from the same build.

```
apktool d app.apk -o app_split
ls app_split/split_config.*
```

4. Debug-APK caveat: Fast Deployment can keep assemblies **outside** the APK and sync them from the host/device filesystem. Missing assemblies in a dev build is not proof of a native target — pull from device:

```
adb shell run-as <pkg> ls -R files
adb shell run-as <pkg> find . -name '*.dll' -o -name 'assemblies.blob'
```

## Classify Compilation Mode

**When to use:** After fingerprinting, before choosing hook strategy. Determines whether managed interception is possible at all.

| Platform | Mode | Notes |
|---|---|---|
| Android | Debug → JIT enabled | Managed hooks work directly |
| Android | Release → Mono AOT (`libaot-*.so`) + assembly store | Decompile for logic; patch native stubs for behavior |
| iOS / Mac Catalyst | Full AOT (JIT forbidden on device) | `frida-mono-api` sweet spot not applicable; use native hooks |
| iOS (subset) | Mono interpreter enabled per-assembly | Interpreted assemblies remain ideal hook points |
| Modern MAUI | NativeAOT / newer CoreCLR Android | Treat as native reversing target first |

Precondition: only conclude "native only" after the fingerprint in the previous section shows no Mono artifacts.

## Extract Assemblies — Classic Xamarin Layout

**When to use:** Target ships `unknown/assemblies/*.dll` or `assemblies.blob`.

1. Unpack the APK.

```
unzip app.apk -d app_unpacked
ls app_unpacked/unknown/assemblies/
```

2. If entries are XALZ-compressed, decompress before decompiling (see XALZ section). Fast check:

```
find app_unpacked -type f \( -name '*.dll' -o -name 'assemblies.blob' \) -exec sh -c 'head -c4 "$1" | xxd -p' _ {} \;
```

3. Unpack `assemblies.blob` with `pyxamstore`:

```
pyxamstore unpack -d /path/to/decompressed/apk/assemblies/
```

4. Repack after patching:

```
pyxamstore pack
```

Precondition: `pyxamstore` operates on the store directory, not the whole APK.

## Extract Assemblies — MAUI 9 Store Inside an ELF Payload

**When to use:** Target ships `libassemblies.<abi>.blob.so` or `libassembly-store.so`, and no plain `assemblies/` directory.

1. Unpack and locate the container:

```
unzip app.apk -d app_unpacked
TARGET_SO=$(find app_unpacked/lib -name 'libassembly-store.so' -o -name 'libassemblies*.blob.so' | head -n 1)
echo "$TARGET_SO"
```

2. Inspect the section headers:

```
llvm-readelf --section-headers "$TARGET_SO"
```

3. Classify the layout (MonoVM vs CoreCLR) — this decides whether a Mono-only extractor works unchanged:

```
llvm-readelf --section-headers "$TARGET_SO" | grep payload
llvm-readelf --dyn-symbols "$TARGET_SO" | grep _assembly_store
```

| Signal | Layout | Runtime resolution |
|---|---|---|
| `payload` section non-loadable (no `A` flag / address `0`) | MonoVM (typically `libassemblies.<abi>.blob.so`) | Runtime scans the APK ZIP and parses section headers manually |
| `payload` section loadable (`SHF_ALLOC` / `PT_LOAD`) **and** `_assembly_store` exported | CoreCLR (`libassembly-store.so`) | Runtime uses `dlopen()` + `dlsym()` |

4. Dump the payload section:

```
llvm-objcopy --dump-section=payload=payload.bin "$TARGET_SO"
hexdump -c -n 4 payload.bin
```

Expected magic: `XABA` (`0x41424158`).

5. Store format version to expect when carving manually: **version 3** for MonoVM stores, **version 4** for CoreCLR stores. Entry layout differs between them — follow the dotnet/android assembly-store documentation for the version you detected in step 3.

6. Do not strip the container. `strip` / `llvm-strip` on `libassemblies.*.blob.so` can silently remove the non-standard payload section, destroying the assembly store. Exclude it from any strip pass.

## XALZ Decompression

**When to use:** Extracted store entries (or raw `assemblies.blob` / `resources/assemblies` files) start with the magic `XALZ` and will not open in a decompiler.

1. Detect the wrapper:

```
head -c4 extracted.dll | xxd -p    # expect 58414c5a for XALZ
```

2. Decompress: header is 4-byte magic, then uncompressed size as little-endian `uint32` at bytes `8:12`, compressed data from byte `12` onward, LZ4 block format.

```python
import struct
import lz4.block

def decompress_xalz(data: bytes) -> bytes:
    assert data[:4] == b"XALZ", "not XALZ"
    size = struct.unpack("<I", data[8:12])[0]
    return lz4.block.decompress(data[12:], uncompressed_size=size)
```

3. Batch-decompress a whole tree:

```python
import os, struct, lz4.block
from xamarout import xalz

for root, _, files in os.walk("."):
    for f in files:
        p = os.path.join(root, f)
        with open(p, "rb") as fh:
            if fh.read(4) != b"XALZ":
                continue
        xa = xalz.XamarinCompressedAssembly(p)
        xa.write(os.path.join("decompressed", f))
```

Precondition: `pip install lz4 xamarout`.

4. Validate output is a real PE before spending time in a decompiler:

```
file extracted_dlls/*.dll | grep -c 'PE32'
```

## One-Shot Extractors (Skip Manual Carving)

**When to use:** You need decompiler-ready DLLs from a MAUI 9 package and want the ELF/XABA/XALZ chain handled for you.

1. `pymauistore` — extracts the ELF payload, parses the XABA store, and decompresses XALZ entries.

```
pip install pymauistore
pymauistore --help
```

2. `mauidll` (Crystal) — outputs decompiler-ready DLLs directly from either `libassembly-store.so` or `libassemblies.<abi>.blob.so`.

```
git clone https://github.com/BishopFox/mauidll
cd mauidll
crystal build --release mauidll.cr -o mauidll
./mauidll libassembly-store.so extracted-dlls
```

Preconditions: Crystal 1.20.x toolchain at build time; no Crystal or separate LZ4 package needed at runtime. The optional output directory defaults to `dlls`. The valid PE (`MZ`) count printed is your integrity check before opening files in ILSpy.

## iOS (IPA) Handling

**When to use:** Target is an iOS/Mac Catalyst build with `*.aotdata.*` files.

1. Extract the container:

```
unzip app.ipa -d app_ipa
ls app_ipa/Payload/*.app/Frameworks/ | head
```

2. Locate managed assemblies and AOT data:

```
find app_ipa -name '*.dll' -o -name '*.aotdata.*' | head -50
```

3. Decompile the `.dll` files directly — a large portion of app logic (business rules, string handling, crypto usage) is still visible.

4. Expect empty IL bodies in AOT-compiled assemblies. Patching the DLL alone changes nothing; hook the native stubs (Frida) instead.

5. Check whether the Mono interpreter is enabled for any assemblies — those remain the friendliest managed hook targets.

## Static Analysis of Assemblies

**When to use:** After DLLs are extracted and decompressed.

1. Open in a .NET decompiler. Use maintained forks; the original dnSpy is archived.

| Tool | Use |
|---|---|
| dnSpyEx | Windows GUI, edit + debug .NET 8 / MAUI assemblies, preserves debug symbols on re-save |
| ILSpy | Cross-platform CLI/GUI decompilation, scripting for bulk searches |
| dotPeek | Read-only .NET decompiler, good for quick triage |

2. Grep the extracted set for secrets, endpoints, and auth logic:

```
find extracted_dlls -name '*.dll' -print0 | xargs -0 strings -a > all_strings.txt
grep -iE 'api[_-]?key|client[_-]?secret|bearer|Authorization|password|passwd|\.p12|\.pfx|keystore|private[_-]?key' all_strings.txt
grep -oE 'https?://[A-Za-z0-9._~:/?#@!$&'"'"'()*+,;=%-]+' all_strings.txt | sort -u
```

3. Look for certificate-pinning code and root/emulator detection:

```
grep -iE 'ServerCertificateValidation|CertificatePin|TrustEvaluator|X509Trust|SslStream|HttpClientHandler' all_strings.txt
grep -iE 'isRooted|RootBeer|su |magisk|frida|substrate|debugger|IsDebuggerPresent|ptrace' all_strings.txt
```

4. Note that debug symbols and PDB paths in the assemblies leak internal project structure, environment names, and endpoint hosts — treat them as findings.

## Managed Hooking with frida-mono-api

**When to use:** Mono runtime confirmed present (`libmonosgen-2.0.so` / `libmonodroid.so`) and a managed method must be intercepted or called.

Preconditions: `frida` and `frida-mono-api` installed; target device/emulator rooted or Frida-server running; the method must not be fully AOT-compiled.

1. Attach after app launch and enumerate loaded images:

```
frida -U -l hooks.js com.target.app
```

2. Hook template:

```javascript
const mono = require('frida-mono-api');
Mono.ensureInitialized();
Mono.enumerateLoadedImages().forEach(i => console.log(i.name));
const klass = Mono.classFromName("Namespace", "Class");
const m = Mono.methodFromName(klass, "Method", 2);
Mono.intercept(m, { onEnter(args){ console.log(args[1].toInt32()); } });
```

3. Operational caveats:
   - Early spawn (`frida -f`) is unreliable for Mono hooks; the runtime modules are not loaded yet. Attach after launch, or delay the hook until Mono is initialized.
   - Full-AOT iOS and NativeAOT targets are outside the useful range of `frida-mono-api` — switch to native hooks/stubs.
   - If only some assemblies run interpreted, hook those.

4. Useful managed entry points once the runtime is up:

| Target | Purpose |
|---|---|
| `System.Net.Http.HttpClient.SendAsync` | Redirect/inspect all HTTP traffic |
| `System.Net.Http.HttpClientHandler` ctor | Swap handler to disable pinning |
| `Xamarin.Essentials.SecureStorage.GetAsync/SetAsync` | Read/write secure storage values |
| `Microsoft.Maui.Storage.SecureStorage.GetAsync/SetAsync/RemoveAll` | MAUI secure storage |
| `Microsoft.Maui.Storage.Preferences.Get/Set/ContainsKey/Clear` | Plain preferences dump |

## SSL Pinning Bypass

**When to use:** Traffic is blocked by certificate pinning, or the app fails TLS interception.

Preconditions: Mono runtime present and the pinning is implemented in managed code (not native `SecTrust`/`OkHttp` pinning).

1. Run the unpin script **after** the app has started:

```
frida -U -l dist/xamarin-unpin.js com.target.app --no-pause
```

2. The Mono ≥6 version hooks `System.Net.Http.HttpClient.SendAsync` and swaps the handler for a permissive one, so it also defeats pinning implemented in custom handlers.

3. If the app uses native pinning or the Mono hook does not fire, fall back to the generic Android native workflow (Frida `SSLContext`/`TrustManager` hooks) or iOS `SecTrustEvaluate`/`NSURLSession` hooks.

4. Always confirm the bypass works before drawing conclusions: any request failure may be pinning, proxy config, or app-level cert trust.

## Storage Targets (High Value, Low Friction)

**When to use:** Before fighting KeyStore/Keychain directly — managed storage wrappers usually yield tokens, env selectors, and feature flags immediately.

1. Locate storage-related types:

```
find extracted_dlls -name '*.dll' -print0 | \
xargs -0 strings -a | grep -E \
'LegacySecureStorage|Xamarin\.Essentials|Microsoft\.Maui\.Storage|microsoft\.maui\.essentials\.preferences|xamarinessentials'
```

2. Know the backing stores:

| Platform | API | Backing store identifier |
|---|---|---|
| Android | `Microsoft.Maui.Storage.SecureStorage` | file named `<package>.microsoft.maui.essentials.preferences` |
| Android | `Xamarin.Essentials.SecureStorage` | `<package>.xamarinessentials` |
| iOS | `Microsoft.Maui.Storage.SecureStorage` | Keychain service `<bundle-id>.microsoft.maui.essentials.preferences` |
| iOS | `Xamarin.Essentials.SecureStorage` | Keychain service `<bundle-id>.xamarinessentials` |

3. Dump values at runtime with the managed hooks above (hook `GetAsync` and log the returned string), or read the Android file directly:

```
adb shell run-as <pkg> ls files/shared_prefs
adb shell run-as <pkg> cat files/shared_prefs/<package>.microsoft.maui.essentials.preferences.xml
```

4. `Preferences` is not a secret store but commonly holds API base URLs, first-launch flags, environment selectors, and feature flags — read `Preferences.Get/ContainsKey`.

5. Migration residue: during Xamarin.Forms → MAUI migrations a `LegacySecureStorage` helper reads old Xamarin.Essentials data. If present, test whether old and new namespaces coexist and whether reinstall/upgrade paths leave reusable tokens behind.

6. iOS reinstall trap: uninstalling does not remove Keychain entries, so a reinstall inherits old SecureStorage data. Reset explicitly before "fresh install" tests:

```
# remove the app's keychain items (requires the app's keychain access group / entitlement)
security delete-generic-password -s "<bundle-id>.microsoft.maui.essentials.preferences"
```

## Patching, Repacking, Re-signing

**When to use:** After modifying assemblies to tamper with protection logic (e.g., bypassing a client-side check).

1. Patch in dnSpyEx (edit and re-save preserves debug symbols) or ILSpy (patch IL and save).
2. Repack the assembly store if you edited store contents:

```
pyxamstore pack
```

3. Re-zip the APK, preserving structure (do not strip the store container):

```
cd app_unpacked && zip -r ../app_patched.apk .
```

4. Re-sign with the Uber APK Signer (signs multiple APKs with the same key):

```
java -jar uber-apk-signer.jar --apks app_patched.apk --out signed/
```

Preconditions: `zipalign`/`apksigner` on `PATH`, a debug keystore for the target package (signature-dependent APIs may break otherwise), and re-install over the original requiring uninstall first if the key changed.

5. Verify the install and that the patched path is reached:

```
adb install -r signed/app_patched.apk
adb shell dumpsys package <pkg> | grep -i version
```

6. Expect to re-apply any runtime bypass (root detection, pinning) after patching, since the app may behave differently on first launch.

## Root/Emulator Detection Bypass

**When to use:** App exits on a rooted or instrumented device before any analysis can proceed.

1. Use community Frida scripts: `xamarin-antiroot`, `xamarin-root-detect-bypass`.
2. Load after launch (Mono runtime must be initialized):

```
frida -U -l xamarin-root-detect-bypass.js com.target.app
```

3. If detection is native (JNI into `libnativehelper.so`, `/proc` scans, Magisk path checks), use generic native Frida hooks on `fopen`, `access`, `stat`, and `system` rather than managed hooks.

4. Fall back to a non-rooted device image plus a hardware-backed proxy if the app's integrity checks are aggressive — document the constraint in the report.

## Quick Report Evidence Checklist

**When to use:** Closing out a Xamarin/MAUI engagement.

| Check | Evidence to capture |
|---|---|
| Runtime identified | Section listing from the fingerprint command; store layout (MonoVM vs CoreCLR) |
| Secrets in assemblies | String hits with assembly name and type |
| Transport security | Pinned hostnames, custom `HttpClientHandler`, native pinning presence |
| Local storage | SecureStorage / Preferences contents, migration residue, keychain persistence |
| Platform-specific | iOS keychain retention after uninstall; Android `shared_prefs` + app-private files |
| Native surface | `libmonosgen`, `libaot-*`, `libnativehelper.so`, exported JNI bridges |
| Disclosure | Debug symbols, PDB paths, internal hostnames, environment selectors |
