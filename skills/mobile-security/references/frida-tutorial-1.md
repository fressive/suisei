# Frida Field Playbook — Android Application Instrumentation

## Scope & Target

- **Reference app**: `frida-demo` (package `infosecadventures.fridademo`), classes `infosecadventures.fridademo.utils.PinUtil` and `...utils.EncryptionUtil`.
- **Tooling**: Frida CLI (`frida`, `frida-ps`) or Frida Python bindings (`pip install frida frida-tools`).

## Preconditions

| Requirement | Detail |
|---|---|
| Device | USB-debuggable Android device/emulator visible via `adb devices` |
| Root | Needed for `frida-server` on the device (non-root ⇒ use Zygisk gadget or Frida Gadget repackaging) |
| Frida version | `>= 17.1.5` when targeting Android 14/15/16 — `Java.choose` returns nothing on older builds because ART quick-entrypoint offsets were broken; upgrade `frida-server` on device **and** CLI/Python packages together |
| Spawn mode | Apps with early anti-debug checks die before attach; use `-f` (spawn) so hooks load before `onCreate` |
| Package name | Required for `frida.get_usb_device().attach(...)`, `-f`, and Zygisk gadget target list |

Verify device and process list:

```
adb devices
frida-ps -Uai
```

---

## Technique: Script Runner (Python)

**When to use**: you want one reusable driver for every hook script, and the ability to talk to hooks interactively from Python.

1. Write the driver to a file named `hooking.py`:

```
#hooking.py
import frida, sys

with open(sys.argv[1], 'r') as f:
jscode = f.read()
process = frida.get_usb_device().attach('infosecadventures.fridademo')
script = process.create_script(jscode)
print('[ * ] Running Frida Demo application')
script.load()
sys.stdin.read()
```

2. Pass the hook script as `argv[1]` and keep the process alive with `sys.stdin.read()`:

```
python hooking.py hook1.js
```

3. Alternative for quick iterations without Python — attach to a running app and load the script directly:

```
frida -U --no-pause -l hook1.js -f infosecadventures.fridademo
```

---

## Technique: Boolean Bypass

**When to use**: the app gates access behind a boolean check (PIN, license, feature flag) implemented as a Java method; you want the check to always pass.

1. Attach (spawn if the app self-checks on startup).
2. In `Java.perform`, resolve the class with `Java.use`, then replace the method's `implementation`.
3. Return `true` from the replacement and log the hit.

```
//hook1.js
Java.perform(function () {
console.log("[ * ] Starting implementation override...")
var MainActivity = Java.use("infosecadventures.fridademo.utils.PinUtil")
MainActivity.checkPin.implementation = function (pin) {
console.log("[ + ] PIN check successfully bypassed!")
return true
}
})
```

4. Execute:

```
python hooking.py hook1.js
```

> Overload note: `checkPin` takes a single `String` argument, so no `.overload(...)` selector is required. Select an overload only when the target has several same-named methods (see "Overload Selection" below).

---

## Technique: Function Brute-Force (Non-Static)

**When to use**: the target method is an instance method and no live reference is available; you must obtain one before calling the method.

1. Enumerate live instances of the class with `Java.choose`.
2. For each instance, drive the method over a candidate range.
3. Stop when the method returns a success value.

```
Java.perform(function () {
console.log("[ * ] Starting PIN Brute-force, please wait...")
Java.choose("infosecadventures.fridademo.utils.PinUtil", {
onMatch: function (instance) {
console.log("[ * ] Instance found in memory: " + instance)
for (var i = 1000; i < 100000; i++) {
if (instance.checkPin("" + i) === true) {
console.log("[ + ] PIN found: " + i)
}
}
},
onComplete: function () {
console.log("[ * ] Search complete")
}
})
})
```

> If `Java.choose` yields nothing, the class has no live instance in the target process — either the method is static (next technique) or you are attached too late; spawn instead of attach.

---

## Technique: Function Brute-Force (Static)

**When to use**: the target method is `static`, so no instance is required and `Java.choose` will not help.

1. Resolve the class with `Java.use`.
2. Call the static method directly in a loop over the candidate range.
3. Report the candidate that returns success.

```
//hook2.js
Java.perform(function () {
console.log("[ * ] Starting PIN Brute-force, please wait...")
var PinUtil = Java.use("infosecadventures.fridademo.utils.PinUtil")

for (var i = 1000; i < 100000; i++) {
if (PinUtil.checkPin("" + i) === true) {
console.log("[ + ] PIN found: " + i)
}
}
})
```

