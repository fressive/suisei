## Toolkit selection (no-command workflow)

**When to use:** You want to patch an APK on a workstation without hand-driving the decompile/rebuild/sign chain, or you need to combine split APKs into one patchable artifact.

1. Pick a path from the table below.

| Tool | Use when | Notes |
|---|---|---|
| VS Code + APKLab extension | GUI-only decompile → edit → recompile → sign → install | Handles the whole chain inside the IDE |
| VS Code + `smalise` extension | Hand-editing smali with syntax validation | Catches malformed opcodes while you type |
| `apk.sh` | Scriptable patching, or joining split APKs into a single APK | Joins split sets and fixes public resource IDs |

2. Confirm `apktool` is the latest release before starting; older builds fail to decode modern resource formats.
3. Prefer the scriptable path when the target ships as split APKs — GUI flows are usually single-APK oriented.

## Split APK / App Bundle triage

**When to use:** The target is delivered as `base.apk` plus `split_config.*.apk` and patching only `base.apk` yields install failures or mismatched resources/native libs.

1. Enumerate installed split paths on the device:

```
adb shell pm path com.example.app
```

2. Pull the base and every split you need:

```
adb pull /data/app/.../base.apk
adb pull /data/app/.../split_config.arm64_v8a.apk
adb pull /data/app/.../split_config.en.apk
```

3. Choose one:
   - Rebuild the complete set and sign every APK with the same key.
   - Join the splits first (`apk.sh` handles joining plus public resource ID repair), then patch the merged APK as a single unit.
4. If your workflow is Frida/Objection repacking rather than smali patching, handle signature/SSL-pinning bypass separately — that is a different patching surface.

## Decompile the APK

**When to use:** You need readable smali, resources, and the manifest to locate flags, secrets, or anti-tamper logic.

1. Decode:

```
apktool d APP.apk
```

2. If decoding fails, install a newer apktool and retry; then fall back to resource-skipping decode:

```
apktool d -r APP.apk
```

`-r` leaves resources encoded, so use it only when the failure is in the resource section — you still get full smali source.

3. If the error mentions framework files, resolve the offending framework resource against the apktool framework documentation and re-decode.

4. Triage the output tree:

| Path | What to look for |
|---|---|
| `res/values/strings.xml` and all `res/values/*` | Hardcoded secrets, URLs, keys, hidden labels |
| `AndroidManifest.xml` | Exported components, providers, `android:process`, `initOrder`, permissions |
| `*.sqlite` / `*.db` | Bundled databases with pre-seeded data |
| `smali*/` | Logic, string comparisons, crypto calls |

## Smali editing: light changes and opcodes

**When to use:** You only need to flip a constant, change a comparison, or read/write an instance field.

1. Local registers are declared after `.locals` and before the body; parameter registers (`p0`, `p1`, …) occupy the highest register slots.
2. Apply the minimal edit that matches your goal:

| Intent | Snippet |
|---|---|
| Number constant | `const v9, 0xf4240` |
| Small int constant | `const/4 v8, 0x1` |
| String constant | `const-string v5, "wins"` |
| Add literal | `add-int/lit8 v0, v2, 0x1` |
| Multiply | `mul-int v0,v2,0x2` |
| Copy value | `move v1,v2` |
| Compare (ge / le / eq) | `if-ge` / `if-le` / `if-eq` |
| Read instance field | `iget v0, p0, Lcom/google/ctf/shallweplayagame/GameActivity;->o:I` |
| Write instance field | `iput v0, p0, Lcom/google/ctf/shallweplayagame/GameActivity;->o:I` |
| Loop label / jump | `:goto_6` … `if-ne v0, v9, :goto_6` / `goto :goto_6` |

3. Reference shape for a Java `System.out.println("Hello World")` method, useful as a template:

```
.method public static printHelloWorld()V
.registers 2
sget-object v0, Ljava/lang/System;->out:Ljava/io/PrintStream;
const-string v1, "Hello World"
invoke-virtual {v0,v1}, Ljava/io/PrintStream;->println(Ljava/lang/String;)V
return-void
.end method
```

## Smali rebuild breakers

**When to use:** Your edited method fails to assemble or crashes at runtime immediately after patching.

1. Prefer raising `.locals` over switching a method to `.registers` — parameter registers are aliased to the highest slots, so a blind `.registers` conversion reorders the argument layout.
2. Keep `move-result`, `move-result-wide`, `move-result-object` immediately after their matching `invoke-*`; any opcode inserted between them invalidates the method.
3. Remember `long` and `double` are wide types and consume a register pair (`v10` also claims `v11`).
4. Use the `/range` invoke variants when the argument list is long or contains high-numbered registers:

