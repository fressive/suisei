# Frida Android Instrumentation Field Playbook

## Preconditions & Environment

| Item | Requirement |
|---|---|
| Host tooling | `frida-tools`, `frida-python` installed; `python3 -c "import frida; print(frida.__version__)"` must succeed |
| Device bridge | USB debugging enabled; `frida-ps -U` lists the target package |
| Server | `frida-server` running as root on the device (or Frida Gadget embedded), version matching host client within one minor |
| Target | Debuggable app OR repackaged APK with Frida Gadget (allowlist must include the target process) |
| Fresh Android (16) / Frida 17.x | Use `frida-tools`/`frida-python`/`frida-server` all on 17.1.4+ — mismatched versions cause silent heap-scan/hook failures |
| Frida 17+ agent project | `import Java from "frida-java-bridge"` required when using `frida-create`/`frida-compile` |

Spawn/attach baseline used by every script below:

```bash
frida-ps -Uai | grep <package>
python3 loader.py
```

---

## Hook Overloaded Methods

**When to use:** A Java method has several overloads; you must intercept one signature and leave the others intact.

1. Resolve the class inside `Java.perform` (ART must be initialized — see Spawn-Attach Timing).
2. Select the overload by exact argument type string.
3. Assign `.implementation`; inside it, log, mutate arguments, and delegate to the original via `fun.call(this, ...)`.
4. Return the value produced by `.call` to preserve the method's real behavior.

```javascript
// s2.js
console.log("Script loaded successfully");

Java.perform(function () {
  var MyActivity = Java.use("com.example.a11x256.frida_test.my_activity");
  var JString = Java.use("java.lang.String");

  var funInt = MyActivity.fun.overload("int", "int");
  funInt.implementation = function (x, y) {
    console.log("original call: fun(" + x + ", " + y + ")");
    return funInt.call(this, 2, 5);
  };

  var funString = MyActivity.fun.overload("java.lang.String");
  funString.implementation = function (x) {
    var myString = JString.$new("My TeSt String#####");
    console.log("Original arg: " + x);
    var ret = funString.call(this, myString);
    console.log("Return value: " + ret);
    return ret;
  };
});
```

| Overload selector | Notes |
|---|---|
| `.overload("int", "int")` | Primitive types unboxed names |
| `.overload("java.lang.String")` | Fully-qualified class names, not simple names |
| `.overload()` | No-arg method |

---

## Call a Method With Your Own Arguments

**When to use:** You want to force a method to execute with attacker-chosen parameters while it is already hooked.

1. Get the `java.lang.String` wrapper: `Java.use("java.lang.String")`.
2. Build the argument with `JString.$new("...")` — the canonical way to instantiate Java objects in Frida.
3. Pass it to the overload's `.call(this, arg)`.
4. Plain JS strings work as an implicit coercion to `java.lang.String`, but use `$new()` when you need a true Java object or a subclass-safe reference.

```javascript
var myString = JString.$new("My TeSt String#####");
var ret = funString.call(this, myString);
```

---

## Find a Live Instance on the Heap

**When to use:** A method lives on an instance you don't own (Activity, Fragment, controller); you need the object to reach private members.

1. Call `Java.choose("<fqcn>", {onMatch, onComplete})` inside `Java.perform`.
2. In `onMatch`, use the `instance` wrapper immediately — log it, call methods on it.
3. Return `"stop"` from `onMatch` to halt the scan after the first hit.
4. `onComplete` fires when the scan finishes.

```javascript
Java.choose("com.example.a11x256.frida_test.my_activity", {
  onMatch: function (instance) {
    console.log("Found instance: " + instance);
    console.log("Result of secret func: " + instance.secret());
    return "stop";
  },
  onComplete: function () {},
});
```

---

## Retain an Instance Beyond the Callback

**When to use:** You must reuse the same object later — from `rpc.exports`, a timer, or another hook — without rescanning the heap each time.

**Precondition:** The wrapper from `Java.choose` is only valid during the callback. Retain it explicitly.

1. Declare a module-scope variable: `var cached = null;`
2. Store `Java.retain(instance)` in it.
3. Reuse `cached` later; release with `Java.release(cached)` when done.

