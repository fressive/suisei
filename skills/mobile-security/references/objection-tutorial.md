# Objection Field Playbook: Runtime Exploration of Android Apps

## Scope and Constraints

Objection is a command-line front end over Frida. It exposes common mobile-testing actions without a rooted device, but it does **not** bypass the sandbox: root checks, SELinux policy, and app-level integrity checks still apply. Every technique below assumes a working ADB connection and a target that stays alive long enough to instrument.

### Preconditions matrix

| Technique | Requires | Notes |
|---|---|---|
| Frida Server connection | Rooted device/emulator, `frida-server` running, USB debug | `objection -n <pkg> start` |
| Gadget connection | Repackaged APK with Frida Gadget embedded, reinstalled | `objection -n Gadget start` |
| `--startup-command` / `--startup-script` | Objection ≥ 1.x CLI syntax | Runs hook before env collection |
| `android deoptimize` | ART runtime (Android 5.0+) | Forces interpreter path |
| `android heap *` | Java/ART process with a live VM | Needs an existing instance handle |
| `sqlite connect --sync` | App UID or root | `--sync` writes back to app path |

---

## 1. Install the Toolkit

**When to use:** Preparing the operator workstation before any device work.

1. Install Objection (pulls Frida client as a dependency):

```bash
pip3 install objection
```

2. Verify the client and confirm version alignment with the on-device `frida-server` (mismatched major versions fail to connect):

```bash
objection version
frida --version
```

3. Confirm the target APK is available locally (decoded repackaged APKs are also acceptable inputs).

---

## 2. Connect via Frida Server (Rooted Device)

**When to use:** Device is rooted and `frida-server` is running as root; preferred path because the original APK is untouched.

1. Start `frida-server` on the device (via ADB, root required) and confirm the daemon is up.

2. Enumerate installed apps with their identifiers:

```bash
frida-ps -Uai
```

3. Start the objection REPL against the target package. `start` is the modern syntax; older writeups show `explore` or `--gadget`:

```bash
objection -n asvid.github.io.fridaapp start
```

4. If the app dies immediately on attach, do not continue with runtime actions — resolve the anti-instrumentation/attach-detection condition first (see §5), otherwise every later step yields empty output.

---

## 3. Connect via Frida Gadget (Non-Rooted Device)

**When to use:** Device is not rooted. The APK is repackaged to embed Frida Gadget, then reinstalled over the original.

1. Patch the APK with Gadget, enabling the network security config override and debug:

```bash
objection patchapk -s app-release.apk --network-security-config --enable-debug --use-aapt2
```

2. Install the patched artifact:

```bash
adb install -r app-release.objection.apk
```

3. Start the REPL against the Gadget package name (not the original):

```bash
objection -n Gadget start
```

4. Optional variants for constrained workflows:

| Flag | Effect |
|---|---|
| `--gadget-config <file>` | Supply a Gadget YAML config (ports, hooks, script mode) |
| `-l` / script mode patching | Embed a Frida script that auto-runs on load |

5. Caveat: repackaging invalidates the original signing certificate. Signature-bound features (Play Integrity, payment SDKs, package-manager trust checks) will fail, and the app must be uninstalled to restore the stock build.

---

## 4. Early Instrumentation

**When to use:** The target performs root detection, SSL pinning, or anti-tampering inside `Application.onCreate()` or the first launched Activity — the app crashes before the REPL finishes gathering environment data.

1. Pass a single startup command so the hook is installed before the app's own init runs:

```bash
objection -n asvid.github.io.fridaapp start --startup-command "android sslpinning disable"
```

2. Pass a startup script for a custom Frida helper:

```bash
objection -n asvid.github.io.fridaapp start --startup-script ssl-bypass.js
```

3. Rule of thumb: any check that fires during startup must be neutralized via `--startup-command` / `--startup-script`, not typed later into the REPL.

---

## 5. Environment and Frida Introspection

**When to use:** First pass on an unknown target — reveals filesystem paths, embedded credentials, and instrumentation state.

1. Dump the process environment:

```
env
```

2. Confirm Frida is attached and inspect its version/module list:

```
frida
```

3. Trigger a screenshot capture for later comparison or for UI state review:

```
android ui screenshot /tmp/screenshot
```

4. Clear `FLAG_SECURE` if the app blocks screenshots or screen recording (this may re-enable hardware-key capture):

```
android ui FLAG_SECURE false
```

---

## 6. Background Jobs

**When to use:** Imported scripts and long-running hooks must survive while the operator keeps working in the REPL.

1. Import a Frida script and give it a job name:

```
import ssl-bypass.js "ssl-bypass"
```

2. List running jobs:

```
jobs list
```

3. Kill a job:

```
jobs kill
```

4. Apply after `android hooking watch ...` or any imported helper that must stay resident.

---

## 7. Bypass SSL Pinning

**When to use:** HTTPS traffic fails with certificate errors despite a trusted device CA; the app pins its own certificate or the trust anchor.

