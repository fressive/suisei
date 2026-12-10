# iOS Field Playbook — Basic Testing Operations

## Device Identification (UDID)

**When to use:** Before any tool invocation that needs a target handle (`-U` USB mode, `iproxy`, `frida-server` binding, `ios-deploy`).

**Preconditions:** USB data cable, trusted pairing accepted on device; macOS Catalina+ (no iTunes).

1. Get the40-character UDID from Finder → select device → click device name → details.
2. Prefer CLI enumeration (repeatable, scriptable):

```bash
ioreg -p IOUSB -l | grep "USB Serial"
```

3. Alternatives when `ioreg` is filtered:

```bash
brew install ideviceinstaller
idevice_id -l
```

```bash
system_profiler SPUSBDataType | sed -n -e '/iPad/,/Serial/p;/iPhone/,/Serial/p;/iPod/,/Serial/p' | grep "Serial Number:"
```

4. Legacy fallback:

```bash
instruments -s devices
```

## Device Shell Access over SSH

**When to use:** You need shell access to inspect containers, install tooling, or run dumpers on-device.

**Preconditions:** Jailbreak with OpenSSH package installed; reachable Wi-Fi or USB link to the host; default passwords must be rotated (see next technique).

1. Connect over the LAN and log in as `root` or `mobile`:

```bash
ssh root@<device_ip_address>
```

2. Immediately change the `alpine` default password for both `root` and `mobile` before further work.

## USB SSH Tunneling with iproxy

**When to use:** No usable Wi-Fi path to the device, or you want to avoid exposing the SSH port on the network.

**Preconditions:** `libimobiledevice` suite installed on the host (`brew install libimobiledevice`), device paired, OpenSSH running on device.

1. Forward device port 22 to a local port:

```bash
iproxy 2222 22
```

2. Connect through the tunnel:

```bash
ssh -p 2222 root@localhost
```

3. Interactive alternatives: on-device terminal shells (NewTerm 2) for troubleshooting; host-initiated reverse SSH when the device can only dial out.

## Password Reset on a Jailbroken Device

**When to use:** Locked out of the device shell and default credentials are already changed.

**Preconditions:** Jailbreak with filesystem write access to `/private/etc/master.passwd`.

1. Edit `/private/etc/master.passwd`.
2. Replace the stored hash on the `root` and `mobile` entries with the hash for `alpine`.
3. Reboot the device and log in with the default credentials.

## App Data Acquisition over SSH/SCP

**When to use:** You need the sandbox contents (local databases, keychain-adjacent files, caches) of a target app for offline analysis.

**Preconditions:** Shell access over SSH or the `iproxy` tunnel; the app's data container UUID resolved on-device.

1. On the device, archive the app's Data container:

```bash
tar czvf /tmp/data.tgz /private/var/mobile/Containers/Data/Application/8C8E7EB0-BC9B-435B-8EF8-8F5560EB0693
exit
```

2. Pull it from the host:

```bash
scp -P 2222 root@localhost:/tmp/data.tgz .
```

3. Extract locally:

```bash
tar xzf data.tgz
```

## GUI File Managers (iFunbox, iExplorer)

**When to use:** Fast manual browsing of app bundles on a desktop without a jailbreak.

**Preconditions:** iOS 8.4 or earlier for sandbox access without a jailbreak; on iOS 8.4+ the device must be jailbroken or these tools only see media/app documents, not the full sandbox.

1. Connect the device over USB and open the tool.
2. Navigate the app container; copy bundles out for static review.

## Objection Interactive Explorer

**When to use:** You want a live, read/write view of a running app's sandbox and bundle directory with a Frida session attached.

**Preconditions:** `objection` installed, `frida-server` running on a jailbroken device, target app installed.

1. Attach and open the explorer:

```bash
objection --gadget com.apple.mobilesafari explorer
```

2. Move to the app's Documents directory:

```
cd /var/mobile/Containers/Data/Application/72C7AAFB-1D75-4FBA-9D83-D8B4A2D44133/Documents
```

3. Use the explorer's `file download` / upload commands to move data between device and host.

## OTA IPA Acquisition (itms-services)

**When to use:** The target is distributed for testing through an over-the-air manifest and you need the signed IPA itself.

**Preconditions:** The manifest.plist URL is reachable and the IPA URL in it is not expired or IP/location-restricted.

1. Install the downloader:

```bash
npm install -g itms-services
```

2. Download the IPA:

```bash
itms-services -u "itms-services://?action=download-manifest&url=https://s3-ap-southeast-1.amazonaws.com/test-uat/manifest.plist" -o - > out.ipa
```

3. Verify the archive is an IPA (contains `Payload/<App>.app`).

## FairPlay Encryption Assessment

**When to use:** Before any static native analysis, you must decide between full analysis and partial analysis.

**Preconditions:** An extracted `.app` bundle (from an IPA or from the device).

