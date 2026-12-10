# iOS Entitlement & Provisioning Profile Extraction — Field Playbook

## Scope

Recover the effective entitlement set and provisioning profile from an IPA, an installed app bundle, or a live jailbroken device. Effective entitlements live in the Mach-O code signature blob; the provisioning profile lives in `embedded.mobileprovision`. The two are related but **not guaranteed to match** — always report both separately.

**Global preconditions**

| Technique | Requirement | Fails without |
|---|---|---|
| Code-signature read | macOS host with Xcode Command Line Tools (`xcode-select -p` returns a path) | Linux/Windows hosts — use `ldid`, `lief`, or `zsign` instead |
| Provisioning profile decode | macOS host (`security cms`) | Linux — use `openssl smime -verify -inform DER -noverify` |
| Local carving (`binwalk`, `r2`, `rabin2`) | Any host with the tools installed | — |
| On-device carving | Jailbroken device with SSH/SFTP access to the app container | Non-jailbroken device — no readable app container |

---

## Technique: Read Effective Entitlements from the Code Signature

**When to use:** You have the `.app` bundle or IPA extracted locally and need the entitlements Apple actually enforced at install time. This is the authoritative source.

1. Confirm the code-signing tooling exists.

   ```
   codesign --help >/dev/null 2>&1 && echo "codesign present"
   ```

2. Dump the embedded entitlement plist to stdout. Redirect stderr, because `codesign` writes its metadata banner there and exits non-zero on some bundles.

   ```
   codesign -d --entitlements :- "Payload/Target.app" 2>/dev/null
   ```

3. If you have the Mach-O executable rather than the bundle, point at the binary directly.

   ```
   codesign -d --entitlements :- "Payload/Target.app/Target" 2>/dev/null
   ```

4. If the command errors or returns an empty plist, the signature is missing, malformed, or the binary is encrypted with an undecrypted FairPlay blob. Confirm with:

   ```
   codesign -dvvv "Payload/Target.app" 2>&1
   ```

5. Non-macOS fallback — read the `LC_CODE_SIGNATURE` blob and parse the entitlements plist:

   ```
   ldid -e "Payload/Target.app/Target"
   ```

   ```
   python3 -c "import lief,sys; b=lief.MachO.parse(sys.argv[1]); print(b.get_signature().content_info)" "Payload/Target.app/Target"
   ```

6. Save the plist and normalize it for comparison across builds.

   ```
   codesign -d --entitlements :- "Payload/Target.app" 2>/dev/null > entitlements.plist
   plutil -p entitlements.plist
   ```

**Preconditions & notes:** Requires macOS for `codesign`. The plist is XML; binary plists are also emitted — `plutil -convert xml1 -o - entitlements.plist` normalizes them. A `get-task-allow` key set to `true` indicates a development-signed build and an attachable debugger path.

---

## Technique: Extract the Provisioning Profile

**When to use:** You need the team ID, App ID, expiration, and the profile's *permitted* entitlement allowlist — especially to test whether the app ships capabilities beyond what the profile justifies.

1. Decode the CMS-signed profile to plain XML.

   ```
   security cms -D -i "Payload/Target.app/embedded.mobileprovision"
   ```

2. Store and read the key fields.

   ```
   security cms -D -i "Payload/Target.app/embedded.mobileprovision" > profile.plist
   plutil -p profile.plist
   ```

3. On a non-macOS host, decode the DER blob with OpenSSL instead.

   ```
   openssl smime -verify -inform DER -in "Payload/Target.app/embedded.mobileprovision" -noverify 2>/dev/null > profile.plist
   ```

4. Pull the fields that matter for testing: `TeamIdentifier`, `AppIDName`, `ExpirationDate`, `ProvisionedDevices`, `Entitlements`, `application-identifier`, `get-task-allow`, `keychain-access-groups`, `aps-environment`.

   ```
   plutil -extract Entitlements xml1 -o - profile.plist
   ```

   ```
   plutil -extract ExpirationDate xml1 -o - profile.plist
   ```

5. Devices listed under `ProvisionedDevices` mean the build is ad-hoc/enterprise distributed — the app may be installable on devices outside the App Store.

**Preconditions & notes:** The profile only exists if the app was signed with an embedded profile (App Store, ad-hoc, or enterprise). Profiles issued via Apple's newer "managed" distribution may not embed one. `security cms` is macOS-only.

---

## Technique: Carve the Entitlement Plist from the Binary

**When to use:** The signature is unavailable, stripped, or the app is FairPlay-encrypted and you have not yet decrypted it. Entropy-independent plist text still exists in the binary.

1. Extract all XML documents with Binwalk and note the offsets.

   ```
   binwalk -e -y=xml ./Target
   ```

   ```
   binwalk -e -y=xml ./Target --dd="xml:.*"
   ```

2. Enumerate every `PropertyList` string with radare2 in quiet, non-interactive mode.

   ```
   r2 -qc 'izz~PropertyList' ./Target
   ```

3. Dump the plist at a chosen offset.

   ```
   r2 -qc 's 0x15d2a4; px 4096' ./Target
   ```

   ```
   r2 -qc 's 0x15d2a4; p8 4096 @ 0x15d2a4' ./Target
   ```

4. Or use rabin2 to list strings with offsets, then carve the same way.

   ```
   rabin2 -zz ./Target | grep PropertyList
   ```

5. Read the carved region directly with dd.

   ```
   dd if=./Target bs=1 skip=1430180 count=8192 of=carved.plist
   plutil -p carved.plist 2>/dev/null || xxd carved.plist | head -40
   ```

6. Sanity-check the candidate: a real entitlement plist starts with the XML plist header and contains `Entitlements` as its root dictionary key. Confirm before trusting it.