1. Disable pinning at runtime:

```
android sslpinning disable
```

2. If the app pins during startup, re-run with the startup flag (§4):

```bash
objection -n asvid.github.io.fridaapp start --startup-command "android sslpinning disable"
```

3. Pair with a proxy so traffic is visible:

```
android proxy set 192.168.1.10 8080
```

4. The proxy applies **only to the hooked app**, leaving device-wide networking untouched.

5. Note: there is no built-in equivalent that hooks every common crypto API and prints ciphertext, plaintext, keys, IVs, and algorithm names. For that coverage, write a custom Frida script against the app's own crypto classes and import it as a job (§6).

---

## 8. Neutralize Root Detection

**When to use:** The app exits or shows a tamper screen when it detects a rooted environment.

1. Disable root detection checks:

```
android root disable
```

2. Alternatively, fake a rooted environment (useful when the app *requires* root indicators to run a privileged code path):

```
android root simulate
```

3. Verify by exercising the guarded screen/flow after the hook is installed.

---

## 9. Execute Shell Commands In-Process

**When to use:** You need the app's own identity, UID, or sandbox context rather than the ADB shell's.

1. Run a command as the application process:

```
android shell_exec whoami
```

2. Compare against an ADB-side run to confirm the sandbox identity and any `no_new_privs`/SELinux differences.

---

## 10. Android Runtime Helpers

**When to use:** Hooks appear installed but never fire, or you need to steer the app's traffic/intents.

1. Force ART to the interpreter so hooks are actually reached (use when optimized code paths bypass your hook):

```
android deoptimize
```

2. Point only this app at a proxy:

```
android proxy set 192.168.1.10 8080
```

3. Enumerate implicit intents with backtraces:

```
android intent implicit_intents --dump-backtrace
```

4. Ordering rule: if a watch hook shows no output, run `android deoptimize` and re-trigger the code path before concluding the hook is wrong.

---

## 11. Enumerate Application Components

**When to use:** Building the attack surface map before writing any hook.

1. List activities:

```
android hooking list activities
```

2. List services and receivers:

```
android hooking list services
android hooking list receivers
```

3. Read the current foreground activity (confirm which component you are actually driving):

```
android hooking get current_activity
```

4. Frida reports an error when a component type is empty — treat that as "none declared" rather than a tooling failure.

---

## 12. Locate Classes and Methods

**When to use:** You know the app name but not the owning module, class, or method signature.

1. Search the app's own classes:

```
android hooking search classes asvid.github.io.fridaapp
```

2. List a class's methods:

```
android hooking search methods asvid.github.io.fridaapp MainActivity
```

3. List declared methods with parameter types:

```
android hooking list class_methods asvid.github.io.fridaapp.MainActivity
```

4. List every loaded class (the list grows as the app loads more code):

```
android hooking list classes
```

5. List class loaders:

```
android hooking list class_loaders
```

6. Decision table:

| Situation | Action |
|---|---|
| Class name known, module unknown | `android hooking search classes <pkg>` |
| Class known, method unknown | `android hooking search methods <pkg> <Class>` |
| Need exact signatures | `android hooking list class_methods <pkg>.<Class>` |
| Packed app / runtime DEX loading / plugins | `android hooking list class_loaders`, then re-list classes after the loader activates |

---

## 13. Watch a Method (Arguments, Return, Backtrace)

**When to use:** You need to observe a method's inputs, outputs, and call site — e.g. a function that runs on a timer.

1. Install the watch with dumps enabled:

```
android hooking watch class_method asvid.github.io.fridaapp.MainActivity.sum --dump-args --dump-backtrace --dump-return
```

2. Trigger the code path in the app while the hook is loaded.

3. If nothing appears, run `android deoptimize` (§10) and retrigger.

---

## 14. Watch an Entire Class

**When to use:** You do not yet know which method carries the logic and want a full call trace of the class.

1. Hook every method in the class:

```
android hooking watch class asvid.github.io.fridaapp.MainActivity --dump-args --dump-return
```

2. Exercise the app and read the per-method calls.

3. Accept the crash risk: class-wide hooks on large or optimized classes frequently terminate the app. Fall back to `class_method` watches on the specific method once identified.

---

## 15. Force a Return Value

**When to use:** A local validation gate blocks progress — e.g. a PIN-check method that accepts a `String` and returns `Boolean`.

1. Determine the fully qualified class, method, and expected return type (use `android hooking list class_methods`, §12).

2. Override the return value:

```
android hooking set return_value asvid.github.io.fridaapp.MainActivity checkPin true
```

3. Trigger the guarded path; the override applies to every subsequent call of that method.

4. Precondition: the method must return a primitive or `String` compatible with the supplied value. Object-returning methods need a custom Frida script.

---

## 16. Inspect Heap Instances

**When to use:** Static analysis already revealed a singleton, manager, or token holder that is live in memory; you want its fields, methods, or a method call without writing a script.

1. Search for live instances (the returned handle/hashcode is the handle for all later commands):

