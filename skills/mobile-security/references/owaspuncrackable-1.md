# Field Playbook — Android Pentest with Frida: OWASP UnCrackable Level 1

## Target & Preconditions

| Item | Requirement |
|---|---|
| Package (installed) | `owasp.mstg.uncrackable1` |
| Java namespace (in code) | `sg.vantagepoint.uncrackable1` — **not** the package name; do not confuse them |
| APK | `UnCrackable-Level1.apk` (OWASP MASTG crackme, Level_01) |
| Device | Rooted Android device/emulator with matching `frida-server` binary; Magisk + Zygisk recommended |
| Host tools | `frida` / `frida-ps` / `frida-trace` client and `frida-server` **version-compatible** with each other |
| Server arch | Must match `ro.product.cpu.abi` of the device (arm64 vs arm32 mismatch = spawn/attach failure) |
| Frida ≥ 17 | Java bridge removed from bare GumJS agents; official REPL and `frida-trace` still carry it (bundled by frida-tools). Custom `frida-compile` agents must `import` `frida-java-bridge` explicitly |
| Objection | Current release; `start` is the command — `explore` is a deprecated alias only |
| Authorization | Written scope covering this device/app before patching checks |

## Execution Path (know before hooking)

- `MainActivity.onCreate()` → three static root checks in `sg.vantagepoint.a.c` → debuggable check in `sg.vantagepoint.a.b`.
- A failed check raises a dialog whose button calls `System.exit(0)`.
- Pressing **Verify** → `sg.vantagepoint.a.a.a(byte[], byte[])` → AES decrypt of the embedded value → compare plaintext against your input.
- Only the decrypt method yields the flag; the boolean checks merely gate the UI.

## Prepare the Target

**When to use:** always, before any hook script — confirm device, ABI, Frida version, and that the package is visible.

```bash
adb install -r UnCrackable-Level1.apk
adb shell getprop ro.product.cpu.abi
frida --version
frida-ps -Uai | grep -i uncrackable
```

## Solution 1 — Hook `System.exit()` + decrypt routine

**When to use:** fastest path to the flag. Neutralizes the exit-on-detect dialog and dumps the decrypted secret as hex when you press Verify.

1. Save the script as `solution1.js`.
2. Spawn the app so the exit hook is installed **before** `onCreate()` runs its checks.
3. Press **Verify** in the app; read the flag from the Frida console.

```javascript
Java.perform(function () {
  send("Starting hooks OWASP uncrackable1...")

  function getString(data) {
    var ret = ""
    for (var i = 0; i < data.length; i++) {
      ret += ("0" + data[i].toString(16)).slice(-2)
    }
    return ret
  }

  // keep the app alive when a check fails
  var system = Java.use("java.lang.System")
  system.exit.overload("int").implementation = function (status) {
    send("System.exit(" + status + ") blocked")
  }

  // dump the decrypted secret
  var targetClass = Java.use("sg.vantagepoint.a.a")
  targetClass.a.overload("[B", "[B").implementation = function (data, key) {
    var res = this.a(data, key)
    send("FLAG: " + getString(res))
    return res
  }
})
```

```bash
frida -U -f owasp.mstg.uncrackable1 -l solution1.js
```

## Solution 2 — Hook root/debug checks + decrypt routine

**When to use:** when you want the app to behave as if the device is clean (no exit dialog at all) while still dumping the flag.

1. Force `sg.vantagepoint.a.c` methods `a`, `b`, `c` to return `false` (root checks).
2. Force `sg.vantagepoint.a.b` method `a` to return `false` (debuggable check).
3. Hook `sg.vantagepoint.a.a.a` to print the plaintext and forward the original result.
4. Spawn with `-f` so the hooks are in place before `onCreate()`.

```javascript
Java.perform(function () {
  send("Starting hooks OWASP uncrackable1...")

  function getString(data) {
    var ret = ""
    for (var i = 0; i < data.length; i++) {
      ret += ("0" + data[i].toString(16)).slice(-2)
    }
    return ret
  }

  var rootClass = Java.use("sg.vantagepoint.a.c")
  rootClass.a.implementation = function () { return false }
  rootClass.b.implementation = function () { return false }
  rootClass.c.implementation = function () { return false }

  var debugClass = Java.use("sg.vantagepoint.a.b")
  debugClass.a.implementation = function () { return false }

  var targetClass = Java.use("sg.vantagepoint.a.a")
  targetClass.a.overload("[B", "[B").implementation = function (data, key) {
    var res = this.a(data, key)
    send("FLAG: " + getString(res))
    return res
  }
})
```

```bash
frida -U -f owasp.mstg.uncrackable1 -l solution2.js
```

> If the overload selector throws, the method signature differs in your build — enumerate overloads (`Java.use("sg.vantagepoint.a.a").a.overloads`) and pick the two-array one.

## Solution 3 — Discover Calls with `frida-trace`

