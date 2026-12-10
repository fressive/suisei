# iOS App Extensions — Field Playbook

## Scope and Threat Model

App extensions run as separate processes embedded in host apps (share sheet, custom keyboards, widgets, Today extensions, iMessage). They receive attacker-controllable data from other apps through the system, and exchange data with their containing app over IPC and shared containers. The extension binary is therefore a first-class audit target even when the containing app passes review.

## Finding Extensions

**When to use:** Before any dynamic work — you must know which extensions exist, which extension point they implement, and what data they accept.

1. Enumerate extension bundles from the installed `.app` (device or local build):

```bash
find /var/containers/Bundle/Application -name '*.appex' -maxdepth 6 2>/dev/null
```

2. On a jailbroken device, list all installed extensions and their owning apps:

```bash
ls -1 /var/containers/Bundle/Application/*/*.app/PlugIns/*.appex
```

3. Grep the bundle for extension point identifiers (works without source code):

```bash
grep -r "NSExtensionPointIdentifier" /var/containers/Bundle/Application/ 2>/dev/null
```

4. With SSH access to the device, or on a decrypted dump of the app, list the plists that carry the identifiers:

```bash
grep -r -l "NSExtensionPointIdentifier" ./Payload/*.app 2>/dev/null
```

5. In source code, search for `NSExtensionPointIdentifier` in the Xcode project; each match maps to one extension target.

6. Record for each `.appex`: bundle identifier, `NSExtensionPointIdentifier`, minimum iOS version, and whether the containing app declares `RequestsOpenAccess`.

Common identifiers: `com.apple.share-services`, `com.apple.keyboard-service`, `com.apple.widgetkit-extension`, `com.apple.today-widget`, `com.apple.messages`.

## Reading Activation Rules

**When to use:** After enumeration — the activation rule tells you what a host app can trigger the extension with, and therefore what payload to deliver.

1. Dump the extension's `Info.plist`:

```bash
plutil -p Payload/MyApp.app/PlugIns/MyExtension.appex/Info.plist | grep -A5 NSExtensionActivationRule
```

2. On device (jailbroken):

```bash
plutil -p /var/containers/Bundle/Application/*/MyApp.app/PlugIns/*.appex/Info.plist
```

3. Interpret:
   - `NSExtensionActivationSupportsText` / `SupportsWebURLWithMaxCount` / `SupportsMovieWithMaxCount` / `SupportsImageWithMaxCount` — content types the extension will be offered for.
   - `NSExtensionActivationSupportsFileWithMaxCount` — file-based sharing (path traversal / arbitrary file read surface).
   - `NSExtensionActivationSupportsWebPageWithMaxCount` — JavaScript injection surface via `NSItemProvider` property list.
   - `NSExtensionActivationSupportsTextWithMaxCount` — plain string payload surface.
4. A missing `NSExtensionActivationRule` means the extension activates for everything — treat as maximum exposure.

## Shared Container and IPC Surface

**When to use:** When testing data flow between a containing app and its extension, or when hunting for a path from extension to app (privilege boundary crossing).

1. Confirm the app group in both `Info.plist` files:

```bash
plutil -p Payload/MyApp.app/Info.plist | grep -A3 "com.apple.security.application-groups"
plutil -p Payload/MyApp.app/PlugIns/MyExtension.appex/Info.plist | grep -A3 "com.apple.security.application-groups"
```

2. Locate the shared container on device (jailbroken, `group.<groupid>` under the app group container):

```bash
ls -la /var/mobile/Containers/Shared/AppGroup/*/
```

3. Look for the group container inside the containing app sandbox via the `group.` prefix:

```bash
find /var/mobile/Containers/Data/Application -type d -name "group.*" 2>/dev/null
```

4. Test file-permission boundaries between the two processes:
   - Confirm both the app and the extension can read/write the same files (expected for app groups).
   - Confirm files outside the group container are NOT reachable via the group URL (path traversal in the group-relative path is a finding).
