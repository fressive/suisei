# iOS Testing Environment — Operator Field Playbook

## Scope selection: simulator vs. physical vs. jailbroken device

**When to use:** Deciding where to run an assessment before touching the target app.

| Environment | Use for | Do not rely on for |
|---|---|---|
| Simulator (macOS + Xcode) | Filesystem artifacts, `NSUserDefaults`, plist parsing, custom URL schemes, basic runtime instrumentation | Secure Enclave, baseband, keychain access-control quirks, real biometric flows, jailbreak-conditioned execution |
| Physical device, stock iOS | Black-box testing of a production build, no code injection | Filesystem poking outside the sandbox, `get-task-allow` runtime tampering |
| Physical device, jailbroken | Runtime instrumentation, filesystem outside sandbox, bypass work | N/A |

**Preconditions:** All official iOS build/debug tooling is macOS-only. Use the Xcode build from the official App Store; third-party repacks may carry malware.

Actions:
1. Install Xcode from the Mac App Store and let it download required SDKs/simulator runtimes.
2. Open the simulator: Xcode → Open Developer Tool → Simulator, then pick the target device.
3. Record the simulator data root for artifact work:
   ```
   /Users/<username>/Library/Developer/CoreSimulator/Devices
   ```
4. For a physical device, proceed to "Signing and deployment on a physical device".

## Locating an app bundle inside the simulator

**When to use:** Extracting the built `.app` for static analysis, plist inspection, or re-packaging.

**Preconditions:** App must have been built and launched in the simulator at least once.

Actions:
1. Identify the booted simulator and its UID:
   ```
   xcrun simctl list | grep Booted
   # iPhone 8 (BF5DA4F8-6BBE-4EA0-BA16-7E3AFD16C06C) (Booted)
   ```
2. Check the app's data container (not the bundle):
   ```
   /Users/<username>/Library/Developer/CoreSimulator/Devices/{UID}/data/Containers/Data/Application
   ```
3. Get the actual `.app` from the build products directory:
   ```
   /Users/<username>/Library/Developer/Xcode/DerivedData/{Application}/Build/Products/Debug-iphonesimulator/
   ```
4. Inspect key artifacts inside the bundle: `Info.plist`, embedded `.mobileprovision`, embedded frameworks, and any bundled `dylib`/`framework` binaries.

## Host-side device tooling

**When to use:** Automating device enumeration, install, and launch without opening the Xcode GUI.

**Preconditions:** macOS with a current Xcode. `devicectl` requires Xcode 15+; keep Xcode updated for iOS 17+ devices because Apple moved developer services to the CoreDevice stack and changed Developer Disk Image handling — stale tooling fails at pairing, image mounting, and app launch.

Actions:
1. Enumerate simulators and physical devices:
   ```
   xcrun xctrace list devices
   ```
2. List booted simulators:
   ```
   xcrun simctl list | grep Booted
   ```
3. List paired physical devices (Xcode 15+):
   ```
   xcrun devicectl list devices
   ```
4. Install and launch a build on a paired device:
   ```
   xcrun devicectl device install app --device
   xcrun devicectl device launch app --terminate-existing --device
   ```

## Signing and deployment on a physical device

**When to use:** Getting a development-signed build onto a real iPhone for device-faithful testing.

**Preconditions:** An Apple Account. A paid Apple Developer Program membership (USD 99/year or local equivalent) is **not** required for personal on-device testing; it is required for distribution and extra capabilities.

Actions:
1. Xcode → Settings (Preferences on older releases) → Accounts → add the Apple Account.
2. Manage Certificates → `+` → **Apple Development** to create a development certificate.
3. Select the **Personal Team** as the target signing identity.
4. Connect the iPhone, unlock it, and accept the separate **Trust This Computer** prompt.
5. Let Xcode manage signing, then run the build to the device.
6. On the device, trust the development profile if prompted: Settings → General → VPN & Device Management (older iOS: Profiles & Device Management).
7. Keep the two trust steps distinct: trusting the computer and trusting the development profile are separate actions.
8. On iOS 16+, enable Developer Mode: Settings → Privacy & Security → Developer Mode → enable → reboot → confirm the prompt after unlock. The toggle only appears after pairing with Xcode or after installing a development-signed app once; the visible flow is pair → trigger an install → enable Developer Mode → reboot → confirm.
9. Locate installed provisioning profiles on the device:
   ```
   /Library/MobileDevice/ProvisioningProfiles
   ```

## Keychain sharing and inter-app access

**When to use:** Testing whether two apps legitimately share secrets.

**Preconditions:** Both apps must be provisioned with a **matching keychain access-group entitlement**.

Actions:
1. Read each app's keychain access groups from its entitlements/`Info.plist`.
2. Confirm a shared group exists on both sides; apps do not gain shared keychain access merely by using the same signing certificate.
3. Treat cross-app keychain items as a finding only when the access group matches but the product design does not intend sharing.

## Developer Mode and re-signed apps

**When to use:** Running a re-signed build (re-signed with `get-task-allow`) or a locally built app that refuses to launch.

**Preconditions:** iOS 16+, paired with Xcode, Developer Mode toggled on, device rebooted.

Actions:
1. Pair the device and trigger one install from Xcode.
2. Enable Settings → Privacy & Security → Developer Mode.
3. Reboot and confirm the post-unlock prompt.
4. Note the asymmetry: iOS has no Android-style "Developer Mode" for running unsigned or untrusted code; Developer Mode only allows development-signed (or `get-task-allow`) apps.

