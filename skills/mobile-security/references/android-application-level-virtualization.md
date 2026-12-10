# Android Application-Level Virtualization — Field Playbook

## Preconditions and tooling

| Requirement | Notes |
|---|---|
| `adb` with USB debugging | Physical device preferred; Android 9+ hides non-SDK interfaces |
| Target APK pulled | `adb shell pm path <pkg>` → `adb pull` the `base.apk`; re-signed/repackaged copies must be pulled from disk, not Play Store |
| Optional root | Needed for `/data/data`, `ptrace`, SELinux context checks. Without root, rely on `/proc/<pid>` of a debuggable or instrumented process |
| Optional Frida | Rootless `frida-server` (embedded in repackaged APK) or rooted device; `frida-tools` on the workstation |
| Static tooling | `apksigner`, `unzip`, `jadx`/`apktool`, `nm`/`readelf` |
| ART build ID | `adb shell getprop ro.build.version.release`, `ro.build.version.sdk`, `ro.product.cpu.abi` |

Known-good baseline to compare against: a normal install is Package-Manager–owned, has one implementation-specific randomized `/data/app/...` path, an app UID from `dumpsys package`, and code loaded by Zygote from the app's own `classes.dex`. Do not hardcode the historical `/data/app/<pkg>-1/base.apk` layout; newer releases differ.

---

## Establish whether the app runs virtualized

**When to use:** Whenever you need to know whether a target app is executing inside a cloning/container host, before testing any other layer.

1. Resolve the PID and UID of the running target:

```bash
PID=$(adb shell pidof com.target.pkg | tr -d '\r'); echo "PID=$PID"
adb shell "cat /proc/$PID/status" | grep -E '^(Name|Uid|Gid|TracerPid)'
```

2. Compare the process UID against the Package Manager's `userId` for that package:

```bash
adb shell dumpsys package com.target.pkg | grep -E 'userId=|appId=|sharedUserId=|codePath=|dataDir=|flags='
```

3. A container child typically reports the **host's** UID while its `/proc/<pid>/cmdline`, `exe`, and mapped `base.apk` belong to the host package. Record the mismatch — a process UID equal to a *different* package's `userId` is the signal.

4. List every process sharing that UID to spot sibling guests:

```bash
adb shell "ps -A -o USER,PID,PPID,NAME" | grep u0_a
```

5. Confirm the host's data directory is reachable by that UID:

```bash
adb shell "ls -ld /data/data/<host.pkg>"
adb shell "cat /proc/$PID/attr/current"
```

6. Record the app's own install footprint for later diffing:

```bash
adb shell pm path com.target.pkg
adb shell "ls -d /data/app/*com.target.pkg*" 2>/dev/null
```

---

## Compare normal install vs virtualized launch (dex load primitive)

**When to use:** When you must prove that code is being loaded from a host-controlled path rather than the installed artifact (stealthy loading / instrumentation of guest dex).

1. Hook the dex load entry points and log the absolute paths requested. `DexFile.openDexFile()` delegates to the native `openDexFileNative()` with absolute paths; virtualization layers redirect it.

```js
// dex-open.js  —  frida -U -f com.target.pkg -l dex-open.js
var DexFile = Java.use('dalvik.system.DexFile');
DexFile.openDexFile.overloads.forEach(function (ov) {
  ov.implementation = function () {
    var args = Array.prototype.slice.call(arguments);
    console.log('[openDexFile]', ov.argumentTypes.map(String).join(','), JSON.stringify(args[0]));
    return ov.apply(this, args);
  };
});
```

2. Also intercept `DexFile.loadDex` to capture files written to the device after launch:

```js
var DexFile = Java.use('dalvik.system.DexFile');
DexFile.loadDex.implementation = function (sourceName, outName, loader, opt) {
  console.log('[loadDex]', sourceName, '->', outName);
  return this.loadDex(sourceName, outName, loader, opt);
};
```

3. Cross-check logged paths against what the Package Manager believes is installed:

```bash
adb shell pm path com.target.pkg
adb shell "ls -l /data/data/<host.pkg>/files /data/data/<host.pkg>/code_cache 2>/dev/null"
```

