# iOS Pentest Field Playbook — Basics

## Filesystem Layout on Device

**When to use:** You have shell access (jailbroken device, or a jailbreak-lite/dump environment) and need to know where app data, shared data, and logs live.

| Path | Contents | Operator note |
|---|---|---|
| `/Applications` | Native system apps (`/Applications/Calculator.app`) | Read-only reference |
| `/private/var/containers/Bundle/Application/` | App bundles for installed apps | Short form `/var/containers/...` appears in logs/tools |
| `/private/var/mobile/Containers/Data/Application/` | Per-app private data container | Primary target for secrets/caches/DBs |
| `/private/var/mobile/Containers/Shared/AppGroup/` | App Group shared container | Shared `UserDefaults`, SQLite, caches, exported files, token handoff artifacts |
| `/private/var/mobile/Containers/Data/PluginKitPlugin/` | Per-extension / PluginKit data | Check when testing share extensions, widgets, document pickers, imported media |
| `/System` | Core OS files and libraries | |
| `/Library` | System-wide resources and settings | |
| `/User` | User-specific data and settings | |
| `/Development` | Empty unless "Use for development" was pressed | Non-empty ⇒ dev/disclosure risk |
| `/dev` | Device files | |
| `/Core` | OS core dumps | |
| `/private/var/mobile/Library/Logs/CrashReporter/` | Crash logs per app | Leak hunting: symbolicated stack, file paths |
| `/var/jb` | Writable jailbreak bootstrap on rootless jailbreaks | Real path `/private/preboot/...`; tweaks/binaries/jailbreak artifacts live here |

**Actions**
1. Map installed apps to bundle IDs and data containers:
   ```
   ls /private/var/containers/Bundle/Application/
   ls /private/var/mobile/Containers/Data/Application/
   ```
2. Identify App Group containers and match them to entitlements:
   ```
   ls -la /private/var/mobile/Containers/Shared/AppGroup/
   ```
3. Pull crash logs for the target app:
   ```
   ls -la /private/var/mobile/Library/Logs/CrashReporter/
   ```

## SQLite Database Extraction

**When to use:** App stores tokens, sessions, PII, or cached secrets in local SQLite; you want a consistent offline copy.

**Actions**
1. Copy the **triplet** together — `.db`, `.db-shm`, `.db-wal`. Recent rows often exist only in the WAL; copying `.db` alone yields an incomplete/misleading snapshot.
2. Example:
   ```
   DB=/private/var/mobile/Containers/Data/Application/<UUID>/Documents/app.db
   mkdir -p /tmp/dump && cp "$DB" "$DB-shm" "$DB-wal" /tmp/dump/ 2>/dev/null
   ```
3. Inspect:
   ```
   sqlite3 /tmp/dump/app.db ".tables"
   sqlite3 /tmp/dump/app.db "select name from sqlite_master where type='table';"
   ```
4. Grep for high-value material:
   ```
   strings /tmp/dump/app.db* | rg -i 'token|secret|password|session|jwt|bearer|api[_-]?key'
   ```

## Sandbox and Privilege Separation

**When to use:** Deciding what an app can reach, and where sensitive state actually resides.

**Key facts**

- Apps run as the `mobile` user; critical system processes run as `root`.
- Sandbox = Trusted BSD MAC policy; apps cannot read/modify each other's data even with the same UID.
- Apps installed under `/private/var/mobile/Applications/{random ID}`; access to protected resources (SMS, calls) is limited and triggers a runtime permission prompt.
- Extensions and widgets are **separate sandboxes** with their own `Info.plist`, entitlements, and storage.

**Actions**
1. Do not assume all sensitive state lives in the main app sandbox. Inspect the shared App Group container and every `.appex` under `PlugIns/`.
2. Enumerate extensions on-device and from the IPA:
   ```
   find "$APP/PlugIns" -maxdepth 2 \( -name '*.appex' -o -name Info.plist \)
   ```
3. Cross-check entitlements for `com.apple.security.application-groups` and `keychain-access-groups` to confirm which extension shares data.

## Data Protection Classes

**When to use:** You need to know whether a file is readable while the device is locked, and whether the class is weaker than the team intended.

**How it works**

- Secure Enclave (SEP) holds a device-specific key derived from the device UID.
- Each file gets a unique 256-bit AES content key; the content key + class ID are encrypted with the class key and stored in file metadata.
- All classes except `NSFileProtectionNone` derive the key from device UID **and** the user passcode → data decryptable only on that device with that passcode.
- Since iOS 7 the default is `NSFileProtectionCompleteUntilFirstUserAuthentication`.

