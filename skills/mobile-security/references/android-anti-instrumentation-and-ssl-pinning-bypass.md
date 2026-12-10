# Android Anti-Instrumentation & SSL Pinning Bypass — Field Playbook

Scope: regain dynamic analysis on apps that detect root/instrumentation or enforce TLS pinning. Patching/repacking is the fallback, not the default.

## Triage order

| # | Technique | Use when | Repack required? |
|---|---|---|---|
| 1 | Magisk DenyList | App only runs naive root checks (`su`, Magisk paths, `getprop`) | No |
| 2 | Zygisk off / KernelSU / APatch | App crashes on Zygote injection or fails Play Integrity attestation | No |
| 3 | Codeshare drop-ins (30 s) | Light protection, unknown checks | No |
| 4 | Medusa | Need fast SSL unpinning + root/emulator bypass in one pass | No |
| 5 | Auto-Frida | Checks fire in `Application.onCreate()`; need consolidated hooks | No |
| 6 | Late attach (`-n`) | Spawn-mode (`-f`) gets detected | No |
| 7 | Static triage (Jadx + strings) | Need class/method names to stub | No |
| 8 | Java runtime stubbing | Known guard methods | No |
| 9 | Build-field spoofing | Emulator/VM heuristics | No |
| 10 | SSL pinning hook (Java) | Custom TrustManager / HostnameVerifier | No |
| 11 | LSPosed + SSL Kill Switch | Persistent, no Frida attach wanted | No |
| 12 | phantom-frida | App greps `/proc`, D-Bus, ports, symbols for Frida | No |
| 13 | mTLS trust-only hook | Client cert no longer sent after trust-all hook | No |
| 14 | mTLS keystore dump | Need client cert/key from live in-process load | No |

## Detection surface

| Class | Signals |
|---|---|
| Root | `su` binary, Magisk paths, `getprop` values, root package names |
| Frida/debugger (Java) | `Debug.isDebuggerConnected()`, `ActivityManager.getRunningAppProcesses()`, `getRunningServices()`, `/proc` scans, classpath, loaded libs |
| Native anti-debug | `ptrace()`, direct syscalls, anti-attach, breakpoint/inline-hook detection |
| Early init | `Application.onCreate()` or process-start hooks that crash when instrumentation is present |
| TLS pinning | custom `TrustManager`/`HostnameVerifier`, OkHttp `CertificatePinner`, Conscrypt, native pins |

---

## Root hiding with Magisk DenyList

**When to use:** app refuses to start or reports rooted based on obvious indicators only.

**Preconditions:** Magisk installed, device rooted, bootloader unlocked, ADB access.

1. Enable Zygisk in Magisk.
2. Enable DenyList.
3. Add the target package to DenyList.
4. Reboot the device.
5. Relaunch the app and retest.

**Notes:** DenyList neutralizes naive `su`/Magisk-path/`getprop` checks only. It does not defeat attestation.

## Play Integrity / Zygisk workarounds

**When to use:** banking/ID apps tie runtime checks to Play Integrity, or crash as soon as Zygote injection loads.

**Preconditions:** Magisk with Zygisk toggle, or KernelSU/APatch available; Play Store services patchable.

1. Toggle Zygisk off, reboot, retry the app. Some targets crash merely on Zygote injection.
2. If attestation blocks login, patch Google Play Services with PlayIntegrityFix / Fork + TrickyStore, or use ReZygisk / Zygisk-Next for testing only.
3. Keep the target package in DenyList; remove LSPosed modules that leak build props.
4. For one-off runs, switch to KernelSU or APatch (no Zygote injection) to stay under Zygisk heuristics, then attach Frida.

## Drop-in Frida scripts (30-second test)

**When to use:** unknown but lightly protected target; want a fast signal before custom work.

**Preconditions:** `frida-tools` installed, `frida-server` running on device, USB debugging enabled.

1. Pull candidate scripts: `anti-root-bypass.js`, `anti-frida-detection.js`, `hide_frida_gum.js`.
2. Run the drop-in:

```
frida -U -f com.example.app -l anti-frida-detection.js
```

**Notes:** these stub Java root/debug checks, process/service scans, and native `ptrace()`. Hardened targets need tailored hooks.

## Medusa (Frida framework)

**When to use:** want prebuilt modules for SSL unpinning, root/emulator bypass, HTTP logging, crypto key interception without writing hooks.

**Preconditions:** Python 3, `frida`/`frida-tools` on PATH, rooted device with `frida-server` running.

1. Clone and install:

```
git clone https://github.com/Ch0pin/medusa
cd medusa
pip install -r requirements.txt
python medusa.py
```

2. In the interactive shell:

```
show categories
use http_communications/multiple_unpinner
use root_detection/universal_root_detection_bypass
run com.target.app
```

3. Cherry-pick individual modules if you only need one capability.