---

## Technique: Argument & Return-Value Interception

**When to use**: you need to observe secrets passed into or produced by a method (keys, tokens, plaintext) without changing behaviour.

1. Hook the method and log each argument.
2. Call the original through `this.<method>(...)` inside the replacement, capture the result, log it, and return it unchanged.

```
//hook3.js
Java.perform(function () {
console.log("[ * ] Starting implementation override...")

var EncryptionUtil = Java.use(
"infosecadventures.fridademo.utils.EncryptionUtil"
)
EncryptionUtil.encrypt.implementation = function (key, value) {
console.log("Key: " + key)
console.log("Value: " + value)
var encrypted_ret = this.encrypt(key, value) //Call the original function
console.log("Encrypted value: " + encrypted_ret)
return encrypted_ret
}
})
```

2. Execute:

```
python hooking.py hook3.js
```

---

## Technique: Overload Selection

**When to use**: the target class exposes multiple methods with the same name; assigning to `Cls.method.implementation` throws or hits the wrong method.

1. Enumerate the overloads to confirm the signature:

```
console.log(JSON.stringify(Cls.doThing.overloads))
```

2. Select the overload explicitly by argument types and hook only that one:

```
var Cls = Java.use("com.example.Class")
Cls.doThing.overload('java.lang.String', 'int').implementation = function(s, i) {
return this.doThing(s, i)
}
```

3. For a static overload, call the original as `Cls.doThing.overload('...')` rather than `this.doThing(...)`.

---

## Technique: Spawn vs Attach (Anti-Debug Evasion)

**When to use**: the app runs anti-debug/anti-instrumentation checks in `onCreate` or a native constructor and terminates before you can attach.

1. Confirm plain attach fails — the process dies or `frida-ps` never lists it.
2. Switch to spawn mode so the script is loaded before application code executes:

```
frida -U -f infosecadventures.fridademo -l hook1.js --no-pause
```

3. If the app still dies, move to the Zygisk gadget technique below (no ptrace at all).

---

## Technique: Stealth Injection via Zygisk Gadget

**When to use**: the app detects `ptrace` or scans for `frida-server` strings; loading the gadget inside Zygote avoids ptracing the app process and leaves APK integrity checks untouched.

1. Install a Zygisk module that loads `frida-gadget` (e.g. `zygisk-gadget`) with Magisk/Zygisk enabled, then reboot the device.
2. Configure the target package and an optional startup delay (ms) in the module's target list so the gadget loads after the app's early startup checks:

```
adb shell "su -c 'echo infosecadventures.fridademo,5000 > /data/local/tmp/re.zyg.fri/target_packages'"
```

3. Launch the app normally from the launcher.
4. Attach to the injected gadget process name:

```
frida -U -n Gadget -l hook3.js
```

5. Confirm the gadget is visible:

```
frida-ps -U
```

---

## Technique: Quick Reference

| Goal | API |
|---|---|
| Load a class | `Java.use("pkg.Class")` |
| Replace behaviour | `Cls.method.implementation = function (...) { ... }` |
| Call original | `this.method(args)` |
| Select overload | `Cls.method.overload('int','java.lang.String')` |
| Find live instances | `Java.choose("pkg.Class", {onMatch, onComplete})` |
| Call static method | `Cls.staticMethod(args)` |
| Attach to device process | `frida.get_usb_device().attach('pkg')` |
| Spawn app | `frida -U -f pkg -l script.js --no-pause` |

## Common Failure Modes

| Symptom | Cause | Action |
|---|---|---|
| `Java.choose` returns nothing on Android 14+ | Frida < 17.1.5 quick-entrypoint offset issue | Upgrade `frida-server` and CLI/Python to `>= 17.1.5` |
| App dies before attach | Early anti-debug check | Use `-f` spawn mode, or Zygisk gadget |
| `implementation` assignment fails on multi-signature method | Ambiguous method | Use `.overload(...)` |
| Script loads but no output | Script not run in app process (attached to wrong PID) | Confirm package/PID with `frida-ps -Uai`, attach by name `-n` |
| Gadget attach fails | Target list not written or app not restarted after write | Rewrite target list, force-stop and relaunch the app |
