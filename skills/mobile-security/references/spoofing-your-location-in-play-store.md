# Spoofing Your Location in Google Play Store

## Understanding Play Country Targeting

**When to use:** You need an app that is not available in your Play account's registered country, and you are evaluating whether country targeting — rather than attestation or device certification — is actually blocking the install.

Facts to keep straight:

| Condition | What determines it |
|---|---|
| Release country targeting (production/open/closed) | Registered country of the Play account, not GPS or physical location |
| Adding a new Play country profile | Current physical location + local payment method |
| Adding a new country to an existing profile | Play account payment profile (Google Payments), not exit IP |
| Install failure that looks like region block | May actually be Play Integrity / device certification |

**Note:** If your only goal is obtaining an APK for reversing, the alternative acquisition workflow in Android Applications Pentesting is usually simpler than fighting the storefront.

## Account and Profile Troubleshooting (non-rooted device)

**When to use:** The target app shows "not available in your country" on a device where the Play account may be registered in another country.

Preconditions: adb access to the device (USB debugging authorized), and a test Google account registered in the target country.

1. Use a test Google account registered in the target country. Changing only the exit IP does not override release targeting for an account registered elsewhere.
2. If you need to add a new country profile, you must be physically in that country and supply a payment method issued there. A VPN is not a substitute.
3. Clear Play-related cached state. Reset all three components, not just the Play Store:

```
adb shell am force-stop com.android.vending
adb shell pm clear com.android.vending
adb shell am force-stop com.google.android.gms
adb shell pm clear com.google.android.gms
adb shell am force-stop com.android.providers.downloads
adb shell pm clear com.android.providers.downloads
```

4. Reopen Play Store and inspect Settings → General → Account and device preferences → Country and profiles.
5. If the target country/profile is listed, select it and retry the install. Play profile changes can take up to 48 hours to fully propagate.
6. If the option is absent, verify the 90-day country-change cooldown and confirm the account is not in a Family group — both block switching.

## Developer-Authorized Internal Test Track (no country switch)

**When to use:** You have app-owner cooperation via Play Console and need to install a build in a country where the production app is withheld. This is the sanctioned path — no storefront spoofing required.

Preconditions: Play Console access for the app owner, internal testing enabled, and enrollment of your Google account as a tester.

1. Owner publishes a build to **Test and release → Testing → Internal testing**.
2. Owner adds your Google account on the **Testers** tab.
3. Owner shares the opt-in link once the release is published; you accept it on the device.
4. Install via the link. Internal testing is exempt from country targeting, so an enrolled tester can install even if the production app is unavailable in their registered Play country.

Scope limits:

- Enrolment grants access only to builds of that app. It grants nothing on unrelated third-party apps — the owner must enrol each tester.
- Play serves the highest eligible compatible versionCode. If you need to inspect one exact build, upload a compatible test build with a versionCode higher than production.
- For post-install APK extraction, use the workflow in Android Applications Pentesting.

## Emulator GPS Injection

**When to use:** The installed app performs its own GPS geofence check. This tests app-side geofencing only — it does not change Play release targeting. For a Play-enabled emulator, see AVD setup.

Preconditions: emulator running with console access enabled; adb on the host.

```
adb -e emu geo fix -3.7038 40.4168 # longitude latitude (Madrid)
```

## Physical-Device Mock Location Provider

**When to use:** The app reads location on a real device and you have no emulator. Root is not required.

Preconditions: Developer options enabled, a mock-location app installed and selected as the mock provider, and the app under test.

1. Enable **Developer options → Select mock location app** and choose your GPS spoofer.
2. From the shell, grant the mock-location app the permission:

```
adb shell appops set android:mock_location allow
```

3. Emit a fix from your spoofer, then install the target app and observe the geofence result.

## Google Play Services Fused Location Provider (FLP) Mock Mode

**When to use:** The app uses the Fused Location Provider API or geofencing rather than the platform `LocationManager` path.

Preconditions: a mock-location app with FLP mock support installed and selected as the mock provider.

1. Call `FusedLocationProviderClient.setMockMode(true)` **before** `setMockLocation(Location)`.
2. Feed fresh fixes with monotonically increasing timestamps — stale fixes are ignored by FLP.
3. On teardown, call `setMockMode(false)`.

Caveats: FLP mock mode is process-global and affects geofences and other processes on the device. Fixes delivered this way are still flagged as mock, so this does not defeat app-side mock detection.

## Bypassing App-Side Mock-Location Detection

**When to use:** The app detects lab GPS spoofing via `Location.isMock()` (API 31+) or the legacy `isFromMockProvider()`. Requires an authorized rooted lab device.

Preconditions: root, LSPosed or Frida available, target app identified.

Options:

| Approach | Notes |
|---|---|
| LSPosed module (e.g. HideMockLocation) | Module is archived; warns that scoping it to System Framework can trigger system_server soft-reboots |
| Frida hook | Scoped per-process, easy to re-enable for teardown |

Frida hook:

```javascript
Java.perform(function () {
  const L = Java.use('android.location.Location');
  try { L.isMock.implementation = function () { return false; }; } catch (e) {}
  try { L.isFromMockProvider.implementation = function () { return false; }; } catch (e) {}
});
```

Scope the hook to the target app process only — do not attach to the Play Store. Play release targeting is account-based and unaffected by a mock-location hook; the hook only neutralises the installed app's own mock-flag inspection.

## Failure Mode Triage

| Symptom | Likely cause | Action |
|---|---|---|
| VPN on, app still unavailable | Exit IP does not rewrite the Google Payments profile | Use an account registered in the target country, or the internal testing track |
| Clearing Play Store alone changes nothing | Stale Play services / Download Manager state | Clear `com.android.vending`, `com.google.android.gms`, `com.android.providers.downloads` |
| "Country and profiles" option missing | 90-day cooldown, or Family group membership | Check both before repeating cache resets |
| Profile visible but install still blocked | Change not propagated yet | Wait up to 48 hours, then retry |
| App installs but blocks content | Server-side geofence on GPS, IP, SIM MCC/MNC, phone number, locale, or KYC | App-side spoofing cannot fix this; requires backend engagement |
| Install fails with integrity/certification error | Play Integrity attestation, not region | Use Play Integrity attestation spoofing |
