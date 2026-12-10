# iOS UIActivity Sharing — Field Playbook

## Preconditions & Tooling

| Requirement | Detail | Check |
|---|---|---|
| Target artifact | Decrypted `.app` bundle (FairPlay stripped) | `ls -l Payload/*.app/` shows readable `Info.plist` and Mach-O |
| Static Mach-O tooling | `rabin2` (radare2) | `rabin2 -v` |
| Plist tooling | `plutil -p` (macOS) or `python3 -c "import plistlib"` | `plutil -p Info.plist` |
| Runtime instrumentation | Jailbroken device (rootless/rootful) or re-signed IPA with `FridaGadget`; `frida-server` matching device arch and iOS version | `frida-ps -Uai` lists the target bundle id |
| Host tooling | `frida` / `frida-trace` CLI 16.x+ | `frida --version` |
| Transfer channels | AirDrop peer, Mail account, Files app, Safari "Share to…", other installed apps | Confirm peer can send a file to the target |
| Fuzzing | `radamsa` or `afl-fuzz` corpus; a controlled copy of the app | `radamsa --version` |

Budget note: static plist/symbol triage first; only spin up the runtime hooks when the static pass shows an activity path actually exists.

---

## Locate activity-related entry points in the binary

**When to use:** Before runtime work, confirm the app actually uses `UIActivityViewController` and find the exact selector names and symbol offsets.

1. Extract the binary path and enumerate Objective-C metadata for activity-related selectors.

```
$ rabin2 -zq Telegram\ X.app/Telegram\ X | grep -i activityItems
0x1000df034 45 44 initWithActivityItems:applicationActivities:
```

2. Broaden the sweep to every activity-related selector so the hook list is complete.

```
$ rabin2 -zq Target.app/Target | grep -iE "activityItems|applicationActivities|excludedActivityTypes|UIActivity"
```

3. Search for `UIActivity` subclass symbols (custom activities usually ship as app-local classes implementing `activityType`, `activityTitle`, `activityImage`, `performActivity`).

```
$ rabin2 -zq Target.app/Target | grep -iE "UIActivity|performActivity|activityViewController|UIActivityItemSource"
```

4. Cross-check imported frameworks to confirm the activity view controller is present in the link graph.

```
$ rabin2 -l Target.app/Target | grep -i UIKit
$ rabin2 -i Target.app/Target | grep -i Activity
```

5. Record the concrete selectors for the report. Flag any app-local `UIActivity` subclass — custom activities are the primary place where developer-supplied code executes inside another app's process context.

---

## Review shared items, custom activities, and exclusions

**When to use:** Static assessment of *what* the app exposes to the share sheet and *which* destinations are blocked.

1. Enumerate every `activityItems` array construction site and the `applicationActivities` argument. The security-relevant properties are the nature of the data shared, the inclusion of custom activities, and the exclusion of certain activity types.
2. For each call site, classify the shared objects:

| Item class | Typical risk | Check |
|---|---|---|
| `NSString` / `NSURL` | Sensitive URL or token leak to third-party apps | Does the URL contain session tokens, deep links, internal identifiers? |
| `UIImage` | Screenshot or photo leak; EXIF metadata retained | `exiftool image.png` for GPS/owner metadata |
| `NSData` | Raw file export (documents, key material, DB) | `file` on the exported artifact |
| `NSItemProvider` / `NSItemProviderReading` | Lazy loading of content the user never sees | Does `loadDataRepresentation` perform a download or decrypt? |
| Custom `UIActivityItemSource` | Executes provider code on demand | What does it return for `activityViewController:itemProviderForActivityType:`? |

3. Confirm that `excludedActivityTypes` is used deliberately. An empty or absent exclusion list means the app's content is offered to every installed activity, including untrusted or MDM-installed ones.
4. Treat custom `UIActivity` subclasses as in-scope code. Verify each implements `prepareActivityItems`/`performActivity` with the same validation as the rest of the app, and that it does not persist the shared item to disk or logs.
5. If the app ships a `UIActivity` extension target, locate its `Info.plist` separately — extensions define their own `NSExtension` point identifier and activity type.

```
$ rabin2 -l Payload/*.app/PlugIns/*.appex | grep -i Activity
$ plutil -p Payload/*.app/PlugIns/*.appex/Info.plist | grep -i -A5 NSExtension
```

---

## Inspect declared and accepted data types

**When to use:** When the app appears to receive files (Open With…, AirDrop, document providers) and you need to know which types are owned, imported, or bound to the app.