## Auto-Frida (spawn mode + consolidated hooks)

**When to use:** checks execute very early, or multiple bypass modules would double-hook the same API.

**Preconditions:** Python 3, ADB, `frida-server` reachable; tool can auto-install `frida`/`frida-tools`.

1. Install:

```
git clone https://github.com/ommirkute/Auto-Frida.git
cd Auto-Frida
pip install -r requirements.txt
python auto_frida.py
```

2. Select the target device if multiple are attached.
3. Run detection first to enumerate protections (spawn mode installs hooks before `Application.onCreate()`).
4. Generate the consolidated bypass script; each Java method / native symbol is hooked once to avoid overlapping-hook crashes.
5. Execute the generated script immediately, or merge it with your own hooks.

**Server lifecycle check:** verify process alive, port `27042` listening, and `frida-ps` handshake succeeds before downloading/restarting the server.

## Attach late to dodge init-time detectors

**When to use:** spawn-mode injection (`-f`) or Gadget is detected, but the app runs normally when launched by hand.

**Preconditions:** app already running and UI loaded.

1. Launch the app normally (launcher or `adb shell am start`).
2. Attach by process name:

```
frida -U -n com.example.app
```

3. If a Gadget build is in use, explore it with:

```
aobjection --gadget com.example.app explore
```

4. Keep the session alive; map and stub the checks you find.

## Static triage with Jadx and string hunting

**When to use:** need exact class/method names before writing stubs.

**Preconditions:** JADX installed; APK pulled.

1. Open the APK in JADX and search for: `frida`, `gum`, `root`, `magisk`, `ptrace`, `su`, `getprop`, `debugger`.
2. Inspect these APIs as likely hook targets:
   - `android.os.Debug.isDebuggerConnected`
   - `android.app.ActivityManager.getRunningAppProcesses` / `getRunningServices`
   - `java.lang.System.loadLibrary` / `System.load` (native bridge)
   - `java.lang.Runtime.exec` / `ProcessBuilder` (probe commands)
   - `android.os.SystemProperties.get` (root/emulator heuristics)
3. Note the namespace of suspected guards, e.g.:

```
public boolean isFridaDetected() {
return getRunningServices().contains("frida");
}
```

## Runtime stubbing with Frida (Java)

**When to use:** guard methods identified, app can be hooked without repacking.

**Preconditions:** Frida attached, target in scope.

1. Override the guard and the debugger check:

```
Java.perform(() => {
const Checks = Java.use('com.example.security.Checks');
Checks.isFridaDetected.implementation = function () { return false; };

const Debug = Java.use('android.os.Debug');
Debug.isDebuggerConnected.implementation = function () { return false; };

const AM = Java.use('android.app.ActivityManager');
AM.getRunningAppProcesses.implementation = function () { return java.util.Collections.emptyList(); };
});
```

2. Neutralize a root check (adapt package/class names):

```
Java.perform(() => {
try {
const RootChecker = Java.use('com.target.security.RootCheck');
RootChecker.isDeviceRooted.implementation = function () { return false; };
} catch (e) {}
});
```

3. Log-then-neuter to confirm execution flow:

```
Java.perform(() => {
const Det = Java.use('com.example.security.DetectionManager');
Det.checkFrida.implementation = function () {
console.log('checkFrida() called');
return false;
};
});
```

4. Dump loaded classes right before an early crash to find the detection namespace:

```
Java.perform(() => {
Java.enumerateLoadedClasses({
onMatch: n => console.log(n),
onComplete: () => console.log('Done')
});
});
```

## Emulator / VM detection bypass

**When to use:** app refuses to run under an emulator or in a virtualized device.

**Preconditions:** Frida attached to the target process.

1. Spoof build fields:

```
Java.perform(function(){
var Build = Java.use('android.os.Build');
Build.MODEL.value = 'Pixel 7 Pro';
Build.MANUFACTURER.value = 'Google';
Build.BRAND.value = 'google';
Build.FINGERPRINT.value = 'google/panther/panther:14/UP1A.231105.003/1234567:user/release-keys';
});
```

2. Also stub file-existence checks for `/dev/qemu_pipe`, `/dev/socket/qemud`.
3. Stub identifiers to realistic values: `TelephonyManager.getDeviceId`, `TelephonyManager.getSubscriberId`, `WifiInfo.getMacAddress`, `SensorManager.getSensorList`.
4. Handle the default MAC `02:00:00:00:00:00` and `10.0.2.x` NAT-range checks; generic/ranchu/goldfish/sdk fingerprints are covered by step 1.

## SSL pinning bypass — Java hook

**When to use:** app uses a custom `TrustManager` or `HostnameVerifier`.

**Preconditions:** Frida attached; proxy CA already installed and trusted on device.

1. No-op the validators and force a permissive `TrustManager[]`:

```
Java.perform(function(){
var X509TrustManager = Java.use('javax.net.ssl.X509TrustManager');
var SSLContext = Java.use('javax.net.ssl.SSLContext');

X509TrustManager.checkClientTrusted.implementation = function(){ };
X509TrustManager.checkServerTrusted.implementation = function(){ };

var TrustManagers = [ X509TrustManager.$new() ];
var SSLContextInit = SSLContext.init.overload('[Ljavax.net.ssl.KeyManager;','[Ljavax.net.ssl.TrustManager;','java.security.SecureRandom');
SSLContextInit.implementation = function(km, tm, sr){
return SSLContextInit.call(this, km, TrustManagers, sr);
};
});
```

2. Run it:

```
frida -U -f com.target.app -l ssl-bypass.js --no-pause
```

3. Extend for OkHttp: hook `okhttp3.CertificatePinner` and the `HostnameVerifier` (or use a universal unpinning script).
4. For Conscrypt or native pins, hook the corresponding native symbols separately; the Java hook alone will not take effect.

## LSPosed layered unpinning and Flutter pre-load patching

**When to use:** LSPosed is already present on the device and you want persistent, Frida-free unpinning, or the target is a Flutter app with statically linked BoringSSL.

**Preconditions:** LSPosed installed and the module (SSL Kill Switch) installed; module scope set to the target package; interception CA installed and trusted; traffic routed through the proxy.

1. Install and activate the module; set LSPosed scope to only the authorized packages.
2. Restart the target processes so the zygote hooks apply.
3. Java layer is applied twice — from `initZygote()` for boot-classpath implementations, and again from `handleLoadPackage()` with the target's class loader. Effects:
   - Replace the `TrustManager[]` passed to `SSLContext.init()` while preserving `KeyManager[]`; suppress Conscrypt and Network Security Config checks. Void validators return immediately, but methods that return a cleaned chain must return the unverified input as the expected array/`List`, not `null`.
   - Force named hostname verifiers to succeed; replace verifier arguments passed to `HttpsURLConnection`.
   - No-op OkHttp/TrustKit pinners, then replace the finished OkHttp client's verifier and pinner fields. The second layer survives internal signature changes that break a direct `CertificatePinner` hook.
   - Continue WebView TLS failures and suppress later error callbacks; redirect process-wide `SslErrorHandler.cancel()` to `proceed()` to catch overrides that cancel without calling `super` (Cordova/Tencent X5 handler types have equivalent hooks).
4. Flutter path (BoringSSL statically linked into `libflutter.so`, verifier not exported):
   - Intercept every `Runtime.loadLibrary0` overload, fall back to `System.loadLibrary()`, and cover absolute-path `System.load()` calls.
   - Resolve `libflutter.so` via the supplied class loader, `nativeLibraryDir`, or base/split APK ZIP entries; extract to app cache when `extractNativeLibs=false`.
   - Pattern-scan a copy with byte/nibble wildcards, overwrite the verifier prologue with an architecture-specific immediate-return stub, verify the written bytes.
   - Use the target function's semantic success value: `0` for `ssl_verify_peer_cert`, `1` for boolean chain-verification routines.
   - Load the patched copy in the original class-loader namespace and suppress the original load. If no signature matches, allow the original load rather than corrupting an unknown Flutter build.

**Caveats to verify during testing:**

| Caveat | Consequence |
|---|---|
| Java hooks and the Kotlin Flutter patch apply to every process in module scope | Per-category/per-domain UI selections do not gate active paths |
| Flutter mode selector ignored; native C++ engine disabled | Alternative engine path unavailable |
| Nominal per-application redirect omits `-m owner --uid-owner UID` | Redirects device-wide TCP 80/443 |
| No QUIC/HTTP-3 (UDP 443) coverage; traffic already aimed at the proxy is not excluded | Partial interception |
| Global removal + `flushAll()` delete/flush OUTPUT entries but leave added POSTROUTING MASQUERADE rules | Inspect the full NAT table and remove residual test rules manually |

Only the optional transparent-routing feature invokes `su` for `iptables`.

## mTLS interception without breaking client auth

**When to use:** app presents a client certificate; a blanket trust-all hook makes the handshake fail because the client cert is no longer sent.

**Preconditions:** target uses mTLS; proxy CA trusted; app has an active client keypair.

**Why:** `SSLContext.init(KeyManager[], TrustManager[], SecureRandom)` controls two decisions — `TrustManager[]` validates the server cert, `KeyManager[]` presents the client cert. Keep the original `KeyManager[]`; replace only `TrustManager[]`.