```
invoke-virtual/range {v0 .. v8}, Lsome/Class;->method([Ljava/lang/Object;)V
```

## Recompile, align, sign

**When to use:** Your edits are complete and you need an installable, signature-valid artifact.

1. Rebuild in the decompiled directory:

```
apktool b .
```

Output lands in `dist/`.

2. Align. Use `-P 16` when the APK ships `lib/*.so` so native libraries satisfy both 16 KiB and 4 KiB page devices:

```
zipalign -P 16 -f -v 4 infile.apk outfile.apk
```

Without native libs:

```
zipalign -v 4 infile.apk
```

3. Sign — pick exactly one signer, and sign **once**:
   - `jarsigner` **before** zipalign (legacy path, still fine for quick tests).
   - `apksigner` **after** zipalign (preferred; handles modern APK signature schemes).
4. Modern end-to-end flow:

```
apktool b . -o dist/app-unsigned.apk
zipalign -P 16 -f -v 4 dist/app-unsigned.apk dist/app-aligned.apk
apksigner sign --ks key.jks --out dist/app-signed.apk dist/app-aligned.apk
apksigner verify --verbose --print-certs dist/app-signed.apk
```

5. Legacy flow:

```
keytool -genkey -v -keystore key.jks -keyalg RSA -keysize 2048 -validity 10000 -alias
jarsigner -keystore key.jks path/to/dist/*
```

6. Any byte-level modification after `apksigner sign` invalidates the signature — re-sign afterwards.
7. `apksigner verify --print-certs` tells you both whether the artifact is installable and which certificate the app will present at runtime.

## Installing a self-signed rebuild

**When to use:** Installation fails with `INSTALL_FAILED_UPDATE_INCOMPATIBLE` or a certificate-mismatch error.

1. Cause: your key differs from the vendor key, so the new APK cannot replace the installed one. `adb install -r` does not bypass this.
2. Uninstall the original on the test device first (this wipes its app data — snapshot anything you need before deleting):

```
adb uninstall com.example.app
adb install dist/app-signed.apk
```

3. Re-verify the installed signature with `apksigner verify --print-certs` on the rebuilt artifact, or `dumpsys package com.example.app | grep -i signer` on device.

## Injecting log statements

**When to use:** You need runtime visibility into a value inside app logic (flags, counters, decrypted state).

1. Raise the declared local count by 2 (e.g. `.locals 10` → `.locals 12`) and use the next free register numbers (`v10`, `v11`).
2. Insert at the point of interest:

```
iget v5, p0, Lcom/google/ctf/shallweplayagame/GameActivity;->o:I
invoke-static {v5}, Ljava/lang/String;->valueOf(I)Ljava/lang/String;
move-result-object v1
const-string v5, "wins"
invoke-static {v5, v1}, Landroid/util/Log;->d(Ljava/lang/String;Ljava/lang/String;)I
```

3. Declare new locals after the `.locals` directive and before any existing `const` declarations.
4. Read the output:

```
adb logcat -s ActivityManager
```

## Showing a value with a Toast

**When to use:** A value is hidden behind a UI gate and you want it rendered on screen.

1. Add 3 to `.locals` in the target method.
2. Insert (renumber registers to fit the method):

```
const/4 v10, 0x1
const/4 v11, 0x1
const/4 v12, 0x1
iget v10, p0, Lcom/google/ctf/shallweplayagame/GameActivity;->o:I
invoke-static {v10}, Ljava/lang/String;->valueOf(I)Ljava/lang/String;
move-result-object v11
invoke-static {p0, v11, v12}, Landroid/widget/Toast;->makeText(Landroid/content/Context;Ljava/lang/CharSequence;I)Landroid/widget/Toast;
move-result-object v12
invoke-virtual {v12}, Landroid/widget/Toast;->show()V
```

3. Rebuild, align, sign, uninstall the original, install the patched build.

## Patching signature / installer integrity checks

**When to use:** A repacked build launches, immediately detects tampering (dialog, `finish()`, `System.exit()`, telemetry), and refuses to run.

1. Search JADX or the smali tree for these symbols:

| Symbol | Meaning |
|---|---|
| `GET_SIGNATURES` | Legacy signer retrieval |
| `GET_SIGNING_CERTIFICATES` | Modern signer retrieval (API 28+) |
| `apkContentsSigners` | Signer byte array |
| `MessageDigest` | Hashing of signer bytes |
| `SHA-256` | Digest algorithm |
| `Base64` | Encoding of the hash before comparison |
| `getInstallerPackageName` | Installer-source check |
| `com.android.vending` | Play Store install-source check |

2. Typical modern pattern: `PackageManager.getPackageInfo(..., GET_SIGNING_CERTIFICATES)` → hash signer bytes → compare with a hardcoded constant.
3. Patch the outcome instead of the whole routine — force the flag true, or invert the branch:

```
const/4 v0, 0x1
```

```
if-eqz v0, :tamper_detected
if-nez v0, :tamper_detected
```

4. If the verification routine is large, find the **last** comparison before the error path (dialog / `finish()` / `System.exit()` / telemetry) and patch only that.
5. Rebuilt, aligned, signed, uninstalled, reinstalled — re-test that the check is actually bypassed at runtime.

## Loading a native library at controlled startup

**When to use:** You need a native library (logger, gadget, hook) initialised before the code you want to observe, and it must not raise `UnsatisfiedLinkError`.

1. Confirm the ABI variant exists under `lib/` (`arm64-v8a`, `armeabi-v7a`, …) and that its name matches the string you pass (without the `lib` prefix / `.so` suffix).
2. Choose the earliest viable injection point from the table below.

| Injection point | When it runs | Limitation |
|---|---|---|
| `<clinit>` static initializer | Class initialization | Not necessarily process start |
| `Application.onCreate()` | After the Application object is created | Too late to see work done by content providers |
| Content provider `onCreate()` | Before `Application.onCreate()` | Does not precede the Application constructor / `attachBaseContext()` |

3. Static initializer variant:

```
.class public Lcom/example/App;
.super Landroid/app/Application;

.method static constructor ()V
.registers 1
const-string v0, "sotap"
invoke-static {v0}, Ljava/lang/System;->loadLibrary(Ljava/lang/String;)V
return-void
.end method
```

4. `Application.onCreate()` variant:

```
.method public onCreate()V
.locals 1

const-string v0, "sotap"
invoke-static {v0}, Ljava/lang/System;->loadLibrary(Ljava/lang/String;)V

invoke-super {p0}, Landroid/app/Application;->onCreate()V
return-void
.end method
```

5. Provider variant — find a provider in the **same `android:process`** as the code under observation in `AndroidManifest.xml`, then insert at the top of its existing `onCreate()Z` (keeping the original return path and init logic):

```
const-string v0, "sotap"
invoke-static {v0}, Ljava/lang/System;->loadLibrary(Ljava/lang/String;)V
```

6. Register budget for the provider case: use a free low-numbered local (`v0` above); if none, raise `.locals` — and for a `.registers` method, account for parameter aliases before raising the total.
7. Ordering rules:
   - Among providers sharing a process, `android:initOrder` decides who runs first — patch the earliest suitable provider, or add a dedicated provider with a higher order to run ahead of the rest.
   - A provider in a different `android:process` loads the library into that process only.
   - Patching a provider's `onCreate()` cannot precede that provider class's own `<clinit>`.

## Rule-based smali hunting

**When to use:** The smali tree is too large to read manually; you want a fast triage pass for anti-analysis logic and hardcoded secrets.

1. Treat every hit as a **lead** — verify it in surrounding smali or in reconstructed Java/Kotlin before acting.
2. Configure three filters:
   - **Library suppression** — ignore or tag matches under third-party namespaces.
   - **Context hints** — require the suspicious literal near the API that consumes it (same method, or within N lines).
   - **Confidence** — rank each finding as high/medium to suppress noise.
3. Default library prefixes to suppress:

```
Landroidx/
Lkotlin/
Lkotlinx/
Lcom/google/
Lcom/squareup/
Lokhttp3/
Lokio/
Lretrofit2/
```

4. Example rule shape:

```
{
"category": "root_check",
"regex_patterns": [
"(?i)invoke-static .*Runtime;->getRuntime\\(\\).*->exec\\(.*\\"(su|magisk|busybox)\\"",
"(?i)const-string [vp0-9, ]+\\"(/system/xbin/su|/system/bin/su|/sbin/su)\\""
],
"context_hint": "Only report when the same method also calls File;->exists/canExecute or Runtime;->exec."
}
```

5. Additional heuristics worth encoding:

| Category | Signal | Required context |
|---|---|---|
| Root package check | `com.topjohnwu.magisk`, `/data/local/tmp` | Nearby `PackageManager;->getPackageInfo` or `File;->exists` |
| Emulator check | `ro.kernel.qemu`, `generic`, `goldfish` | Nearby `Build.*` getters plus `->equals` / `->contains` / `->startsWith` |
| Hardcoded secret | `const-string` | Nearby `.field` or `move-result` identifier containing `password`, `token`, `api_key`; explicitly exclude UI-only markers such as `AutofillType`, `InputType`, `EditorInfo` |

6. Output: sorted list of method paths, matched literals, and confidence level — then jump straight into those methods in JADX for confirmation.
7. Rule-driven scanners built on this model (e.g. PulseAPK Core with its smali detection rule set) are a usable starting point for the rule file.