4. Interpret: guest `classes.dex` paths outside the app's own `codePath` = host-controlled dex loading. Missing/empty `base.apk` mapping for the guest = code supplied entirely by the host.

5. Repeat with the host app running alone to establish which mappings are container-owned.

---

## Confirm shared-UID permission escalation

**When to use:** When assessing whether a guest inherits host-granted permissions it never declared — the "permission umbrella" pattern.

1. Extract the host's granted/requested permissions:

```bash
adb shell dumpsys package <host.pkg> | sed -n '/requested permissions/,/^[[:space:]]*install permissions/p' | grep 'android.permission'
adb shell dumpsys package <host.pkg> | sed -n '/runtime permissions/,/^$/p'
```

2. Extract the guest's declared permissions:

```bash
adb shell dumpsys package <guest.pkg> | sed -n '/requested permissions/,/^[[:space:]]*install permissions/p' | grep 'android.permission'
```

3. Compute the escalation surface (host grants the guest never declared):

```bash
comm -23 <(adb shell dumpsys package <host.pkg> | grep -o 'android.permission.[A-Z_]*' | sort -u) \
         <(adb shell dumpsys package <guest.pkg> | grep -o 'android.permission.[A-Z_]*' | sort -u)
```

4. Verify at runtime that the guest process actually holds those privileges — check UID equality and effective permission state:

```bash
adb shell "cat /proc/$PID/status" | grep -E '^Uid'
adb shell "ls -l /proc/$PID/fd" | grep -c '/data/data/'
```

5. Test guest→host data reachability from inside the guest process (no external sandbox bypass needed; the guest runs as the host):

```bash
adb shell run-as <host.pkg> ls files          # succeeds without root if guest == host UID
adb shell "ls -l /data/user/0/<host.pkg>/databases"
```

6. Extra guest-side abuse to test once you are executing code inside the guest: reading sibling guest databases (other apps in the same container), `ptrace` of sibling PIDs, and access to host-protected resources.

```bash
adb shell "ls -l /proc/*/cmdline 2>/dev/null | head"
adb shell "cat /proc/<sibling.pid>/status" | grep -E '^(Uid|TracerPid)'
```

7. Record the escalation matrix for the report:

| Host permission | Declared by guest? | Guest process holds it? | Impact |
|---|---|---|---|
| `android.permission.READ_SMS` | no | yes | SMS interception under shared UID |

---

## Enumerate guest APKs mapped into one process

**When to use:** When you suspect a container hosts multiple APKs in a single PID, and need the full set of co-resident code.

1. Pull the memory map and extract every mapped APK:

```bash
PID=$(adb shell pidof com.target.pkg | tr -d '\r')
adb shell "cat /proc/$PID/maps" > /tmp/maps.txt
grep -o '/data/app/[^ ]*\.apk' /tmp/maps.txt | sort -u
grep -c 'base\.apk' /tmp/maps.txt
```

2. Map each APK path back to a package name via its parent directory (the hash directory name is derived from the package):

```bash
grep -o '/data/app/[^/]*/base.apk' /tmp/maps.txt | sort -u | sed 's#/base.apk##'
```

3. A host `base.apk` plus an unrelated package in the same PID = co-residency confirmed. Two or more `base.apk` entries is the primary cloning indicator.

4. Corroborate with the process's own package identity:

```bash
adb shell "cat /proc/$PID/cmdline"; echo
adb shell "readlink /proc/$PID/exe"
```

5. Enumerate dex and native-library mappings that do not belong to any installed package (host-staged payload):

```bash
grep -o '/data/[^ ]*\.dex' /tmp/maps.txt | sort -u
grep -o '/data/[^ ]*\.so' /tmp/maps.txt | sort -u | grep -v '/data/app/'
```

---

## Detect hooking and instrumentation artifacts

**When to use:** When checking whether the target is instrumented (Frida gadget, Xposed/LSPatch bridge, custom hooks) at the moment of testing.

1. Search the live map for known instrumentation libraries and frameworks:

```bash
adb shell "cat /proc/$PID/maps" | grep -iE 'frida|gadget|xposed|lspatch|substrate|riru|zygisk'
adb shell "cat /proc/$PID/maps" | grep -iE 'frida-agent|linjector'
```

