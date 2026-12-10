# Frida for Android Application Instrumentation

## Toolchain installation

**When to use:** First-time setup on any Android target, before writing a single hook.

Preconditions: Python 3 with `pip`/`uv`/`pipx`; ADB with a device visible in `adb devices`.

1. Install the host-side client tooling:

```
pip install frida-tools
pip install frida
```

2. Download the `frida-server` binary matching both your host client version and the device CPU architecture (arm64/arm/x86_64) from the Frida releases page.
3. Push, make executable, and launch the server on the device:

```
adb root; adb connect localhost:6000; sleep 1; adb push frida-server /data/local/tmp/; adb shell "chmod 755 /data/local/tmp/frida-server"; adb shell "/data/local/tmp/frida-server &"
```

4. Confirm the channel works:

```
frida-ps -U
frida-ps -Uai
frida-ps -U | grep -i <package>
```

| Command | Purpose |
|---|---|
| `frida-ps -U` | List running processes on the USB device |
| `frida-ps -Uai` | List installed apps with identifiers |
| `frida-ps -U \| grep -i <pkg>` | Narrow to one package |

### Version pinning

**When to use:** The server and the host client must agree on major version, or the connection drops immediately.

```
frida --version
adb shell "/data/local/tmp/frida-server --version"
```

Push the server binary whose version string matches `frida --version` exactly.

---

## frida-ui browser controller

**When to use:** You want to browse apps, attach/spawn targets, and edit scripts without memorizing CLI flags.

Preconditions: `frida-ui` installed; the device server version must match the pinned `frida` client version.

1. Install with the client version pinned to the device server:

```
uv tool install frida-ui --with frida==16.7.19
```

2. Start the UI:

```
frida-ui
frida-ui --host 127.0.0.1 --port 8000 --reload
```

3. Open `http://127.0.0.1:8000`.

| Feature | Detail |
|---|---|
| Device discovery | USB and local devices listed automatically |
| Remote servers | Add `192.168.1.x:27042` manually |
| Modes | Attach, Spawn, Spawn & Run (hooks before early `onCreate()` logic) |
| Scripting | Editor, drag & drop `.js`, CodeShare import, script/session log download |

To reach a remote host without ADB, expose the server on the network:

```
./frida-server -l 0.0.0.0:27042 -D
```

---

## Frida server vs. Frida Gadget

**When to use:** Choosing the injection channel for the target. Root available → server. No root or repackaging not permitted → Gadget.

| | Frida server | Frida Gadget |
|---|---|---|
| Access required | Rooted device | None |
| Mechanism | Native daemon, attaches to any process | Shared library bundled into the APK |
| Start point | Whenever you attach | Auto-loads inside the target process |
| Detection surface | Server process/files on device | Library, config, and `System.loadLibrary` call in the APK |

### Server path (rooted)

**When to use:** Rooted device and the app is not hardened against root.

1. Push the architecture-matched server:

```
adb root
adb push frida-server-16.7.19-android-arm64 /data/local/tmp/frida-server
adb shell chmod 755 /data/local/tmp/frida-server
adb shell /data/local/tmp/frida-server &
```

2. Attach from the host:

```
frida -U -n com.example.app
```

3. Optional: register the server to start at boot via init or Magisk so it survives reboots.

### Gadget path (no root)

**When to use:** Non-rooted device, or the app must be instrumented without root artifacts.

1. Unpack the APK:

```
apktool d app.apk -o app_m
```

2. Place `libfrida-gadget.so` into `lib/<abi>/` (e.g. `lib/arm64-v8a/`).
3. Create `assets/frida-gadget.config` pointing at your script and log file:

```
{
  "interaction": { "type": "script", "path": "/sdcard/ssl-bypass.js" },
  "runtime": { "logFile": "/sdcard/frida-gadget.log" }
}
```

4. Load the gadget early. Add a Java stub in `Application.onCreate()`:

```
System.loadLibrary("frida-gadget");
```

5. Rebuild, sign, install:

```
apktool b app_m -o app_gadget.apk
uber-apk-signer -a app_gadget.apk -o out_signed
adb install -r out_signed/app_gadget-aligned-debugSigned.apk
```

6. Attach:

```
frida -U -n com.example.app
```

Operational notes:

- Gadget is fingerprinted by some protections. Keep the library name and path inconspicuous and load it late or conditionally.
- On hardened apps prefer rooted server + late attach, optionally combined with Magisk/Zygisk hiding.

---

## JDWP injection without root or repackaging

**When to use:** The APK ships with `android:debuggable="true"` and you want hooks without touching the APK.

Preconditions:

- ADB, Python 3, USB or wireless debugging.
- Target is debuggable: emulator with `ro.debuggable=1`, rooted device with `resetprop`, or a rebuilt manifest.
- Tool: `https://github.com/frankheat/frida-jdwp-loader`

1. Clone and enter the repo:

```
git clone https://github.com/frankheat/frida-jdwp-loader.git
cd frida-jdwp-loader
```

2. Inject the gadget into a debuggable target:

```
python frida-jdwp-loader.py frida -n com.example.myapplication
```