1. Without source, read the deployed `Info.plist` for the legacy UTI keys.

```
$ plutil -p Payload/Target.app/Info.plist | grep -i -E "UTExportedTypeDeclarations|UTImportedTypeDeclarations|CFBundleDocumentTypes"
```

2. Interpret each key:

| Key | Meaning | Operator question |
|---|---|---|
| `UTExportedTypeDeclarations` | Types the app owns and defines | Does the declaration match the real file format the app writes? |
| `UTImportedTypeDeclarations` | Types owned elsewhere that the app understands | Is the imported type over-broad (e.g. `public.data`)? |
| `CFBundleDocumentTypes` | Types bound to the app's open/import behavior | Which `LSHandlerRank` is claimed — `Owner` beats `Alternate`? |
| `CFBundleURLTypes` | URL schemes the app claims | Any custom scheme with weak validation? |

3. Verify that exported declarations are accurate. A mismatch between declared conformance and actual file content causes the OS to route hostile files into the app's parser.
4. Newer source commonly uses the Uniform Type Identifiers framework and `UTType` APIs. Confirm at runtime that no undeclared type is accepted.

```
$ rabin2 -zq Payload/Target.app/Target | grep -iE "UTType|UniformTypeIdentifiers"
```

5. Verify the integrity of received data. An app that declares document types but performs no validation of magic bytes, size, or structure before parsing is the finding — record the parser reached and whether the parse happens before any trust decision.

---

## Capture shared items at runtime

**When to use:** To prove what data actually leaves the app when the user taps Share, including items not visible in the static pass.

1. Confirm the device connection and process list.

```
$ frida-ps -Uai | grep -i targetbundleid
```

2. Attach to the running app.

```
$ frida -U -f com.example.target -l capture-activities.js --no-pause
```

3. `capture-activities.js`:

```javascript
'use strict';

const send = (type, payload) => send({ type, payload });

function describe(item) {
  const out = { cls: item && item.constructor && item.constructor.name };
  try {
    if (item instanceof NSString) out.text = String(item);
    else if (item instanceof NSURL) out.url = String(item.absoluteString);
    else if (item instanceof NSData) { out.size = item.length; out.head = item.bytes().readByteArray(32); }
    else if (item instanceof UIImage) out.image = 'UIImage';
  } catch (e) { out.error = String(e); }
  return out;
}

const vc = ObjC.classes.UIActivityViewController;
if (vc) {
  const m = vc['- initWithActivityItems:applicationActivities:'];
  Interceptor.attach(m.implementation, {
    onEnter(args) {
      const items = ObjC.Object(args[3]);
      const acts = ObjC.Object(args[4]);
      const dump = [];
      if (items) for (let i = 0; i < items.count(); i++) dump.push(describe(items.objectAtIndex(i)));
      let custom = [];
      if (acts) for (let i = 0; i < acts.count(); i++) custom.push(String(acts.objectAtIndex(i)));
      send('activity-items', { count: items ? items.count() : 0, items: dump, customActivities: custom });
    }
  });
}
```

4. Drive the app's own Share flow (button, toolbar item, gesture) and read the `activity-items` messages.
5. Repeat for every share entry point in the app; each may pass a different item set.
6. Compare the captured set against the static inventory. Any item that appears at runtime but not in static analysis is a gap — usually an `NSItemProvider` lazily resolving to sensitive content.

---

## Intercept excluded activity types

**When to use:** To confirm which destinations the app blocks, and to determine whether a malicious custom activity can still receive the data.

1. Hook the property getter in the same session.

```javascript
const cls = ObjC.classes.UIActivityViewController;
if (cls) {
  const g = cls['- excludedActivityTypes'];
  if (g) Interceptor.attach(g.implementation, {
    onEnter(args) { this.self = args[0]; },
    onLeave(retval) {
      const arr = ObjC.Object(retval);
      const names = [];
      if (arr) for (let i = 0; i < arr.count(); i++) names.push(String(arr.objectAtIndex(i)));
      send('excluded-activity-types', { excluded: names });
    }
  });
}
```

2. Also hook the setter to capture the configuration point.

```
$ frida-trace -U -f com.example.target -e "*[UIActivityViewController setExcludedActivityTypes:]"
```