## Jailbreaking a test device

**When to use:** Needing filesystem access outside the app sandbox, unsigned tooling, or jailbreak-detection testing.

**Preconditions and constraints:**
- iOS code must be Apple-signed; a jailbreak bypasses code-signing enforcement. The OS integrity check that validates installs is patched out.
- Downgrades are only possible for a short window after a release (OTA installs require Apple-signed challenge-response, i.e. SHSH blobs). Check current signing windows before planning a downgrade.
- Do not update a test device unless re-jailbreaking is guaranteed.
- Android rooting is not comparable: no custom ROM flashing is possible on iOS because the bootloader only boots Apple-signed images.

Actions:
1. Confirm device/iOS compatibility for the intended tool (see tool table).
2. Verify the signing window for the firmware you intend to install or downgrade to.
3. Apply the jailbreak for the current firmware.
4. Validate the jailbreak environment (see "Validating a jailbreak environment").
5. Re-jailbreak as required after each reboot according to the jailbreak type.

| Jailbreak type | Reboot behaviour |
|---|---|
| Tethered | Needs a computer connection for every reboot |
| Semi-tethered | Boots into non-jailbroken mode without a computer |
| Semi-untethered | Manual re-jailbreak, no computer needed |
| Untethered | Permanent, no re-application needed |

| Tool | Device / iOS coverage |
|---|---|
| checkra1n | A7–A11, iOS 12–14 era research devices |
| palera1n | checkm8-compatible (A8–A11), iOS/iPadOS 15+ |
| Dopamine | many arm64/arm64e devices, iOS 15/16, rootless |
| Unc0ver | mainly iOS up to 14.8 |

Use Can I Jailbreak?, The iPhone Wiki, and Reddit Jailbreak for current per-version/per-device status. Note that jailbreaking adds instability and security risk.

## Rootless jailbreak layout

**When to use:** Locating injected tooling, tweaks, or jailbreak artifacts on iOS 15+ devices.

**Preconditions:** A rootless jailbreak (palera1n, Dopamine and similar). Older guides assume rootful paths and will mislead you.

Actions:
1. Treat `/var/jb` as the stable entry point — on palera1n it resolves into a randomized path under `/private/preboot/...`.
2. Expect tweaks, launch daemons, and helper binaries under `/var/jb` rather than legacy rootful locations.
3. Inspect **both** legacy paths and `/var/jb` when verifying your own tooling installed correctly.
4. Expect third-party scripts/tweaks that assume a rootful layout to fail silently.

## Validating a jailbreak environment

**When to use:** Confirming the jailbreak actually applied before relying on it.

Actions:
1. Check for classic rootful indicators and rootless artifacts/symlinks:
   ```
   ls -d /Applications/Cydia.app /var/jb /private/preboot 2>/dev/null
   ```
2. Check for an OpenSSH service:
   ```
   launchctl list | grep -i ssh
   ```
3. Confirm shell behaviour difference (on a jailbroken device `/bin/sh` returns 1 instead of 0):
   ```
   /bin/sh -c 'exit 0'; echo $?
   ```
4. Confirm sandbox escape by writing outside the app container (from a jailbroken shell).

## Jailbreak detection in the target app

**When to use:** Confirming the app refuses to run on a jailbroken device, before you spend time on bypass work.

**Detection signals to look for:**
- Presence of jailbreak files/folders, including rootless artifacts under `/var/jb` or symlinks resolving into `/private/preboot/...`, plus classic indicators like `Cydia.app`.
- OpenSSH service present.
- `/bin/sh` returning 1 instead of 0.
- Behaviour differences in some API calls.
- Applications gaining read/write access to files outside the sandbox.

## Jailbreak detection bypass

**When to use:** The app exits or refuses to launch on the jailbroken device and you need to continue testing.

**Preconditions:** A jailbroken device (for Frida/Objection-based hooking) and a debuggable/re-signed build.

Actions:
1. Try Objection's jailbreak-disable command:
   ```
   objection -g com.example.target ios jailbreak disable
   ```
2. If a tweak-based route is preferred, add the Liberty Lite repository on the device, refresh the package list, and install the tweak from the search tab:
   ```
   # add repo in the package manager's Sources tab, then install "Liberty Lite" from the Search tab
   ```
3. Re-test launch; confirm detection logic that checks rootless artifacts and symlinks is covered, not only classic `Cydia.app` lookups.

## Emulated device farms

**When to use:** You need a virtual, jailbroken or non-jailbroken iOS device without dedicated hardware, or a repeatable fleet.

**Preconditions:** Commercial account for full features; cloud trials exist.

Actions:
1. Provision a virtual iOS instance in Corellium (virtual jailbroken and non-jailbroken variants, multiple deployment options).
2. Treat Corellium as one option, not the only public iOS virtualization product.
3. Validate performance and instrumentation fidelity before adopting it for a full engagement.

## Pre-engagement checklist

**When to use:** Before the first dynamic test, confirm the environment will not silently invalidate results.

1. Confirm build toolchain: macOS, official Xcode, correct SDK for the target iOS version.
2. Confirm device trust state: computer trusted **and** development profile trusted **and** Developer Mode enabled (iOS 16+).
3. Confirm entitlements match the app's keychain-sharing claims.
4. Confirm jailbreak validity after every reboot; do not update firmware mid-engagement.
5. Confirm the target actually launches (detection bypass applied where required).
6. For simulator work, confirm you are reading the build-products `.app`, not the data container.