```javascript
var cached = null;

Java.perform(function () {
  Java.choose("com.example.a11x256.frida_test.my_activity", {
    onMatch: function (instance) {
      cached = Java.retain(instance);
      console.log("Retained instance: " + cached);
      return "stop";
    },
    onComplete: function () {},
  });
});
```

---

## Hook Classes Loaded by a Custom ClassLoader

**When to use:** `Java.use()` throws `ClassNotFoundException` although the class exists — typical for dynamic feature modules, plugin frameworks, or packed/encrypted code loaded by a non-default loader.

1. Enumerate loaders with `Java.enumerateClassLoaders`.
2. For each loader, probe with `loader.findClass("<fqcn>")` inside a `try/catch`; keep the one that resolves.
3. Build a dedicated factory: `Java.ClassFactory.get(targetLoader)`.
4. Use `factory.use("<fqcn>")` to hook and `factory.choose("<fqcn>")` to scan the heap with that loader's class.
5. Prefer this over a retry loop of `Java.use()` when the sensitive code loads late.

```javascript
Java.perform(function () {
  var targetLoader = null;

  Java.enumerateClassLoaders({
    onMatch: function (loader) {
      try {
        if (loader.findClass("com.example.a11x256.frida_test.my_activity")) {
          targetLoader = loader;
          console.log("Found loader: " + loader);
        }
      } catch (e) {}
    },
    onComplete: function () {},
  });

  if (targetLoader !== null) {
    var factory = Java.ClassFactory.get(targetLoader);
    var MyActivity = factory.use("com.example.a11x256.frida_test.my_activity");

    factory.choose("com.example.a11x256.frida_test.my_activity", {
      onMatch: function (instance) {
        console.log("Instance from alternate loader: " + instance);
      },
      onComplete: function () {},
    });
  }
});
```

---

## Spawn, Attach, Load a Script from Python

**When to use:** Baseline controller pattern; also the entry point for RPC and send/recv interactions.

**Precondition:** `frida` Python module, USB device connected, package name known.

1. Read the JS file into a string.
2. Get the USB device: `frida.get_usb_device(timeout=5)`.
3. `device.spawn([pkg])` → `device.resume(pid)`.
4. **Sleep ~1s before attaching** — without it `Java.perform` may run before ART is ready.
5. `device.attach(pid)`, `session.create_script(jscode)`, `script.load()`.
6. Block with `input()` so the process stays alive.

```python
# loader.py
import frida
import time

with open("s2.js", "r", encoding="utf-8") as f:
    jscode = f.read()

device = frida.get_usb_device(timeout=5)
pid = device.spawn(["com.example.a11x256.frida_test"])
device.resume(pid)
time.sleep(1)  # Without it Java.perform may run before ART is ready
session = device.attach(pid)
script = session.create_script(jscode)
script.load()
input()
```

```bash
python3 loader.py
```

---

## Drive the Hooked App with Python RPC

**When to use:** You need an interactive console: trigger a lookup on demand, install a hook on demand, then re-query to compare pre- and post-hook output.

1. In JS, define plain functions and expose them via `rpc.exports = { ... }`.
2. In Python, `script.on("message", on_message)` for log output, then grab `api = script.exports_sync`.
3. Call exported functions as `api.<name>()`; names with underscores map directly (`enumerateModules` → `exports_sync.enumerate_modules()`).
4. Order matters: call the lookup before installing the hook to see the real value, then again after to see the substituted one.

```javascript
// s3.js
console.log("Script loaded successfully");
var instancesArray = [];

function callSecretFun() {
  Java.perform(function () {
    if (instancesArray.length === 0) {
      Java.choose("com.example.a11x256.frida_test.my_activity", {
        onMatch: function (instance) {
          instancesArray.push(Java.retain(instance));
          console.log("Found instance: " + instance);
          console.log("Result of secret func: " + instance.secret());
          return "stop";
        },
        onComplete: function () {},
      });
    } else {
      console.log("Result of secret func: " + instancesArray[0].secret());
    }
  });
}

function hookSecret() {
  Java.perform(function () {
    var MyActivity = Java.use("com.example.a11x256.frida_test.my_activity");
    var JString = Java.use("java.lang.String");
    var secret = MyActivity.secret.overload();

    secret.implementation = function () {
      return JString.$new("TE ENGANNNNEEE");
    };
  });
}

rpc.exports = {
  callsecretfunction: callSecretFun,
  hooksecretfunction: hookSecret,
};
```