| Class | Availability |
|---|---|
| `NSFileProtectionComplete` | Only while device is unlocked |
| `NSFileProtectionCompleteUnlessOpen` | Accessible while locked if the file was opened while unlocked |
| `NSFileProtectionCompleteUntilFirstUserAuthentication` | Accessible after first unlock post-boot, stays accessible while locked |
| `NSFileProtectionNone` | Protected only by device UID — supports remote wipe |

**Actions**
1. Check the class of a file at runtime inside the app:
   ```
   let attrs = try FileManager.default.attributesOfItem(atPath: path)
   print(attrs[.protectionKey] ?? "no protection")
   ```
2. Override the app default for new files with entitlement `com.apple.developer.default-data-protection`, or per file with `NSFileProtectionKey`.
3. Bulk-inspect with FileDP (requires jailbroken device with Python):
   ```
   git clone https://github.com/abjurato/FileDp-Source
   cd FileDp-Source
   python filedp.py /path/to/check
   ```
4. Review **both** the private app container and every App Group shared container. Common finding: the main login DB is correctly protected while shared `UserDefaults`, exported documents, caches, or helper SQLite files sit at a weaker class.

## Keychain Storage Model

**When to use:** The app stores secrets you want to extract or to assess sharing risk.

**Key facts**

- Keychain is an encrypted container accessible only to the storing app or explicitly authorized targets.
- Encryption password is generated by iOS and encrypted with AES; key derivation uses PBKDF2 over the user passcode + a salt derived from the device UID (SEP-only).
- `securityd` mediates access based on entitlements `keychain-access-groups` and `application-identifier`.
- Items survive app uninstall → second-hand device owner can reinstall the app and hit the previous owner's items.

**Actions**
1. Review the whole app suite (extensions, widgets, companion targets) for a **shared keychain access group** — every entitled target can read/write those entries.
2. Prefer flagging weak accessibility classes over `kSecAttrAccessibleWhenPasscodeSetThisDeviceOnly` + restrictive access control.

**Accessibility attributes (`kSecAttrAccessible`)**

| Value | Behavior |
|---|---|
| `kSecAttrAccessibleAlways` | Accessible anytime, lock state irrelevant (deprecated behavior on modern OS) |
| `kSecAttrAccessibleAlwaysThisDeviceOnly` | Always accessible, excluded from backups |
| `kSecAttrAccessibleAfterFirstUnlock` | Accessible after first unlock post-restart |
| `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly` | Same, not transferable to a new device |
| `kSecAttrAccessibleWhenUnlocked` | Only while unlocked |
| `kSecAttrAccessibleWhenUnlockedThisDeviceOnly` | While unlocked, excluded from backups |
| `kSecAttrAccessibleWhenPasscodeSetThisDeviceOnly` | Requires a device passcode, excluded from backups |
| `kSecAttrSynchronizable` | Flag: syncs through iCloud Keychain to the user's other devices |

**Notes for review**

- `kSecAttrSynchronizable` on device-bound secrets, jailbreak-detection flags, or local database keys is a finding.
- Distinguish `userPresence` (biometric **or** passcode) from `biometryCurrentSet` (bound to currently enrolled biometrics; invalidated when the biometric set changes).
- High-water mark for high-value local secrets: `kSecAttrAccessibleWhenPasscodeSetThisDeviceOnly` plus a restrictive access-control flag.

**Keychain API surface to instrument/observe**

| Function | Purpose |
|---|---|
| `SecItemAdd` | Add a new item |
| `SecItemUpdate` | Update an existing item |
| `SecItemCopyMatching` | Retrieve an item |
| `SecItemDelete` | Remove an item |

**Preconditions / caveats**

- Brute-forcing the Keychain means either attacking the encrypted key directly or guessing the device passcode; SEP-enforced inter-attempt delay makes the latter impractical.
- Root on a jailbroken device does **not** decrypt Keychain secret values — the key still requires a SEP operation.
- On a custom boot with Secure Enclave disabled, protected Keychain operations may **fail** instead of revealing values. Treat such results as non-representative of normal Keychain, passcode, or biometric behavior; do not file conclusions from them.

## Keychain Hygiene Check (App-Side)

**When to use:** You have a test build / can hook app launch; verify the app clears leftover Keychain state on first install.