**Key rule:** FairPlay protects a byte range of each encrypted Mach-O described by `LC_ENCRYPTION_INFO` / `LC_ENCRYPTION_INFO_64` (`cryptoff`, `cryptsize`, `cryptid`). `cryptid 1` = encrypted range present; a successfully decrypted output must re-parse as `cryptid 0`. Failures to dump must downgrade to partial mode, never abort the assessment.

1. Enumerate every executable Mach-O independently — the main executable and embedded frameworks often differ in encryption state:

```bash
APP=Payload/Example.app
find "$APP" -type f -perm -111 -exec sh -c '
file "$1" | grep -q "Mach-O" || exit 0
echo "### $1"
otool -l "$1" | grep -A 4 -E "LC_ENCRYPTION_INFO(_64)?"
' sh {} \;
```

2. Classify each Mach-O into decrypted / encrypted / not-protected.
3. Record `analysis_mode: full` only when every required Mach-O reports `cryptid 0`. Otherwise record `analysis_mode: partial` and constrain later tools to plaintext inputs.
4. In partial mode, do not trust disassembly, decompilation, Swift metadata from protected sections, or `strings` output attributed to encrypted `__TEXT` — it produces plausible-looking noise.

## Manual Decryption (memory dump)

**When to use:** No automated dumper works for this build and you have a jailbroken device with gdb.

**Preconditions:** Jailbroken device with gdb, app installed and running, `Original_App` extracted from the IPA, and `change_macho_flags.py` available.

1. Inspect and clear the PIE flag:

```bash
otool -Vh Original_App
python change_macho_flags.py --no-pie Original_App
otool -Vh Hello_World
```

2. Locate the encrypted range:

```bash
otool -l Original_App | grep -A 4 LC_ENCRYPTION_INFO
```

3. Dump that memory range from the device with gdb (addresses from the previous step):

```
dump memory dump.bin 0x8000 0x10a4000
```

4. Splice the decrypted bytes over the encrypted region:

```bash
dd bs=1 seek= conv=notrunc if=dump.bin of=Original_App
```

5. Set `cryptid` to `0` in the load command metadata (MachOView or equivalent) and re-verify with `otool -l`.

## Apple Silicon Mac-Family IPA Acquisition

**When to use:** On Apple Silicon you cannot dump the encrypted iOS binary, and the developer offers the same app for Mac.

**Preconditions:** Developer enabled "iPhone and iPad Apps on Apple Silicon Mac" in App Store Connect → Pricing and Availability. Apple developer account credentials. This is an optimization, not a general replacement for device dumping.

1. Install the downloader:

```bash
brew install ipatool
ipatool auth login -e
```

2. Request the Mac-platform package:

```bash
ipatool download -b -o ./ipas --device-family mac
```

3. Attempt decryption and verify outputs (from a MobHunt checkout):

```bash
./tools/decryption/decrypt_ipa.sh --ipa ./ipas/.ipa --output ./decrypted
```

4. Re-parse each resulting Mach-O and confirm `cryptid 0` before recording `analysis_mode: full`.

## Partial-Mode Triage (no decryption)

**When to use:** Decryption failed or is unavailable; you still need to extract attack surface and hardcoded secrets from the bundle.

**Preconditions:** An extracted `.app` bundle only.

| Artifact | What to review |
|---|---|
| `Info.plist` | URL schemes, associated domains, ATS exceptions, app groups, permission strings, routing config |
| Entitlements + `embedded.mobileprovision` | Keychain groups, application groups, capabilities, Team ID, provisioning constraints |
| `.plist`, `.json`, `.strings`, `Settings.bundle`, Core Data models | Endpoints, cloud config, feature/debug flags, credentials, local schemas |
| `Frameworks/` and `.dylib` | SDK inventory; test each Mach-O separately — some embedded code is unencrypted |
| React Native JS / Hermes bundles | Business logic, endpoints, secrets outside the protected native range |

1. Extract and inspect plist and entitlements:

```bash
plutil -p "$APP/Info.plist"
codesign -d --entitlements :- "$APP" 2>/dev/null
security cms -D -i "$APP/embedded.mobileprovision" 2>/dev/null | plutil -p -
```

2. Locate config and script artifacts:

```bash
find "$APP" -type f \( -name '*.plist' -o -name '*.json' -o -name '*.strings' \
-o -name '*.jsbundle' -o -name '*.bundle' \) -print
```

3. Review each artifact with the checklist above and record findings.

## frida-ios-dump

**When to use:** Quick automatic dump of an installed app on a jailbroken device.

**Preconditions:** Jailbroken device with `frida-server` running; `dump.py` configured to reach the device via `localhost:2222` (iproxy) or directly by IP/port.

1. List installed apps:

```bash
python dump.py -l
```

2. Dump the target bundle:

```bash
python3 dump.py -u "root" -p " " ph.telegra.Telegraph
```

3. The dump writes `<AppName>.ipa` into the current directory; re-sign (e.g. `ios-deploy`) before installing on another device.

