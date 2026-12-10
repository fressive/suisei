# ADB Field Playbook

Operator procedures for driving an authorized Android target through the Android Debug Bridge. Every block assumes `adb` on `PATH`; otherwise use the absolute binary path.

## Locating the ADB Binary

**When to use:** `adb: command not found`, or you need to match the client version to a vendor SDK/emulator.

| Platform | Path |
|---|---|
| Windows | `C:\Users\<user>\AppData\Local\Android\sdk\platform-tools\adb.exe` |
| macOS | `/Users/<user>/Library/Android/sdk/platform-tools/adb` |
| Emulator bundles | `C:\Program Files\Genymobile\Genymotion\adb.exe` (search the install tree) |

```bash
adb version
```

## Establishing a Session

**When to use:** First contact with a device, or after a reboot/reconnect.

1. Confirm the transport is listed as `device`, not `offline` or `unauthorized`.
2. If `unauthorized`, unlock the device and accept the host RSA prompt; the key lives at `~/.android/adbkey`.
3. Use `-l` to capture product/model/transport metadata for the report.

```bash
adb devices
adb devices -l
```

### Selecting Among Multiple Devices

**When to use:** More than one transport is attached; every subsequent command needs `-s`.

1. Enumerate transports and copy the exact serial.
2. Bind the serial into a variable to avoid cross-target mistakes.

```bash
adb devices
export SERIAL=127.0.0.1:5555
adb -s "$SERIAL" shell
adb -s "$SERIAL" shell whoami
```

### Port Tunneling to a Local-Only ADB Port

**When to use:** The device's ADB port is bound to `127.0.0.1` on the device but you hold SSH access to that host.

**Preconditions:** SSH key-based login, ability to bind a local port.

```bash
ssh -i ssh_key username@10.10.10.10 -L 5555:127.0.0.1:5555 -p 2222
adb connect 127.0.0.1:5555
```

## Wireless Debugging

**When to use:** No USB cable, or assessing the wireless attack surface.

**Preconditions:** Android 11+ for pairing/wireless debugging; the device must be on the same network. Legacy `tcpip` requires Android 10 or older, or deliberate testing of the deprecated transport.

1. Pair with the on-screen code. The pairing endpoint and connection endpoint are distinct services.
2. Discover the connection endpoint via mDNS if the device UI does not reveal the port.
3. Connect and verify the transport.
4. Tear down with `disconnect` when finished.

```bash
adb pair <host>:<pairing-port>       # enter the code displayed by Android
adb mdns services                   # look for _adb-tls-connect._tcp
adb connect <host>:<connect-port>
adb devices -l
adb disconnect <host>:<connect-port>
```

### Legacy `adb tcpip` Transport

**When to use:** Deliberately testing the unencrypted legacy channel on a controlled network.

**Preconditions:** An already-authorized USB session; legacy transport present (Android 10 and older, or a vendor image that retains it).

**Risk:** AOSP documents this transport as unencrypted, exposed to eavesdropping and MITM.

1. Restart `adbd` on TCP 5555.
2. Connect from the host.
3. Return the daemon to USB mode when done.

```bash
adb tcpip 5555
adb connect <host>:5555
adb usb
```

### Version Mismatch Against a Vendor Emulator

**When to use:** `adb server version (41) doesn't match this client (36); killing...`

**Cause:** Two different ADB server versions are colliding on the same host port.

1. Stop the mismatched server.
2. Locate the emulator's own `adb.exe` and invoke it directly instead of the PATH copy.

```bash
adb kill-server
# then run the vendor binary, e.g.
"C:\Program Files\Genymobile\Genymotion\adb.exe" devices
```

## Port Forwarding and Reversing

**When to use:** Reaching a JDWP/debugger socket on the device, or making an app call a host-only test server or proxy.

**Direction:** `forward` exposes a device socket on the host; `reverse` exposes a host service to the device.

```bash
adb forward tcp:27042 tcp:27042    # host localhost:27042 -> device localhost:27042
adb forward --list
adb reverse tcp:8080 tcp:8080      # device localhost:8080 -> host localhost:8080
adb reverse --list
adb forward --remove tcp:27042
adb reverse --remove tcp:8080
```