3. Keep the breakpoint thread suspended to catch early hooks:

```
python frida-jdwp-loader.py frida -n com.example.myapplication -s
```

4. Run a local agent script with no network dependency (Gadget "script" mode):

```
python frida-jdwp-loader.py frida -n com.example.myapplication -i script -l script.js
```

| Flag | Effect |
|---|---|
| `-b` | Set the specific Java breakpoint method |
| `-g` | Select Gadget version/path |
| `-p` | Choose the JDWP port |
| `-s` | Suspend the breakpoint thread |

Mode selection: spawn mode breaks at `Application.onCreate`; attach mode breaks at `Activity.onStart`.

5. If the Gadget must listen for the host, forward the port:

```
adb forward tcp:27042 tcp:27042
frida-ps -H 127.0.0.1:27042
```

Risk to document in the report: shipping debuggable builds or leaving JDWP exposed.

---

## Self-contained agent with the Java bridge (Frida 17+)

**When to use:** Frida 17 removed the built-in Java/ObjC bridges from GumJS. Any agent that hooks Java must bundle the bridge.

1. Scaffold the agent project:

```
frida-create -t agent -o mod
cd mod && npm install
npm install frida-java-bridge
npm run watch
```

2. Write the hook, importing the bridge explicitly:

```js
import Java from "frida-java-bridge";

Java.perform(function () {
  var dicer = Java.use("org.secuso.privacyfriendlydicer.dicer.Dicer");
  dicer.rollDice.implementation = function (numDice: number, numFaces: number) {
    return Array(numDice).fill(1);
  };
});
```

3. Build a single bundle for embedding:

```
npm run build
```

4. Quick USB test:

```
frida -U -f org.secuso.privacyfriendlydicer -l _agent.js
```

### Gadget config pointing at an embedded script

**When to use:** Objection's patcher needs a Gadget config; with script mode the path is resolved inside the APK `lib` dir.

```
{
  "interaction": {
    "type": "script",
    "path": "libfrida-gadget.script.so"
  }
}
```

### Automated APK patching with Objection

**When to use:** You want the gadget, config, and compiled agent injected without hand-editing smali.

1. Patch, build, and sign in one step:

```
objection patchapk -s org.secuso.privacyfriendlydicer.apk \
  -c gadget-config.json \
  -l mod/_agent.js \
  --use-aapt2
```

2. What `patchapk` does:

| Step | Result |
|---|---|
| ABI detection | Fetches the matching Gadget for e.g. `arm64-v8a` |
| Permissions | Optionally adds `android.permission.INTERNET` |
| Injection point | Static class initializer calling `System.loadLibrary("frida-gadget")` in the launch activity |
| Files added to `lib/` | `libfrida-gadget.so` |
| | `libfrida-gadget.config.so` (serialized config) |
| | `libfrida-gadget.script.so` (your `_agent.js`) |

3. Injected smali to expect in the launch activity:

```
.method static constructor ()V
    .locals 1
    const-string v0, "frida-gadget"
    invoke-static {v0}, Ljava/lang/System;->loadLibrary(Ljava/lang/String;)V
    return-void
.end method
```

### Verifying the repack

**When to use:** After patching, confirm nothing unexpected was altered and that the loader landed in the right class.

```
apktool d org.secuso.privacyfriendlydicer.apk
apktool d org.secuso.privacyfriendlydicer.objection.apk
diff -r org.secuso.privacyfriendlydicer org.secuso.privacyfriendlydicer.objection
```

Expected diffs:

- `AndroidManifest.xml` may gain entries (permissions).
- New native libs under `lib/` (`libfrida-gadget.so`, `libfrida-gadget.config.so`, `libfrida-gadget.script.so`).
- Launchable activity smali contains the static initializer calling `System.loadLibrary("frida-gadget")`.

If the launch activity loads Gadget too late for provider-side initialization, hook earlier at the content-provider load point.

### Split APKs

**When to use:** The target ships as an app bundle with splits; the base APK declares MAIN/LAUNCHER.

1. Patch the base APK only.
2. Re-sign the remaining splits with the same key:

```
objection signapk split1.apk split2.apk ...
```

3. Install all splits together:

```
adb install-multiple split1.apk split2.apk ...
```

For distribution, merge splits into a single APK with APKEditor, then align and sign.

---

## Clearing FLAG_SECURE

**When to use:** The target sets `LayoutParams.FLAG_SECURE`, blocking screenshots, screen recording, remote display, and recent-task snapshots.

Preconditions: `FLAG_SECURE` bit is `0x00002000`.

1. Hook every `Window` overload that can re-apply the flag: `setFlags`, `addFlags`, `setAttributes`, and mask out bit `0x00002000` in each implementation.
2. On every activity resume, schedule a UI-thread call that clears the flag, so dialogs and fragments created later inherit the unlocked state:

```
getWindow().clearFlags(WindowManager.LayoutParams.FLAG_SECURE);
```

3. If black frames persist, hook `android.app.Dialog` / `android.view.View` helpers, or walk `getWindow().peekDecorView()`.

React Native and Flutter targets create nested windows; check each nested window holder, not just the activity window.