**Actions**
1. Hook or instrument the app's first-launch path and confirm Keychain purge runs before any protected read.
2. Reference implementation:
   ```
   let userDefaults = UserDefaults.standard

   if userDefaults.bool(forKey: "hasRunBefore") == false {
     // Remove Keychain items here

     // Update the flag indicator
     userDefaults.set(true, forKey: "hasRunBefore")
     userDefaults.synchronize() // Forces the app to update UserDefaults
   }
   ```
3. Confirm the flag is also cleared on logout, not only first launch.

## Permissions, Purpose Strings, and Capabilities

**When to use:** Building a capability map of the app before dynamic testing — tells you which prompts, IPC surfaces, and hardware features to exercise.

**Key facts**

- Sandboxing gives each app its own home directory; enforcement is via Trusted BSD MAC sandbox policy.
- Capabilities (e.g. Data Protection, Keychain Sharing) are applied at install time.
- Runtime access to protected resources requires explicit first-use consent, surfaced through purpose strings / usage descriptions.

**Actions — with source (Xcode)**
1. Open the project in Xcode.
2. Locate and open `Info.plist`.
3. Search keys prefixed with `Privacy -`; enable raw key/value view.

**Actions — IPA only**
1. Unzip the IPA.
2. Locate `Info.plist` under `Payload/<App>.app/`.
3. Convert to XML if needed for readability.

**Purpose string shape**
```
NSLocationWhenInUseUsageDescription
Your location is used to provide turn-by-turn directions to your destination.
```

## IPA Quick Triage

**When to use:** First 5 minutes of any iOS engagement; answers "what do I inspect next?".

**Precondition:** An `.ipa` file (App Store download, re-signed build, or internal build) on a macOS host with `plutil`, `codesign`, `security`.

**Actions**
1. Unpack and run the triage bundle:
   ```
   unzip -q app.ipa -d /tmp/app
   APP=$(find /tmp/app/Payload -maxdepth 1 -name '*.app' | head -n 1)
   plutil -p "$APP/Info.plist" | rg 'UsageDescription|NSAppTransportSecurity|CFBundleURLTypes|LSApplicationQueriesSchemes|UIRequiredDeviceCapabilities'
   codesign -d --entitlements :- "$APP" 2>/dev/null
   test -f "$APP/embedded.mobileprovision" && security cms -D -i "$APP/embedded.mobileprovision" | plutil -p -
   find "$APP/PlugIns" -maxdepth 2 \( -name '*.appex' -o -name Info.plist \) 2>/dev/null
   ```
2. Note the pivot points surfaced:
   - ATS exceptions via `NSAppTransportSecurity` → plaintext HTTP / custom TLS settings.
   - `CFBundleURLTypes` → custom URL scheme handlers.
   - `LSApplicationQueriesSchemes` → app-to-app IPC enumeration.
   - `PlugIns/*.appex` → extra sandboxed attack surface (widgets, share extensions).
   - `UIRequiredDeviceCapabilities` → hardware features to test (e.g. `nfc`, `armv7`).
3. Follow up on `CFBundleURLTypes`, Universal Links (`com.apple.developer.associated-domains`), and each extension.

**Example — device capability key**
```
UIRequiredDeviceCapabilities

armv7
```

## Entitlements Review

**When to use:** Before touching the binary — entitlements reveal the app's real privilege and trust boundaries.

**Key facts**

- Entitlements are key-value pairs granting operations beyond runtime checks.
- Reflected in the app's entitlements file or, for IPAs, the embedded provisioning profile.

**High-signal entitlements**

| Entitlement | Why it matters |
|---|---|
| `get-task-allow` | Debug/development build — enables debugger attach; notable if assessing a test build or a re-signed IPA |
| `com.apple.security.application-groups` | Shared file container across app/extension boundaries |
| `keychain-access-groups` | Cross-target Keychain sharing |
| `com.apple.developer.associated-domains` | Universal Links, web credentials, associated domain trust |
| Networking / VPN / extension entitlements | Privileged OS integration; larger attack surface than the UI suggests |

**Actions**
1. Dump from the IPA:
   ```
   codesign -d --entitlements :- "$APP" 2>/dev/null
   ```
2. If not present as a file, extract from the Mach-O load commands (search for `__TEXT,__entitlements` section).
3. Map each shared group/app-group to on-device containers:
   ```
   ls -la /private/var/mobile/Containers/Shared/AppGroup/
   ```
4. Flag any entitlement present in a production build that shouldn't be.