**When to use:** you don't yet know which obfuscated class holds the decrypt routine, or you want to confirm the checks that actually execute before writing a focused hook.

1. Create a clean working directory — generated handlers land in `__handlers__` under the **current directory**.
2. Spawn with `-f` and filter by `class!method` patterns: `sg.vantagepoint.a.a!a` for the decrypt method, `sg.vantagepoint.a.c!*` for all root checks.
3. Read the printed path of each generated handler; edit the decrypt handler's `onLeave()` to format the returned Java byte array (reuse the `getString` conversion from Solution 1/2).
4. Edits to handlers are reloaded while the tracer keeps running.
5. If spawn reports zero matched methods: start the app, grab its PID, and re-run with `-p <PID>`.

```bash
rm -rf uncrackable-trace && mkdir uncrackable-trace
cd uncrackable-trace
frida-trace -U -f owasp.mstg.uncrackable1 \
-j 'sg.vantagepoint.a.a!a' \
-j 'sg.vantagepoint.a.c!*'
```

> `-o / --output` writes trace messages to a file. It does **not** choose the handler directory.

## Solution 4 — Objection

**When to use:** you want a one-line workflow without hand-writing JS, or you prefer a persistent interactive prompt for iterative exploration.

1. Use `-n <package>` for the target and `-s` to spawn it.
2. Register all startup commands so hooks exist before `onCreate()`; keep the process **paused** until they are registered.
3. At the Objection prompt, enter `resume`.
4. Enter any value in the app and press **Verify**.
5. The lazy `--watch` hook prints args and return value of the decrypt routine once its class is loaded; the other commands force the checks to `false`.

```bash
objection -n owasp.mstg.uncrackable1 -s start \
--startup-command 'android hooking notify sg.vantagepoint.a.a!a --watch --dump-args --dump-return' \
--startup-command 'android hooking set return_value sg.vantagepoint.a.c.a false' \
--startup-command 'android hooking set return_value sg.vantagepoint.a.c.b false' \
--startup-command 'android hooking set return_value sg.vantagepoint.a.c.c false' \
--startup-command 'android hooking set return_value sg.vantagepoint.a.b.a "android.content.Context" false'
```

> Attach to an already-running process failing is not an Android-version limit — retry in spawn mode and review device, application, and Frida logs.

## Modern Android Notes

| Situation | Behavior | Action |
|---|---|---|
| Magisk Zygisk / DenyList | Hides some root indicators, but Level 1's Java checks still spot visible paths such as `/system/bin/su` | Identify the exact check first; on an authorized target, hook `java.io.File.exists()` to test its effect |
| Frida spawn/attach fails on recent Android | Version skew, wrong arch, permissions, SELinux, device logs | Match host tools to server version, verify `ro.product.cpu.abi` vs server binary, check SELinux/permissions and `logcat` **before** touching the hook script |
| Frida ≥ 17, custom agent | Java bridge gone from bare GumJS agents | Official REPL and `frida-trace` still have it (frida-tools bundles it); custom `frida-compile` agents must add/import `frida-java-bridge` explicitly |
| Modern apps use Play Integrity instead of SafetyNet | Real flow: app obtains a token via `IntegrityManager`, sends it to the app backend, which validates the decoded verdict server-side | Test both the app request path **and** backend enforcement; hooking `SafetyNetClient` does not forge a Play Integrity verdict — use the dedicated Play Integrity attestation bypass workflow |
| Broad anti-instrumentation / Frida detection | Out of scope here | Use the separate Android anti-instrumentation procedure rather than adding global bypasses to this L1 flow |

## Verification & Exit Criteria

| Check | Evidence |
|---|---|
| Flag obtained | Frida console / Objection output shows the decrypted secret (hex string) |
| Checks neutralized | No exit dialog on launch; app reaches Verify normally |
| Scope respected | Only `sg.vantagepoint.*` methods touched; no modifications shipped to the device |

## Troubleshooting Matrix

| Symptom | Likely cause | Fix |
|---|---|---|
| `frida-ps -Uai` shows no package | Wrong device / server not running | Start `frida-server` as root, verify `adb devices` |
| Spawn error, ABI mismatch | Server built for wrong architecture | Fetch the binary matching `ro.product.cpu.abi` |
| `Java.perform` never fires / `Java is not defined` | Frida ≥ 17 bare GumJS agent | Run through official REPL/`frida-trace`, or import `frida-java-bridge` in a custom agent |
| Overload mismatch error | Method signature differs | Enumerate `.a.overloads` and select the `[B, [B` variant |
| `frida-trace` matched 0 methods | App not running under the tracer | Start app, get PID with `frida-ps -U`, re-run with `-p <PID>` |
| App exits immediately | Exit hook not installed in time | Use spawn mode (`-f` / `-s`) so hooks precede `onCreate()` |
| Objection prompt hangs on start | Process paused awaiting hooks | Enter `resume` after startup commands register |