**Preconditions & notes:** `binwalk`, `radare2`, `rabin2` must be installed. Multiple `PropertyList` hits are normal — the *first* one is typically the entitlement plist; later ones are often `Info.plist` copies, localization bundles, or third-party SDK resources. Never assume offset order identifies the entitlement; validate the root key.

---

## Technique: On-Device Carving via SSH

**When to use:** The app is installed on a jailbroken device and you cannot obtain the signed binary locally. Works even on FairPlay-encrypted binaries.

1. Locate the app container on the device.

   ```
   ls /var/containers/Bundle/Application/
   ```

2. Resolve the bundle path from the installed app's metadata.

   ```
   ls /var/containers/Bundle/Application/*/Target.app
   ```

3. Grep the binary as ASCII text. `-a` forces text mode; `-A` prints following lines.

   ```
   grep -a -A 5 'PropertyList' /var/containers/Bundle/Application/*/Target.app/Target
   ```

4. Tune the trailing context to capture the whole plist body.

   ```
   grep -a -A 200 'PropertyList' /var/containers/Bundle/Application/*/Target.app/Target
   ```

5. Better: pull the binary off the device first, then carve it locally with the techniques above.

   ```
   scp root@<device-ip>:/var/containers/Bundle/Application/*/Target.app/Target ./Target
   ```

6. If the device permits, dump the profile directly.

   ```
   cat /var/containers/Bundle/Application/*/Target.app/embedded.mobileprovision > profile.mobileprovision
   ```

**Preconditions & notes:** Requires jailbreak, an SSH client/server with access, and filesystem permissions sufficient to read the app container. On iOS 16+ with the checkra1n/palera1n family of jailbreaks, the container path and root privileges differ — verify read access before relying on the glob.

---

## Technique: Decrypt the App for Full Analysis

**When to use:** All extraction methods fail because the Mach-O is FairPlay-encrypted and the tools you need (disassembly, runtime instrumentation) require plaintext.

1. Prefer a dump tool that matches the device and iOS version.

   ```
   frida-ios-dump -H <device-ip> -U -f com.target.app
   ```

2. For older iOS versions, use Clutch or a compatible fork.

   ```
   clutch <decrypted-app-directory>
   ```

3. Verify the dump is unencrypted before proceeding.

   ```
   otool -l ./Target | grep -A 4 LC_ENCRYPTION_INFO
   ```

   A `cryptid` of `1` means still encrypted; `0` means decrypted.

4. Re-run the code-signature extraction on the decrypted output — the entitlements plist is then cleanly readable.

**Preconditions & notes:** Decryption tools are iOS-version-specific and break on new releases. Always confirm `cryptid 0` before using the dump; a partially decrypted binary yields garbage plists. A decrypted binary is also the prerequisite for attaching a debugger or Frida when `get-task-allow` is present.

---

## Technique: Interpret Entitlement Findings

**When to use:** You have both the effective entitlements and the profile allowlist and need to decide which gaps are testable.

1. Diff the two plists.

   ```
   plutil -convert xml1 -o - entitlements.plist > ent.xml
   plutil -extract Entitlements xml1 -o - profile.plist > perm.xml
   diff <(plutil -p ent.xml) <(plutil -p perm.xml)
   ```

2. Rank the entitlements that create attacker-relevant primitives.

   | Entitlement | What it unlocks | Test angle |
   |---|---|---|
   | `get-task-allow` | Debugger attach, task_for_pid | Runtime instrumentation, dylib injection |
   | `keychain-access-groups` | Keychain items shared beyond the app | Cross-app data access |
   | `application-identifier` / `team-identifier` | Signing identity | Cross-app impersonation checks |
   | `com.apple.developer.associated-domains` | Universal link hosts | Domain takeover / link routing |
   | `aps-environment` | Push notifications | Registration token theft |
   | `com.apple.developer.networking.wifi-info` | Wi-Fi/SSID access | Location inference |
   | `com.apple.developer.healthkit` / health records | Health data | Authorization bypass |
   | `com.apple.developer.homekit` | Home accessories | Local-network control |
   | `com.apple.developer.siri` | Siri intents | Voice-command abuse |

3. Check for entitlements present in the binary but absent from the profile — an over-privileged or tampered build.

4. Check the reverse case: a profile that permits more than the binary requests, which usually indicates a shared distribution profile.

**Preconditions & notes:** Interpretation depends on the app's declared capabilities and the iOS version's entitlement enforcement. Entitlements unenforced on the target iOS version are noise; confirm enforcement before treating a finding as valid.

---

## Quick Reference

| Goal | Command |
|---|---|
| Effective entitlements (macOS) | `codesign -d --entitlements :- "Payload/Target.app" 2>/dev/null` |
| Effective entitlements (Linux) | `ldid -e "Payload/Target.app/Target"` |
| Provisioning profile (macOS) | `security cms -D -i "Payload/Target.app/embedded.mobileprovision"` |
| Provisioning profile (Linux) | `openssl smime -verify -inform DER -in "Payload/Target.app/embedded.mobileprovision" -noverify` |
| Locate plists in binary | `binwalk -e -y=xml ./Target` |
| Locate plists in binary | `r2 -qc 'izz~PropertyList' ./Target` |
| Locate plists in binary | `rabin2 -zz ./Target \| grep PropertyList` |
| On-device carve | `grep -a -A 5 'PropertyList' /var/containers/Bundle/Application/*/Target.app/Target` |
| Decrypt app | `frida-ios-dump -H <device-ip> -U -f com.target.app` |
| Confirm decryption | `otool -l ./Target \| grep -A 4 LC_ENCRYPTION_INFO` |