3. Read the value: an empty array means no destination is excluded. A list containing only benign types (e.g. `UIActivityTypeAssignToContact`) leaves social, messaging, and cloud-storage activities enabled.
4. Verify the app's own custom activity type is not excluded, and that third-party apps cannot register a conflicting `activityType` string that the app would mistake for its own.
5. Cross-check that excluded types are enforced on the share sheet, not merely filtered in code — a share extension can bypass app-side filtering.

---

## Test the receive path (Open With…, AirDrop, Mail)

**When to use:** When the app declares document types or URL schemes, to observe how it handles externally supplied data.

1. Share a file with the app from another source (e.g., AirDrop, email) that prompts the "Open with…" dialogue. Confirm the target app appears in the list for the intended type, and that it does **not** appear for types it should not accept.
2. Enumerate the entry points found during static analysis and hook the primary one.

```
$ frida-trace -U -f com.example.target -e "*[UIApplicationDelegate application:openURL:options:]*" -e "*[UIApplicationDelegate application:openURL:sourceApplication:annotation:]*"
```

3. `capture-open.js`:

```javascript
const cls = ObjC.classes.UIApplication;
if (cls) {
  const m = cls['- openURL:options:'];
  if (m) Interceptor.attach(m.implementation, {
    onEnter(args) {
      const url = ObjC.Object(args[2]);
      const opts = ObjC.Object(args[3]);
      const keys = [];
      if (opts) for (let i = 0; i < opts.allKeys().count(); i++) {
        const k = String(opts.allKeys().objectAtIndex(i));
        keys.push(k + '=' + String(opts.objectForKey(k)));
      }
      send('open-url', { url: url ? String(url.absoluteString) : null, options: keys });
    }
  });
}
```

4. Repeat for `application:openURL:sourceApplication:annotation:` and for the document-open / `UIPrintInteractionController`-style and QuickLook/`UIDocumentInteractionController` paths, plus `application:continueUserActivity:restorationHandler:` for Handoff payloads.
5. Record the source application identity where the delegate exposes it, and whether the app validates it. Any app that trusts `sourceApplication` or the URL scheme content without re-validation is a finding.
6. Test the "Open With" path with a file whose extension matches the declared type but whose contents are unrelated — the app must reject it before parsing.

---

## Malformed input and fuzzing

**When to use:** After the receive path is confirmed to exist, to test robustness of the parser behind the declared document types.

1. Build a minimal seed set of the file types the app claims to open.

```
$ mkdir -p seeds && cp sample.doc seeds/ && cp sample.pdf seeds/
```

2. Generate mutations with `radamsa`.

```
$ radamsa --count 200 --seed 42 -o fuzz/ seeds/*
$ for f in fuzz/*; do printf '%s ' "$f"; file -b "$f"; done | head -50
```

3. Deliver each artifact through the real channel (AirDrop / Files / "Open with…"), one at a time, and monitor the target for crashes and hangs.

```
$ frida -U -f com.example.target -l watch-crash.js
```

4. `watch-crash.js`:

```javascript
const orig = ObjC.Object.prototype.terminateWithSuccess;
Interceptor.attach(ObjC.classes.NSException['+ raise:format:arguments:'].implementation, {
  onEnter(args) {
    send('exception', { name: String(ObjC.Object(args[2])) });
  }
});
```

5. Record the parser reached, the crashing input, and whether the failure is a clean rejection (desired) or a crash/hang/partial state write (finding).
6. Also fuzz the "shared with app" direction: an exported type the app owns can be handed back to it by another app, so run the same corpus through the share sheet.

---

## Findings triage table

| Area | Finding condition | Severity driver |
|---|---|---|
| Shared items | Sensitive tokens, documents, or screenshots passed to the share sheet | Data class, whether over an authenticated session |
| Custom activities | App-local `UIActivity` subclass with weak validation or on-disk persistence of the shared item | Code executed in another app's context |
| Exclusions | `excludedActivityTypes` empty or covering only benign types | Exposure of all installed activities |
| Item providers | `NSItemProvider` resolves content the user never sees | Invisible data egress |
| Exported UTIs | Declared type does not match real file format | Hostile file routed into app parser |
| Imported UTIs | Over-broad declaration (e.g. `public.data`) | App claims files it cannot validate |
| Document types | `LSHandlerRank` `Owner` claimed for a third-party format | Rival apps' files silently imported |
| Receive path | `application:openURL:options:` handled without validating source or content | Scheme hijack, arbitrary path read |
| Receive path | No integrity check before parsing | Parser confusion, memory corruption |
| Fuzzing | Crash or hang on malformed file | Availability, memory safety |