2. Confirm any hit on disk (a deleted file still shows a mapping):

```bash
adb shell "file /data/app/*/lib/arm64/libfrida-gadget.so" 2>/dev/null
adb shell "ls -l /proc/$PID/root/data/local/tmp"
adb shell "ls -l /data/data/<pkg>/files" | grep -iE 'frida|gadget'
```

3. Detect a Frida server listening on the device:

```bash
adb shell "ps -A | grep -iE 'frida'"
adb forward tcp:27042 tcp:27042 && frida-ps -H 127.0.0.1:27042
```

4. Detect an Xposed-style bridge loaded into the process (class-level check, no file on disk required):

```js
// find-bridge.js — frida -U -n <proc> -l find-bridge.js
Java.enumerateClassLoaders({
  onMatch: function (loader) {
    try {
      loader.findClass('de.robv.android.xposed.XposedBridge');
      console.log('[xposed-bridge]', loader.toString());
    } catch (e) {}
  },
  onComplete: function () {}
});
```

5. Check the guest's own classes for a module bridge without root, via the app process:

```js
Java.perform(function () {
  ['de.robv.android.xposed.XposedBridge','com.guoshi.lsposed','org.lsposed.lspd.core.Main'].forEach(function (n) {
    try { Java.use(n); console.log('[found]', n); } catch (e) {}
  });
});
```

6. Note load-bearing artifacts: injected `libfrida-gadget.so` inside the APK, `assets/` module archives, a modified `AndroidManifest.xml`, or a rewritten `application` class.

---

## Crash-tamper probe

**When to use:** When you suspect the host intercepts crash and lifecycle paths to hide guest faults or to rewrite behavior.

1. Clear logs, force a crash, and read the result:

```bash
adb logcat -c
adb shell am crash com.target.pkg
sleep 2
adb logcat -d | grep -iE 'FATAL EXCEPTION|AndroidRuntime|has died|Force finishing|crash'
```

2. Check whether the process actually died:

```bash
adb shell pidof com.target.pkg || echo "process gone"
```

3. Interpret:

| Observation | Conclusion |
|---|---|
| `FATAL EXCEPTION` in logcat, PID gone | Normal crash handling |
| No `FATAL EXCEPTION`, PID still alive or auto-restarted | Crash path swallowed/rewritten by the host |
| Crash logged but process survives with a new PID | Host-level restart/supervisor |

4. Repeat the probe for the host package and compare; hosts commonly intercept only guest crashes.

---

## Triage a repackaged or LSPatch-instrumented APK

**When to use:** When the artifact under test differs from the store build — signature, `application` class, or extra DEX indicates a patched or container-injected APK.

1. Establish artifact provenance and signature drift:

```bash
sha256sum target.apk
apksigner verify --print-certs target.apk
```

2. Inventory DEX, native libs, and embedded archives:

```bash
unzip -l target.apk | grep -Ei '\.dex|\.so|assets/.*\.(apk|zip|jar|dex)'
```

3. Look for known rootless-Xposed patch markers and module payloads:

```bash
unzip -l target.apk | grep -Ei 'lspatch|xposed|assets/xposed_init|assets/lspatch'
unzip -p target.apk assets/xposed_init 2>/dev/null
unzip -p target.apk assets/lspatch/config.json 2>/dev/null
```

4. Confirm the manifest was rewritten (patch frameworks usually swap the `application` class or add `meta-data`):

```bash
apktool d target.apk -o /tmp/apktool_out
grep -nE 'android:name=.*[Aa]pplication|xposed|module' /tmp/apktool_out/AndroidManifest.xml
```

5. Static triage of the added code:

```bash
jadx -d /tmp/jadx_out target.apk
rg -n 'XposedBridge|XposedHelpers|hookMethod|findAndHookMethod' /tmp/jadx_out
```

6. Compare against the legitimate build: same APK hash, same certificate, same DEX count, same `application` class. Any drift is a repackaging finding, not a product bug.

---

## Trace hook entry points to command dispatch

**When to use:** When a module is confirmed in-process and you need to establish what authority each of its handlers gains inside the target process.

1. Locate the dispatch surface in the decompiled output:

```bash
rg -n 'getRuntime\(\)\.exec|ProcessBuilder|Runtime\.exec' /tmp/jadx_out
rg -n 'case "|switch *\(.*command|equals\("cmd"' /tmp/jadx_out
```

2. Locate data-access handlers that take operator-supplied queries:

```bash
rg -n 'rawQuery|execSQL|compileStatement' /tmp/jadx_out
```

3. For each handler, determine the validation actually performed. A common real-world flaw: the query string is only checked for non-emptiness and the placeholder count is compared to the supplied argument count — no statement-type or table allowlist.

```java
// Weak validation pattern to look for
if (!sql.isEmpty() && countPlaceholders(sql) == args.length) {
    db.rawQuery(sql, args);   // reaches the signed-in app's live database handle
}
```

4. Establish the authority source: the handler runs inside the target's own process, so it inherits the target's live session, unlocked database handles, and decrypted state. There is no external sandbox bypass and no separate database decryption step.

5. Reach the handler through the module's own transport (typically a socket or a broadcast/service) and prove the impact end to end:

```bash
adb shell am startservice -n <pkg>/<dispatch.service> --es cmd "<read-only probe>"
adb forward tcp:<port> tcp:<port> && nc 127.0.0.1 <port>  # for socket-based dispatch
```

Use read-only probes first (schema listing, row count) before anything mutating.

6. Log the reachable surfaces from inside the process to confirm which handles exist:

```js
Java.perform(function () {
  var SQLiteDatabase = Java.use('android.database.sqlite.SQLiteDatabase');
  console.log('[sqlite] class present:', !!SQLiteDatabase);
});
```

---

## Audit hooks at authentication and derivation boundaries

**When to use:** When the target handles two-factor codes, passphrases, or key derivation and you need to distinguish a live-secret capture from a stored-hash extraction.

1. Enumerate authentication/derivation entry points statically:

```bash
rg -n 'TwoStepVerification|checkPassword|SRPHelper|getX|password|passphrase' /tmp/jadx_out
```

2. Hook the boundary **before** the secret is transformed. A reported module captured a plaintext two-step-verification password at a `SRPHelper.getX` boundary — that is runtime-input exposure, not extraction of a stored hash.

```js
// srp-hook.js — frida -U -f com.target.pkg -l srp-hook.js
Java.perform(function () {
  try {
    var SRPHelper = Java.use('org.telegram.messenger.SRPHelper');
    var getX = SRPHelper.getX.overload('java.lang.String');
    getX.implementation = function (s) {
      console.log('[SRPHelper.getX]', JSON.stringify(s));
      return getX.call(this, s);
    };
  } catch (e) { console.log('[!]', e); }
});
```

3. Capture a code you control so you can attribute the capture unambiguously (your own account, your own test secret).

4. Distinguish the classes of exposure:

| Observation | Exposure class |
|---|---|
| Plaintext captured at a method boundary in a live process | Runtime input interception |
| Hash/keystore blob read from app storage | Stored-secret extraction |
| Plaintext reconstructed after local key unwrap | In-process keystore hook (separate technique) |

5. Confirm the secret never traverses a boundary the module controls unencrypted, and that the module is loaded before the authentication routine runs (module load order matters — check the patch entry point).

---

## Recover secondary or runtime-loaded DEX

**When to use:** When the static primary DEX does not contain the behavior you are chasing — the patch entry point may fetch or load a module after launch.

1. Find the patch entry point and follow its loader:

```bash
rg -n 'DexClassLoader|PathClassLoader|InMemoryDexClassLoader|loadDex' /tmp/jadx_out
```

2. Intercept class-loader activity at runtime:

```js
// loaders.js — frida -U -f com.target.pkg -l loaders.js
Java.enumerateClassLoaders({
  onMatch: function (loader) {
    try {
      var cl = loader.findClass('dalvik.system.DexClassLoader');
      console.log('[loader]', loader.toString());
    } catch (e) {}
  },
  onComplete: function () {}
});
```

3. Capture dex written to disk at runtime:

```bash
adb shell "find /data/data/<pkg> -name '*.dex' -o -name '*.apk' -o -name '*.jar' 2>/dev/null"
adb shell "find /data/data/<pkg> /data/user/0/<pkg> -newer /data/system/packages.xml 2>/dev/null"
```