5. Check for over-permissive group files left world-readable:

```bash
find /var/mobile/Containers/Shared/AppGroup/*/ -perm -o+r -o+w 2>/dev/null
```

6. `UserDefaults(suiteName:)` (`NSUserDefaults` in Objective-C) with the app group suite name is the shared-preferences channel; confirm both sides use the identical suite name string.
7. Background `URLSession` transfers started from an extension require a shared container configured on the session (`sharedContainerIdentifier`) — verify the attribute is set, or the transfer silently fails to hand back the file.

## Input Inspection (Dynamic)

**When to use:** When you need to see exactly what a host app passes to the extension, including origins and data types.

1. Hook `NSExtensionContext` `inputItems` to log the shared items, their `NSItemProvider` types, and the source app:

```javascript
'use strict';
if (ObjC.available) {
  const NSExtensionContext = ObjC.classes.NSExtensionContext;
  if (NSExtensionContext) {
    const inputItems = NSExtensionContext['- inputItems'];
    Interceptor.attach(inputItems, {
      onEnter(args) {
        const ctx = new ObjC.Object(args[0]);
        const items = ctx.inputItems();
        for (let i = 0; i < items.count(); i++) {
          const item = items.objectAtIndex(i);
          const providers = item.attachments();
          for (let j = 0; j < providers.count(); j++) {
            const p = providers.objectAtIndex(j);
            console.log('[inputItem] type=' + p.registeredTypeIdentifiers());
          }
        }
      }
    });
  }
}
```

2. Load with frida against the extension process (name it explicitly — extensions have their own process):

```bash
frida -U -f com.example.app.MyExtension -l inspect-input.js --no-pause
```

3. To trace which extension handles a given action, list extension processes and watch XPC connections:

```bash
frida-trace -U -f com.example.app -e 'ObjC.classes.NSXPCConnection'
```

```bash
frida-trace -U -f com.example.app -m '*[NSXPCConnection*]' -m '*[NSExtensionContext*]'
```

4. Confirm the host app side by hooking the containing app's `openURL:`/`_openURL:` or share-invocation path to see what is forwarded.

## Malicious Host-App Simulation

**When to use:** When you own a host app (or a test build) and need to exercise the extension with attacker-controlled content.

1. Build a minimal host app whose only extension-sharing code hands a payload to the share sheet.
2. Deliver the payload via `UIActivityViewController` with an `NSItemProvider` carrying the type your target's activation rule accepts.
3. Deliver a file URL payload when `NSExtensionActivationSupportsFileWithMaxCount` is set:

```swift
let provider = NSItemProvider(contentsOf: URL(fileURLWithPath: "/tmp/payload.txt"))
provider.suggestedName = "payload.txt"
```

4. Deliver a `javascript` / `com.apple.property-list` payload when web-page sharing is accepted.
5. Observe the extension's handling of malformed input: oversized text, truncated files, unexpected property-list keys, unicode/encoding edge cases.

## Keyboard Extensions (Full-Access Abuse)

**When to use:** Only for apps that implement a custom keyboard and request open access.

1. Precondition: the containing app must set `RequestsOpenAccess = YES` in the keyboard's `Info.plist` and the user must grant "Allow Full Access" in Settings → General → Keyboard → Keyboards.
2. Determine whether the keyboard can send network traffic. With full access granted, a keyboard has network access; without it, the network is blocked by the system.
3. Determine whether the keyboard can access shared containers. Apple restricts shared container access to the containing app unless the keyboard has its own app group entitlement.
4. Check whether the keyboard persists what it learns (keystrokes) and whether it transmits it — hook outbound networking:

```bash
frida-trace -U -f com.example.app.keyboard -m '*[NSURLSession*]' -m '*[CFNetwork*]'
```