## frida-ipa-extract

**When to use:** Reliable Frida-based extraction when frida-ios-dump is unreliable; USB or SSH transport.

**Preconditions:** Python 3.9+, `frida`, `paramiko`; jailbroken device with `frida-server`. SSH mode additionally needs OpenSSH on device.

1. Install:

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
```

2. Extract over USB:

```bash
python extract.py -U -f com.example.app -o MyApp.ipa
```

3. Extract over SSH/SFTP tunnel:

```bash
python extract.py -H 192.168.100.32 -P 2222 -u root -p password -f com.example.app
```

4. Hardening flags:

```bash
python extract.py -U -f com.example.app -o MyApp.ipa --sandbox --no-resume
```

| Flag | Effect |
|---|---|
| `-f` / `--pid` | Spawn or attach instead of attaching to a running process |
| `-o` | Output IPA name |
| `-U` | USB transport |
| `-H`/`-P`/`-u`/`-p` | SSH tunnel to frida-server 27042, SFTP pull (combinable with `-U`) |
| `--sandbox` | Dump the sandbox instead of the app bundle |
| `--no-resume` | Keep the app suspended; retry via a system process if the session drops |

5. Troubleshooting table:

| Symptom | Action |
|---|---|
| "Frida attach timed out" | Add `-f` or `--no-resume` |
| "script has been destroyed" | Use `--no-resume`, or switch to SSH transfer mode |
| "No running apps found" | Start or spawn the app first (`-f`) |

## flexdecrypt / flexdump

**When to use:** On-device dumping of installed apps without a host Frida script.

**Preconditions:** Jailbroken device with a package manager (`apt`), `zip`/`unzip` installed.

1. Install prerequisites on the device:

```bash
apt install zip unzip
```

2. Install the wrapper:

```bash
wget https://gist.githubusercontent.com/defparam/71d67ee738341559c35c684d659d40ac/raw/30c7612262f1faf7871ba8e32fbe29c0f3ef9e27/flexdump -P /usr/local/bin; chmod +x /usr/local/bin/flexdump
```

3. List and dump:

```bash
flexdump list
flexdump dump Twitter.app
```

## bagbak

**When to use:** One-shot raw bundle pull of a running app.

**Preconditions:** Jailbroken device with `frida-server`; `bagbak` installed on the host.

```bash
bagbak --raw Chrome
```

## IPA-Decrypt**When to use:** You cannot (or must not) touch the device — decryption happens entirely on the Mac.

**Preconditions:** macOS 15+ on Apple Silicon for the local route; a jailbroken device only if you use the credential-extraction route. Credentials must validate against the real license.

1. Install (macOS):

```bash
brew install --cask re13orn/tap/ipa-decrypt
```

2. Alternative: use the iOS build from the project's releases page.
3. The macOS build is ad-hoc signed and not notarized — re-sign the output before installation.
4. Treat a reported "decrypted" result as valid only after re-checking `cryptid` on the produced Mach-O.

## r2flutch

**When to use:** You want the radare2 + Frida combined workflow for dump-and-analyze.

**Preconditions:** `radare2`, `frida`, jailbroken device with `frida-server`.

1. Follow the upstream project instructions for its `r2flutch` invocation against the target bundle/process.
2. Validate the resulting Mach-O with `otool -l` before treating it as decrypted.

## Sideloading IPAs

**When to use:** You must run a modified, repackaged, or downloaded app on a device you control.

**Preconditions:** The IPA must carry an Apple-issued signature for the `installd` daemon — unless the device is jailbroken, where AppSync accepts fake-signed packages.

| Tool | Notes |
|---|---|
| Cydia Impactor | Signs and installs IPAs (and APKs); troubleshooting guides on yalujailbreak.net |
| libimobiledevice | Linux/macOS; install over USB via `ideviceinstaller` |
| ipainstaller | CLI install of an IPA directly on device |
| ios-deploy | macOS CLI install; unzip the IPA and use `-m` to launch it |
| Xcode | Window/Devices and Simulators → add the app to Installed Apps |
| AppSync | Jailbreak only; installs fake-signed IPAs |

1. Choose a signer that matches your device's Apple ID and iOS version.
2. Install the IPA.
3. Launch the app and confirm it does not crash on signature validation.

## Installing iPad-Only Apps on iPhone/iPod Touch

**When to use:** A target is iPad-only and you need it running on a non-iPad device for testing.

**Preconditions:** A re-signing tool (Cydia Impactor, `ldid`, Xcode) — modifying the IPA invalidates the original signature, so re-signing is mandatory. The app must not require iPad-only hardware capabilities.

1. Extract the IPA, open the app's `Info.plist`.
2. Set `UIDeviceFamily` to `1` (iPhone) instead of `2` (iPad).
3. Re-sign the modified IPA with your own certificate.
4. Install and launch. If the app demands iPad-exclusive capabilities, it will fail on iPhone/iPod touch — do not spend further time on that path.