4. Dump loaded dex with the classic frida-dexdump pattern:

```bash
frida -U -f com.target.pkg -l frida-dexdump.js
```

```js
// frida-dexdump.js
var out = "/data/local/tmp/";
Java.perform(function () {
  var DexFile = Java.use('dalvik.system.DexFile');
  var paths = new Set();
  var DEXP = DexFile.loadDex.overload('java.lang.String', 'java.lang.String', 'java.lang.ClassLoader', 'int');
  DEXP.implementation = function (src, dst, loader, opt) {
    paths.add(src); console.log('[dex]', src);
    return DEXP.call(this, src, dst, loader, opt);
  };
});
```

5. Pull and analyze recovered artifacts:

```bash
adb pull /data/local/tmp/ /tmp/recovered/
jadx -d /tmp/jadx_recovered /tmp/recovered/*.dex
rg -n 'Xposed|hook|rawQuery|exec\(' /tmp/jadx_recovered
```

6. If the payload is fetched over the network, capture the endpoint and verify whether the download is integrity-checked:

```bash
adb shell "ls -l /data/data/<pkg>/files" | grep -iE 'mod|patch|hook'
```

---

## Validate ART hidden-API symbol availability for the device build

**When to use:** When an in-process hook fails to install. A failed symbol lookup usually means **build incompatibility**, not that hooking is impossible.

1. Record the device ART/OS build — the hidden-API surface changes between releases:

```bash
adb shell getprop ro.build.version.release
adb shell getprop ro.build.version.sdk
adb shell getprop ro.product.cpu.abi
adb shell getprop ro.build.fingerprint
```

2. Pull `libart.so` from the running build and resolve the symbol you need:

```bash
adb pull /apex/com.android.art/lib64/libart.so /tmp/libart.so
nm -D --defined-only /tmp/libart.so | grep -i 'ShouldDenyAccessToMember'
nm -DC --defined-only /tmp/libart.so | grep -i 'hiddenapi' | head -50
readelf --dyn-syms /tmp/libart.so | grep -i 'ShouldDenyAccessToMember'
```

3. Interpret the result against the known case: a captured Pine build looked up an older `art::hiddenapi::ShouldDenyAccessToMember` symbol; an added `Handle<mirror::Class>` parameter changed that symbol on the examined Android 16/17 ART builds. A lookup failure is a signature/ABI mismatch with this engine build.

4. Verify the symbol shape actually present, then match your hook's prototype to it exactly (parameter list and return type), including any `Handle<>`-style parameters.

5. Confirm the hook actually applies at runtime rather than trusting install success:

```js
Java.perform(function () {
  try {
    var Target = Java.use('org.telegram.messenger.SRPHelper');
    var m = Target.getX.overload('java.lang.String');
    console.log('[hook-check] overload count', Target.getX.overloads.length);
  } catch (e) { console.log('[!]', e); }
});
```

6. If a native hook is required, confirm the Frida ART hook works on that device before blaming the framework:

```bash
frida -U -f com.target.pkg -l frida-art-hook.js
```

7. Record the exact ART build string in the report; conclusions do not transfer between engine releases.

---

## Hardening notes

| Control | Action | Limits |
|---|---|---|
| Server-side attestation | Use Play Integrity for sensitive operations, verify tokens server-side, and combine with account- and transaction-level controls | One risk signal only; does not prove absence of runtime instrumentation |
| Stronger isolation | Use the Android Virtualization Framework (AVF) for supported system components and specialized workloads | VM isolation is materially different from an app container sharing a UID; availability is per-device |
| Permission minimization | Keep host containers' manifests minimal; remove every permission no guest needs — the shared-UID umbrella is only as wide as the host's grants | Does not stop an evil guest reaching other guests in the same container |
| Crash/log integrity | Monitor for suppressed `FATAL EXCEPTION` and tampered lifecycle signals on the server side | Local log tampering remains possible on a compromised device |
| Build integrity | Enforce signature pinning server-side and detect repackaged artifacts by hash/certificate | Play Store re-signing variants defeat naive hash checks |
