# AVD — Android Virtual Device Field Playbook

Operational notes for spinning up, rooting, proxying, and snapshotting Android Virtual Devices used as pentest targets.

## What an AVD is

An AVD is a named profile that binds a hardware device definition, a system image, storage, and skin together for the Android Emulator. Every AVD carries a hardware profile (form factor, RAM, screen), a system image (API level, build type, ABIs, Play services), and optional storage/skin settings. Choose the system image deliberately — build type decides whether you get root, and the presence of Google Play decides whether the app under test will run at all.

## Install the SDK toolchain

**When to use:** Before any AVD work — you need `sdkmanager`, `avdmanager`, `emulator`, and `adb` on PATH.

### Windows1. Install the Android SDK command-line tools (current layout), or install Android Studio which bundles them.
2. SDK root is normally `%LOCALAPPDATA%\Android\Sdk`.
3. Current binary locations:
   - `cmdline-tools\latest\bin` — `sdkmanager.bat`, `avdmanager.bat`
   - `emulator` — `emulator.exe`
   - `platform-tools` — `adb.exe`
4. Legacy installs used `tools\bin\` for `sdkmanager`/`avdmanager`. Do not assume that path exists — verify against the actual install.

### macOS (Homebrew)

```
brew tap homebrew/cask
brew install --cask android-sdk
```

Installs to `~/Library/Android/sdk/` with `cmdline-tools/latest/bin/`, `platform-tools/`, and `emulator/`.

If `sdkmanager` fails on `javax.xml.bind` / `NoClassDefFoundError`, point `JAVA_HOME` at the bundled JBR:

```
export JAVA_HOME=/Applications/Android\ Studio.app/Contents/jbr/Contents/Home
```

### Linux CLI quickstart (no Android Studio)

1. Download the **current** Linux command-line tools ZIP (not the legacy `sdk-tools` bundle).
2. The archive contains a top-level `cmdline-tools` directory; it must land at `cmdline-tools/latest` or `sdkmanager` will not resolve.

```
# Directory layout
mkdir -p ~/Android/cmdline-tools
unzip "$HOME"/Downloads/commandlinetools-linux-*_latest.zip -d ~/Android/cmdline-tools
mv ~/Android/cmdline-tools/cmdline-tools ~/Android/cmdline-tools/latest

# Env vars (add to ~/.bashrc or ~/.zshrc)
export ANDROID_HOME=$HOME/Android
export PATH=$ANDROID_HOME/cmdline-tools/latest/bin:$ANDROID_HOME/platform-tools:$ANDROID_HOME/emulator:$PATH

# Install core SDK components
sdkmanager --install "platform-tools" "emulator"

# Install a debuggable x86_64 system image (Android 11 / API 30)
sdkmanager --install "system-images;android-30;google_apis;x86_64"

# Create an AVD and run it with a writable /system & snapshot name
avdmanager create avd -n PixelRootX86 -k "system-images;android-30;google_apis;x86_64" -d "pixel"
emulator -avd PixelRootX86 -writable-system -snapshot PixelRootX86_snap