## Package Installation

**When to use:** Deploying the target build, a repackaged/instrumented build, or split APKs for analysis.

**Preconditions:** APK signed and matching the build under test; `-d` requires the package to be debuggable; `-g` grants runtime permissions the app declares.

| Flag | Effect |
|---|---|
| `-l` | Forward-lock the application |
| `-r` | Replace an existing installation |
| `-t` | Allow test (non-production) packages |
| `-s` | Install to sdcard |
| `-d` | Permit version-code downgrade (debuggable packages only) |
| `-g` | Grant all runtime permissions requested at install time |

```bash
adb install test.apk
adb install -l test.apk
adb install -r test.apk
adb install -t test.apk
adb install -s test.apk
adb install -d test.apk
adb install -g test.apk
```

### Split APKs

**When to use:** The app ships as a base APK plus configuration or feature splits.

**Note:** `-p` (partial install) belongs to `install-multiple`, not to a single-APK install.

```bash
adb install-multiple base.apk split_config.arm64_v8a.apk split_config.en.apk
adb install-multiple -p base.apk split_config.en.apk
```

## Package Removal

**When to use:** Cleanup, or resetting between test phases.

```bash
adb uninstall com.test.app
adb uninstall -k com.test.app    # keep data and cache directories
```

## Package Inventory

**When to use:** Enumerating the installed attack surface on the target.

**Preconditions:** shell access via `adb shell`.

1. Run the broad listing, then narrow with filters.
2. Cross-check `pm path` output for every interesting package — a split install returns multiple `package:` lines.

```bash
adb shell pm list packages
adb shell pm list packages -f    # show the associated APK file path
adb shell pm list packages -d    # disabled packages only
adb shell pm list packages -e    # enabled packages only
adb shell pm list packages -s    # system packages only
adb shell pm list packages -3    # third-party packages only
adb shell pm list packages -i    # include the installer package
adb shell pm list packages -u    # include uninstalled packages
adb shell pm list packages --user <USER_ID>
```

```bash
adb shell pm path com.android.phone
```

### Clearing Application Data

**When to use:** Resetting app state between test cases.

```bash
adb shell pm clear com.test.abc
```

## Data Extraction Without Root

### `run-as` Snapshot of a Debuggable App

**When to use:** The target build is debuggable and you want its private data without root.

**Preconditions:** `android:debuggable="true"` in the manifest. `run-as` rejects non-debuggable packages outright — a refusal is itself the confirmation that the release build is not debuggable.

**Note:** After reboot, `/data/user/<USER_ID>/<PACKAGE>` is credential-encrypted and stays unavailable until that user is unlocked. For work profiles or secondary users, add `--user <USER_ID>`.

1. Confirm debuggability and drop to the app UID.
2. Enumerate the sandbox tree.
3. Stream a tar straight to the host over `exec-out` (no PTY corruption).
4. Extract locally.

```bash
PKG=com.example.target
adb shell run-as "$PKG" id
adb shell run-as "$PKG" find . -maxdepth 3 -type f
adb exec-out run-as "$PKG" tar -cf - . > "$PKG-data.tar"
mkdir -p "$PKG-data" && tar -xf "$PKG-data.tar" -C "$PKG-data"
```

### File Transfer

**When to use:** Moving a payload onto the device or pulling an artifact off it.

```bash
adb pull /sdcard/demo.mp4 ./
adb push test.apk /sdcard
```

## Screen Capture and Recording

**When to use:** Capturing UI state, sensitive screens, or interaction evidence.

**Preconditions:** `screenrecord` needs Android 4.4 (API 19) or higher.

1. Prefer `exec-out screencap -p` for binaries — it bypasses terminal/PTY transformations.
2. Record with a bounded time limit; Ctrl-C stops early. Default and maximum duration is 180 seconds.

```bash
adb shell screencap /sdcard/screen.png
adb pull /sdcard/screen.png
adb exec-out screencap -p > screen.png
```