```
android heap search instances
```

2. Print the instance's fields:

```
android heap print fields
```

3. List its methods without arguments:

```
android heap print methods --without-arguments
```

4. Execute a method on the handle:

```
android heap execute --return-string
```

5. Evaluate arbitrary expressions against the handle:

```
android heap evaluate
```

6. Limit: creating fresh Java objects or orchestrating overloaded method calls is still easier in a custom Frida script. `android heap` operates on **existing** instances only.

---

## 17. Keystore and Intent Handling

**When to use:** Reviewing key material references and driving components directly.

1. Enumerate keystore entries:

```
android keystore list
```

2. Launch a component explicitly:

```
android intent launch_activity
android intent launch_service
```

3. Use `android intent implicit_intents --dump-backtrace` (§10) to see how implicit intents resolve and what receives them.

---

## 18. Memory Inspection and Modification

**When to use:** You need raw process memory — searching for a secret, dumping a module, or patching a value.

1. Dump the whole process or a single region:

```
memory dump all
memory dump from_base
```

2. List loaded modules:

```
memory list modules
```

3. List a module's exports (JSON output for offline diffing):

```
memory list exports libfoo.so
memory list exports libfoo.so --json exports.json
```

4. Search memory for a string or byte pattern:

```
memory search " " (--string) (--offsets-only)
```

5. Write a value into memory:

```
memory write " " " " (--string)
```

6. Read the export table of Frida's own module at the bottom of the module list to identify Frida's memory footprint when the app scans for instrumentation.

---

## 19. Interact With SQLite Databases

**When to use:** Inspecting or modifying on-device databases (auth tokens, cached credentials, session state).

1. Connect to a database:

```
sqlite connect /data/data/ /databases/app.db
```

2. Connect with write-back on exit:

```
sqlite connect /data/data/ /databases/app.db --sync
```

3. `--sync` uploads the modified temporary copy back to the application's path when the SQLite prompt exits.

4. Access requirement: the app's own UID or root. On a non-rooted device, extract the APK and pull the database via `adb` instead.

---

## 20. Exit and Cleanup

**When to use:** Finishing a session.

1. Leave the REPL:

```
exit
```

2. If you patched the APK with Gadget, uninstall the patched build before installing the legitimate app again.

---

## 21. Known Limits — Plan a Fallback

| Symptom | Cause | Fallback |
|---|---|---|
| Class-wide watch crashes the app | Over-broad hook + ART optimization | Narrow to `class_method`; add `android deoptimize` |
| No hook output at all | Optimized code path never reaches the hooked body | `android deoptimize`, retrigger |
| App exits on attach | Anti-instrumentation / integrity check | Fix attach detection before any further step |
| App exits during startup | Startup-time root/pinning/tamper check | Use `--startup-command` / `--startup-script` |
| No crypto visibility | No built-in crypto-hook equivalent | Custom Frida script imported as a job |
| Heap execute fails | Object creation / overload ambiguity | Custom Frida script |

---

## 22. Quick Command Index

| Purpose | Command |
|---|---|
| Env dump | `env` |
| Frida status | `frida` |
| Import script | `import ssl-bypass.js "ssl-bypass"` |
| Job control | `jobs list` / `jobs kill` |
| SSL pinning | `android sslpinning disable` |
| Root check | `android root disable` / `android root simulate` |
| In-process shell | `android shell_exec whoami` |
| Screenshot | `android ui screenshot /tmp/screenshot` |
| Secure flag | `android ui FLAG_SECURE false` |
| Interpreter mode | `android deoptimize` |
| Per-app proxy | `android proxy set 192.168.1.10 8080` |
| Implicit intents | `android intent implicit_intents --dump-backtrace` |
| Components | `android hooking list activities` / `services` / `receivers` |
| Foreground activity | `android hooking get current_activity` |
| Class search | `android hooking search classes <pkg>` |
| Method search | `android hooking search methods <pkg> <Class>` |
| Signatures | `android hooking list class_methods <pkg>.<Class>` |
| Loaded classes | `android hooking list classes` |
| Class loaders | `android hooking list class_loaders` |
| Method watch | `android hooking watch class_method <pkg>.<Class>.<m> --dump-args --dump-backtrace --dump-return` |
| Class watch | `android hooking watch class <pkg>.<Class> --dump-args --dump-return` |
| Return override | `android hooking set return_value <pkg>.<Class> <m> true` |
| Heap | `android heap search instances` / `print fields` / `print methods --without-arguments` / `execute --return-string` / `evaluate` |
| Keystore | `android keystore list` |
| Intent launch | `android intent launch_activity` / `launch_service` |
| Memory | `memory dump all` / `dump from_base` / `list modules` / `list exports <lib>` |
| Memory search/write | `memory search " " (--string) (--offsets-only)` / `memory write " " " " (--string)` |
| SQLite | `sqlite connect /data/data/ /databases/app.db [--sync]` |
| Quit | `exit` |