```python
# loader.py
import time
import frida

def on_message(message, payload):
    print(message)
    if payload is not None:
        print(payload)

with open("s3.js", "r", encoding="utf-8") as f:
    jscode = f.read()

device = frida.get_usb_device(timeout=5)
pid = device.spawn(["com.example.a11x256.frida_test"])
device.resume(pid)
time.sleep(1)
session = device.attach(pid)
script = session.create_script(jscode)
script.on("message", on_message)
script.load()
api = script.exports_sync

while True:
    command = input(
        "Enter command:\n1: Exit\n2: Call secret function\n3: Hook Secret\nchoice: "
    ).strip()
    if command == "1":
        break
    if command == "2":
        api.callsecretfunction()
    elif command == "3":
        api.hooksecretfunction()
```

| Sequence | Observed output |
|---|---|
| `2` first | Real secret |
| `3` then `2` | Substituted (fake) secret |

---

## Round-Trip JSON Between Python and JS

**When to use:** A hook must consult the operator before letting the original method proceed — e.g. rewriting credentials or approving a request inline.

1. In JS, call `send(<payload>)` to emit data to the host.
2. In JS, register a `recv("<type>", callback)` handler and call `.wait()` to block the hooked thread until the host replies.
3. In Python, handle `message` in the `script.on("message", ...)` callback; read `message["payload"]` for `type == "send"` messages.
4. Reply with `script.post({"type": "input", "payload": {...}})`.
5. In JS, read the reply from `message.payload.<key>`.

**Constraints:**
- `recv()` handlers receive **one** message; re-register for the next one.
- `.wait()` blocks the hooked thread — use it only when an inline decision is required before the original method continues, otherwise deadlock or ANR risk.

```javascript
// s4.js
console.log("Script loaded successfully");

Java.perform(function () {
  var TextView = Java.use("android.widget.TextView");
  var setText = TextView.setText.overload("java.lang.CharSequence");

  setText.implementation = function (x) {
    var outgoing = x.toString();
    var incoming = outgoing;

    send("Candidate text: " + outgoing);
    recv("input", function (message) {
      incoming = message.payload.my_data;
    }).wait();

    console.log("Final string_to_recv: " + incoming);
    return setText.call(this, incoming);
  };
});
```

```python
# loader.py
import base64
import time
import frida

def on_message(message, payload):
    print(message)
    if message.get("type") != "send":
        return

    encoded = message["payload"].split(":", 1)[1].strip()
    user, password = base64.b64decode(encoded).decode().split(":", 1)
    new_data = base64.b64encode(f"admin:{password}".encode()).decode()
    script.post({"type": "input", "payload": {"my_data": new_data}})
    print(f"Modified data sent for user {user}")

with open("s4.js", "r", encoding="utf-8") as f:
    jscode = f.read()

device = frida.get_usb_device(timeout=5)
pid = device.spawn(["com.example.a11x256.frida_test"])
device.resume(pid)
time.sleep(1)
session = device.attach(pid)
script = session.create_script(jscode)
script.on("message", on_message)
script.load()
input()
```

---

## Troubleshooting Matrix

| Symptom | Cause | Fix |
|---|---|---|
| `ClassNotFoundException` from `Java.use` | Custom ClassLoader | Enumerate loaders → `Java.ClassFactory.get(loader)` |
| Hook body never executes | Script loaded before ART ready | `time.sleep(1)` after `resume` before `attach` |
| `recv` handler fires once only | One-shot handler | Re-register `recv()` per expected message |
| Hooked thread hangs | `.wait()` with no host reply | Always `script.post(...)` from the `on_message` callback |
| Heap scans / hooks misbehave on Android 16 | Version skew | Align `frida-tools`, `frida-python`, `frida-server`/Gadget (17.1.4+) |
| `Java is not defined` in compiled agent | Frida 17 removed implicit bridge | `import Java from "frida-java-bridge"` |