```bash
adb shell screenrecord /sdcard/demo.mp4
adb shell screenrecord --size
adb shell screenrecord --bit-rate
adb shell screenrecord --time-limit
adb shell screenrecord --rotate
adb shell screenrecord --verbose
```

## Shell and Activity Commands

**When to use:** Driving the app, triggering intents, or simulating input during dynamic testing.

**Preconditions:** Shell access; `am` subcommands without options print their own help.

```bash
adb shell
adb shell ls
```

```bash
pm list packages
pm path
am start [options]
am startservice [options]
am broadcast [options]
input [text|keyevent]
```

## Process Identification

**When to use:** You need the PID to filter logs or attach a debugger.

```bash
adb shell ps
adb shell pidof com.your.application
```

## Privilege Escalation via `adb root`

**When to use:** Attempting a root shell on an eng/userdebug build or an emulator.

**Preconditions:** `eng` or `userdebug` build. Stock production (`user`) builds refuse this.

1. Request the restart of `adbd` with root.
2. Reconnect and **verify** with `adb shell id` — do not assume success from the command's exit status.

```bash
adb root
adb shell id
```

## OTA Sideloading

**When to use:** Flash a signed `update.zip` or a test build that cannot be installed normally.

```bash
adb sideload update.zip
```

## Log Collection

### Per-Process Filtering

**When to use:** Isolating one app's output from system noise.

1. Resolve the PID first.
2. Filter by PID — `grep` on Linux/macOS, `findstr` on Windows.

```bash
adb shell pidof com.target
adb logcat | grep 4526
adb logcat | findstr 4526
```

### Priority Filters

**When to use:** Narrowing verbosity for a specific evidence class.

| Filter | Level |
|---|---|
| `*:V` | Verbose only |
| `*:D` | Debug only |
| `*:I` | Info only |
| `*:W` | Warning only |
| `*:E` | Error only |
| `*:F` | Fatal only |
| `*:S` | Silent — nothing is ever printed |

```bash
adb logcat
adb logcat *:V
adb logcat *:D
adb logcat *:I
adb logcat *:W
adb logcat *:E
adb logcat *:F
adb logcat *:S
```

### Buffers and Output Modes

**When to use:** The failure lives outside the main buffer, or you need a durable capture.

**Preconditions:** Available buffers vary per build — confirm with `adb logcat --help` against the target.

1. Capture the broadest view with all buffers and threadtime format.
2. Then target the specific buffer that holds the evidence.

```bash
adb logcat -b radio
adb logcat -b events
adb logcat -b main
adb logcat -b all -v threadtime
adb logcat -c
adb logcat -d
adb logcat -f test.logs
adb logcat -g
adb logcat -n
```

Ctrl-C stops a live monitor.

## System Service State and Bugreports

**When to use:** Correlating an app behavior with framework state, and building a timeline for the report.

1. Query only the service or package under test.
2. Collect battery state before/after the scenario.
3. Capture a zipped bugreport for the wide timeline (battery historian tooling consumes Android bugreports).

```bash
adb shell dumpsys activity
adb shell dumpsys package
adb shell dumpsys meminfo
adb shell dumpsys battery
adb shell dumpsys batterystats > batterystats.txt
adb shell dumpsys batterystats --reset
adb bugreport bugreport.zip
```

## Legacy Backup Extraction

**When to use:** Only when a device and package still support the legacy backup transport and `run-as` is unavailable.

**Preconditions:** Android 12+ excludes data from apps targeting API 31+ unless the app is debuggable. Verify device, OS, target SDK, manifest backup rules, and OEM behavior before trusting any result. The user must unlock the device and confirm the operation on-screen.

1. Back up the package's data.
2. Restore if needed.
3. Unpack the unencrypted compressed `.ab` stream (this does **not** bypass a backup password or platform exclusions).

```bash
adb backup -f myapp_backup.ab -apk com.myapp
adb restore myapp_backup.ab
```

```bash
(printf "\x1f\x8b\x08\x00\x00\x00\x00\x00"; tail -c +25 myapp_backup.ab) | tar xfvz -
```

For a debuggable package, prefer the `run-as` tar workflow — it reads the live sandbox instead of the deprecated backup transport.