5. Test the "secure text entry" path: when a host app marks a field as secure, the system blocks third-party keyboards — verify the keyboard actually cannot read those fields, and that it cannot infer them via auxiliary means (accessibility, screenshot of key events).
6. Confirm the keyboard extension does not misuse `UITextDocumentProxy` to harvest credentials from other apps.

## Today / Legacy Widget Extensions

**When to use:** When the app ships a legacy Today widget (pre-WidgetKit) — behavior differs from modern extensions.

1. Identify legacy Today extensions by `NSExtensionPointIdentifier` of `com.apple.today-widget` or a Today widget's `NSExtensionAttributes` `NSExtensionActivationRule`.
2. Legacy Today widgets can request that the system open their containing app through the extension context. Test that path explicitly:

```javascript
'use strict';
if (ObjC.available) {
  const ctx = ObjC.classes.NSExtensionContext;
  if (ctx) {
    Interceptor.attach(ctx['- openURL:forCompletionHandler:'], {
      onEnter(args) {
        console.log('[today openURL] ' + new ObjC.Object(args[2]).absoluteString().toString());
      }
    });
  }
}
```

```bash
frida -U -f com.example.app -l today-openurl.js --no-pause
```

3. Verify the URL the widget opens is validated server-side; an arbitrary-URL open that reaches a privileged handler is a finding.
4. Do not assume this openURL capability applies to modern WidgetKit, share, or keyboard extensions — verify per extension point.

## Extension Sandbox and API Restrictions

**When to use:** When auditing whether an extension performs work it should not be able to (long-running tasks, camera/mic, HealthKit).

1. Expected restrictions for a standard extension:
   - No long-running background tasks.
   - No camera or microphone access (iMessage extensions are the documented exception).
   - HealthKit APIs are unavailable to extensions.
2. Probe from inside the extension process at runtime:

```bash
frida -U -f com.example.app.MyExtension -e 'console.log(ObjC.classes.NSHealthStore ? "HealthStore present" : "no HealthStore")'
```

3. Attempt to enumerate classes normally unavailable to extensions to detect a privileged or misconfigured build.
4. Extensions and containing apps communicate via inter-process communication (XPC), not direct in-process calls — confirm no code path assumes direct access.

## Extension-Triggered Deep Link / Handler Review

**When to use:** When the containing app exposes URL schemes or universal links reachable from the extension context.

1. Enumerate the containing app's URL schemes:

```bash
plutil -p Payload/MyApp.app/Info.plist | grep -A15 CFBundleURLTypes
```

2. Test handling of unexpected scheme/host/path combinations, and parameter injection:

```bash
xcrun simctl openurl booted "myapp://host/path?param=%00"
```

3. Verify that data returned from an extension (via shared container, `openURL`, or `NSUserActivity`) is re-validated by the containing app before being trusted.

## Hardening Checklist

| Area | Expected control | Failing signal |
|---|---|---|
| Activation rules | Narrow `NSExtensionActivationRule` | Extension activates for all content types |
| Shared container | Only intended files, no world-writable perms | Files readable/writable by other apps |
| Group entitlements | Extension has its own group only if required | Extension granted access to unrelated groups |
| Keyboard | No network without full access; no keystroke harvesting | Outbound traffic while "full access" denied |
| Today widget | `openURL` targets validated | Arbitrary URL opened into privileged handler |
| IPC | Extension context input validated before use | Unsanitized `inputItems` consumed by app |
| API usage | No camera/mic/HealthKit/long-running tasks | Privileged APIs reachable in extension process |
| Background transfer | `sharedContainerIdentifier` set on session | Transfers silently dropped or written outside group |

## Reporting Notes

- State the extension point and bundle identifier for every finding; behavior differs per extension point.
- Record the activation rule that made the payload reachable.
- Distinguish "extension accepted the payload" from "the containing app mishandled it" — assign the finding to the correct boundary.
- Note device OS version and full-access / permission state for keyboard findings.
- Provide the exact `Info.plist` key or entitlement that governs the behavior so it can be remediated precisely.