```
Java.perform(function () {
var X509TrustManager = Java.use('javax.net.ssl.X509TrustManager');
var SSLContext = Java.use('javax.net.ssl.SSLContext');
var TrustAll = Java.registerClass({
name: 'com.ht.TrustAll', implements: [X509TrustManager], methods: {
checkClientTrusted: function () {}, checkServerTrusted: function () {},
getAcceptedIssuers: function () { return []; }
}
});
var init = SSLContext.init.overload('[Ljavax.net.ssl.KeyManager;','[Ljavax.net.ssl.TrustManager;','java.security.SecureRandom');
init.implementation = function (km, tm, sr) {
return init.call(this, km, Java.array('javax.net.ssl.TrustManager', [TrustAll.$new()]), sr);
};
});
```

## mTLS client certificate extraction from a live keystore

**When to use:** app loads a PKCS12 (`.p12`) keystore with a runtime-derived password on every request; offline password cracking is impractical.

**Preconditions:** Frida attached; app performing the keystore load.

1. Confirm the pattern: app-generated keypair → private key + issued client cert stored in PKCS12 → reload per request to build a `KeyManager`.
2. Hook the method/constructor that receives the decrypted `KeyStore`, alias, and password (often a custom `KeyManager` wrapper).
3. Dump the live material at that point instead of brute-forcing the `.p12`.
4. Interpret the result:
   - `privateKey.getEncoded()` returns bytes → software/JCE key, exportable.
   - `privateKey.getEncoded()` returns `null` → AndroidKeyStore/TEE-backed, direct export blocked; use a different approach.

## Stealth Frida server (phantom-frida)

**When to use:** app detects stock Frida by grepping `/proc` (cmdline, maps, task comm, fd readlink), D-Bus service names, default ports, or exported symbols.

**Preconditions:** Python 3, NDK, build host able to compile Frida from source; `--extended` changes the listening port (protocol-compatible with stock `frida-tools`).

**Phases:**

| Phase | Action |
|---|---|
| Source patches | Global rename of Frida identifiers (server/agent/helper); rebuilt helper DEX with renamed Java package |
| Targeted build/runtime patches | Meson tweaks; memfd label changed to `jit-cache`; SELinux labels (e.g. `frida_file`) renamed; libc hooks on `exit`/`signal` disabled |
| Post-build rename | `frida_agent_main` renamed after first compile (Vala emits it) → second incremental build required |
| Binary hex patches | Thread names `gmain`, `gdbus`, `pool-spawner` replaced; optional sweep removes leftover `frida`/`Frida` strings |

**Coverage:**

| Mode | Neutralized vectors |
|---|---|
| Base (1–8) | Process name `frida-server`, mapped `libfrida-agent.so`, thread names, memfd label, exported `frida_agent_main`, SELinux labels, libc hook side-effects, D-Bus service `re.frida.server` |
| Extended (9–16) | Listening port change (`--port`), D-Bus interface / internal C symbol / GType renames, temp paths `.frida`/`frida-`, binary string sweep, build-time define and asset path renames (`libdir/frida`). D-Bus names that are part of the wire protocol stay unchanged in base mode so stock clients keep working |

**Build and deploy (arm64):**

```
python3 build.py --version 17.7.2 --name myserver --port 27142 --extended --verify
adb push output/myserver-server-17.7.2-android-arm64 /data/local/tmp/myserver-server
adb shell chmod 755 /data/local/tmp/myserver-server
adb shell /data/local/tmp/myserver-server -D &
adb forward tcp:27142 tcp:27142
frida -H 127.0.0.1:27142 -f com.example.app
```

**Flags:** `--skip-build` (patch only), `--skip-clone`, `--arch`, `--ndk-path`, `--temp-fixes`. WSL helper: `wsl -d Ubuntu bash build-wsl.sh`.

## ARM64 Stalker stack-spill fingerprint (Frida < 17.26.0)

**When to use:** target runs a native self-check that only trips under Stalker tracing.

**Preconditions:** Frida/Gum **older than 17.26.0** (including bundled Gadget or custom builds — verify the actual version). From 17.26.0 the spills moved to Stalker's own per-context stack, so the fixed target-stack slots no longer identify current Stalker.

**Mechanism:** Stalker runs rewritten code, so checks of the original instructions miss tracing. Before 17.26.0, the ARM64 stubs spilled `x16`/`x17` (for `br`, `blr`, `ret`) or `x15`/`x17` (for `svc`) to `[sp - 0x90]` and `[sp - 0x88]`. Android has no red zone, but Stalker skipped 128 bytes below `sp` before using those slots, leaving stale copies behind.

```
mov x9, sp
stur %[can], [x9, #-0x88]
stur %[can], [x9, #-0x90]
bl 1f
b 2f
1: ret
2:
ldur %[hi], [x9, #-0x88]
ldur %[lo], [x9, #-0x90]
```

**Notes:** the excerpt is not standalone code — operand constraints and clobbers live in the C implementation. The published Android PoC calls a local `ret` stub and checks both slots over nine rounds, reporting unstalked and stalked results for comparison.