# Verify root (debuggable images allow `adb root`)
adb root
adb shell whoami # expect: root
```

**Precondition note:** `adb root` works only on images built from debuggable build types (AOSP, `userdebug`). Play Store images are release-signed production builds and refuse it:

```
$ adb root
adbd cannot run as root in production builds
```

## Create an AVD from the command line

**When to use:** Reproducible, scriptable lab setup — preferred over GUI for repeatable engagements.

1. List device profiles and pick one.

```
%LOCALAPPDATA%\Android\Sdk\cmdline-tools\latest\bin\avdmanager.bat list device
```

2. List and install the system image you need.

```
%LOCALAPPDATA%\Android\Sdk\cmdline-tools\latest\bin\sdkmanager.bat --list
```

```
%LOCALAPPDATA%\Android\Sdk\cmdline-tools\latest\bin\sdkmanager.bat "platforms;android-28" "system-images;android-28;google_apis;x86_64"
```

3. Confirm which images landed on disk.

```
%LOCALAPPDATA%\Android\Sdk\cmdline-tools\latest\bin\avdmanager.bat list target
```

4. Create the AVD: `-n` name, `-k` image package, `-d` device profile.

```
%LOCALAPPDATA%\Android\Sdk\cmdline-tools\latest\bin\avdmanager.bat -v create avd -k "system-images;android-28;google_apis;x86_64" -n "AVD9" -d "Nexus 5X"
```

5. Verify the created AVDs.

```
%LOCALAPPDATA%\Android\Sdk\cmdline-tools\latest\bin\avdmanager.bat list avd
```

A listing that reports `Error: Google pixel_2 no longer exists as a device` means the device definition was removed upstream — recreate the AVD against a profile that still exists.

## Create an AVD from the GUI

**When to use:** Quick one-off setup or when you need Play Store images selected interactively.

1. Current Android Studio: **View → Tool Windows → Device Manager**, then **Create Virtual Device**. Older versions: **Tools → AVD Manager**.
2. Pick the hardware profile → **Next**.
3. If the target app requires Play services, choose a profile with the Play Store icon.
4. In the system-image pane, pick the image; press the download icon next to its name if it is not present yet.
5. **Next** → **Finish**. The AVD appears in Device Manager permanently.
6. Press **Start** to boot it.

## Run the emulator

**When to use:** Every session that needs a live device.

```
%LOCALAPPDATA%\Android\Sdk\emulator\emulator.exe -list-avds
```

```
%LOCALAPPDATA%\Android\Sdk\emulator\emulator.exe -avd "AVD9"
```

With a writable system partition:

```
emulator -avd "AVD9" -writable-system
```

`-writable-system` alone is not enough — you must also remount before modifying `/system`:

```
adb root
adb remount
```

## Emulator command-line options

**When to use:** Tuning boot behavior, network capture, or system-level access for a specific test.

| Flag | Effect |
| --- | --- |
| `-snapshot name` | Boot a named snapshot |
| `-snapshot-list -snapstorage <path>` | List snapshots in a storage file |
| `-dns-server 192.0.2.0,192.0.2.255` | Comma-separated DNS servers for the guest |
| `-http-proxy host:port` | Emulator-level proxy for firewall traversal; tunnels HTTPS **without** decrypting it. Not the Android system proxy — not usable for Burp HTTPS interception |
| `-netdelay 200` | Emulated network latency in milliseconds |
| `-port 5556` | TCP port for console and adb |
| `-ports 5556,5559` | TCP port range for console and adb |
| `-tcpdump /path/dumpfile.cap` | Capture guest traffic to a pcap file |
| `-selinux disabled\|permissive` | SELinux mode (Linux hosts) |
| `-timezone Europe/Paris` | Guest timezone |
| `-screen touch\|multi-touch\|o-touch` | Emulated touch mode |
| `-writable-system` | Writable system image; requires `adb root` + `adb remount`. Enables installing a CA into `/system` |

## Intercept HTTPS with a host proxy

**When to use:** Any traffic inspection of an app over Burp or similar.

**Preconditions:** Leave `-http-proxy` unset — the emulator flag tunnels TLS without decrypting. Set the **Android system proxy** instead. `10.0.2.2` reaches the host loopback from the emulator; `127.0.0.1` points back inside the emulator.

```
adb shell settings put global http_proxy 10.0.2.2:8080
# Run the app and inspect requests in Burp; remove the proxy when done.
adb shell settings put global http_proxy :0
```

Install the proxy CA on the device **before** expecting decrypted HTTPS. Two failure modes that the emulator flag cannot fix:

- The app ignores Android's proxy setting (custom `OkHttp`/`HttpURLConnection` config, QUIC, or raw sockets) — use the `-tcpdump` capture or a VPN-based redirect instead.
- The app pins certificates — requires a Frida/runtime pinning bypass, not a CA install.

## Root a Play Store image

**When to use:** You downloaded a Play Store image (so Play services are present) but still need root for `/system` writes, Frida, or `run-as` alternatives.

**Precondition:** `adb root` is blocked on production builds:

```
$ adb root
adbd cannot run as root in production builds
```

1. Install Magisk and the rootAVD tooling on the host.
2. Patch the system image with Magisk (patch via rootAVD's image-patch flow, or patch the boot image of a non-Play variant and reuse it).
3. Flash the patched image back into the AVD and boot it.
4. Confirm the shell is root before relying on it.

**Alternative that avoids Magisk entirely:** use a Google APIs / AOSP `x86_64` image instead of a Play Store image. Those are debuggable and allow `adb root` directly — trade away Play services for the whole session.

## ARM apps on an x86_64 host

**When to use:** The target APK ships ARM-only native libraries and you have no ARM host.

- Google APIs and Play Store images on Android 11+ translate ARM app binaries per process while the rest of the system stays native x86/x86_64.
- On x86_64 hosts, prefer x86/x86_64 images; some Android 11-era Google images shipped per-app ARM translation, but ABI availability varies by emulator and image release.
- Per-app translation is not the same as full-system ARM64 emulation, which older emulator releases did not provide for newer API images on x86_64 hosts.

## Snapshot the device

**When to use:** Freezing a clean post-setup state (rooted, CA installed, tools loaded) to restore before each test case.

From the CLI while the emulator is running:

```
# Save a clean snapshot from the running emulator
adb -s emulator-5554 emu avd snapshot save my_clean_setup

# Boot from a named snapshot (if it exists)
emulator -avd PixelRootX86 -writable-system -snapshot my_clean_setup
```

From the GUI: use the snapshot control in the emulator window to capture the current state at any time.

## Image selection cheat-sheet

| Image flavor | `adb root` | Play services | Use when |
| --- | --- | --- | --- |
| AOSP / `userdebug` | Yes | No | You need root or a writable `/system` |
| Google APIs | Yes (debuggable builds) | Yes | Default for pentests — both root and Play services |
| Play Store | No (production build) | Yes | Only when Play services are mandatory and you accept no root |
]<]minimax[>[</content>]<]minimax[>[<path>/home/rina/Code/suisei/avd-playbook.md]<]minimax[>[</path>]<]minimax[>[</invoke>
]<]minimax[>[</tool_call>
