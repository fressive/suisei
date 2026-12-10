# iOS Serialisation and Encoding — Field Playbook

Scope: iOS/iPadOS apps. Objective-C (`NSCoding`, `NSKeyedArchiver`) and Swift (`Codable`, JSON/XML) serialization surfaces. Use after a static target map and at least one instrumented device/simulator session are available.

## 1. Map the Serialisation Surface

**When to use:** first action on any target; determines which of techniques 2–7 apply.

| Action | Command |
|---|---|
| Enumerate app bundle + containers on device | `frida-ps -Ua` ; `ls /var/mobile/Containers/Data/Application/*/<bundle-id>/` (requires jailbreak or `frida-server` + `run-as` on dev-signed builds) |
| Dump class metadata for `NSCoding` conformers | `otool -ov /var/containers/Bundle/Application/*/<App>.app/<App> \| grep -A5 'NSCoding'` |
| List ObjC classes / selectors | `class-dump -H <App>.app/<App>` then `grep -iE 'NSCoding|NSSecureCoding|KeyedArchiver|Codable' dumped.h` |
| Grep binary for legacy archiver usage | `strings -a <App>.app/<App> \| grep -iE 'archiveRootObject|unarchiveObjectWithFile|archivedDataWithRootObject'` |
| Find plist/JSON/XML handling in binary | `strings -a <App>.app/<App> \| grep -iE '\.plist|PropertyListSerialization|JSONSerialization|XMLParser'` |
| Dynamic: observe archive/unarchive calls | `frida -U -f <bundle-id> -l trace-archive.js --no-pause` |

Record per class: encoding mechanism, storage location of the resulting file, and whether the data is attacker-reachable (IPC, pasteboard, URL scheme, shared container, `NSUserDefaults`, `Documents/`).

## 2. Audit NSCoding / NSSecureCoding Conformance

**When to use:** target stores state in keyed archives, resumes state between launches, or accepts archives from another process (app extensions, `NSKeyedUnarchiver` on IPC payloads).

Preconditions: `NSCoding` requires the class to inherit `NSObject` or be `@objc`; `NSSecureCoding` only protects when `supportsSecureCoding` returns `true` **and** the caller uses the class-scoped decode API.

1. Locate every class conforming to `NSCoding`/`NSSecureCoding` (technique 1).
2. Confirm the conformance pattern in source (decompiled Objective-C or Swift interface):

```objc
static BOOL supportsSecureCoding {
    return YES;
}
```

3. Confirm the caller uses the class-scoped decoder instead of the legacy generic one:

```objc
MyClass *obj = [decoder decodeObjectOfClass:[MyClass class] forKey:@"myKey"];
```

4. Flag as vulnerable any class where `supportsSecureCoding` is absent/false, or where the decode call is `decodeObjectForKey:` (untyped) — object substitution becomes reachable.
5. Flag as partially-mitigated any `NSSecureCoding` archive that is still stored unencrypted on disk (integrity/confidentiality are separate controls; see technique 6).
6. Verify decode paths that accept `Data` from outside the sandbox: extension containers, `NSUserDefaults` values, `UIPasteboard`, `NSFileCoordinator` group containers.

Report fields: class name, storage path, attacker-controlled input path, secure-coding status, decode API used.

## 3. Confirm the Archive Format on Disk

**When to use:** you have located a `.plist`/archive artifact in the app container or shared group container.

1. List candidate artifacts:

```bash
find /var/mobile/Containers/Data/Application -iname '*.plist' -o -iname '*.archive' -o -iname '*.dat' 2>/dev/null
```

2. Inspect header to identify keyed archive (`bplist00` + `$archiver`/`$objects` keys):

```bash
plutil -convert xml1 -o - <artifact>
```

3. Grep for `NSSecureCoding` / class-name strings that reveal the archived type set:

```bash
plutil -p <artifact> | grep -iE '\$class|\$objects|NS\.'```

4. If the archive is unencrypted plaintext keyed-archive data, note the exposed field names and values — these become the reconnaissance list for technique 4 and 5.

## 4. Test Object Substitution in Keyed Archives

**When to use:** technique 2 flagged a class with secure coding disabled, or a decode call using an untyped `decodeObject(forKey:)`.

Preconditions: writable artifact path (app container under a debuggable build, jailbroken device, or a test harness that re-uses the app's own decoder), and knowledge of the archived class names from technique 3.

1. Model the substitution: craft an archive in which the `$class` reference for a trusted key points at a different class present in the same runtime (e.g. a class whose `init?(coder:)` has side effects — network, file write, `performSelector`).
2. Prefer reproducing inside the app's own decode path: instrument the decoder rather than guessing byte offsets.

```javascript
// hook-archive.js — log decode sites and their inputs
var NSKeyedUnarchiver = ObjC.classes.NSKeyedUnarchiver;
Interceptor.attach(NSKeyedUnarchiver['- decodeObjectForKey:'].implementation, {
  onEnter: function (args) {
    console.log('[decode] key=' + ObjC.classes.NSCoder ? '' : '');
  }
});
```

3. Instrument the actual instance method under test, e.g. `-initWithCoder:` on the target class, to capture the decoded object graph and confirm which class was instantiated for a given key.
4. Success criteria: an unexpected class is instantiated, or a side effect (file write, request, `NSTask`/URL open) fires during unarchiving of the crafted payload.
5. Record the crafted archive bytes (hex/base64) and the exact class pair used — that is the reusable test case, not a generic claim.

## 5. Audit Codable / JSON Handling

**When to use:** Swift targets, or apps exchanging JSON with a server, `URLSession`, web views, or app-to-app IPC.

1. Identify `Codable` types and the `JSONDecoder`/`JSONEncoder` call sites:

```bash
strings -a <App>.app/<App> | grep -iE 'JSONDecoder|JSONEncoder|keyDecodingStrategy|dateDecodingStrategy'
```

2. Check for `JSONSerialization` with `.fragmentsAllowed` / custom fragment parsing, and for `Codable` types decoding into `Any` or `[String: Any]` (type-confusion / duplicate-key behaviours).
3. Check `dateDecodingStrategy` — custom closures that call `DateFormatter` with attacker-controlled locale/format are worth a pass.
4. Verify `JSONDecoder` usage does not trust a top-level type that the server also controls; a `data` field of the wrong type usually yields a safe decode failure, but `Any`/`AnyObject` fields do not.
5. For server-controlled JSON, capture and replay a modified body to confirm signature/nonce coverage; see technique 6.
6. Confirm the encoder does not serialize secrets (tokens, PINs, keys) into logs, `UserDefaults`, or cached JSON files.

## 6. Test Confidentiality and Integrity of Serialized Data

**When to use:** any artifact from techniques 3–5 that is stored on disk, in backups, iCloud, or the pasteboard.

1. Determine whether the blob is encrypted/signed at rest:

```bash
xxd -l 64 <artifact>
```

2. Search the container for plaintext equivalents of sensitive fields — this confirms serialization is not the only leak path:

```bash
grep -rilE 'token|password|secret|session|apikey|private_key' /var/mobile/Containers/Data/Application/*/<bundle-id>/ 2>/dev/null
```

3. Check pasteboard residue and `NSUserDefaults` for serialized payloads:

```bash
defaults read <bundle-id> 2>/dev/null | head -50
```

4. Check backup exposure: if the app data is included in an unencrypted iTunes/Finder backup, every plaintext artifact is offline-readable — document it as a separate finding.
5. If the app encrypts the archive, look for key storage next to it (Keychain `kSecAttrAccessible` variants, `ThisDeviceOnly`, key hardcoded in binary) — `strings -a <App>.app/<App> | grep -iE 'aes|hmac|signingKey'`.
6. Verify integrity: modify one byte of a stored archive and confirm the app rejects it. If it accepts a modified blob, there is no signature/HMAC over the payload.

## 7. Test XML Parser Configuration (XXE and Entity Expansion)

**When to use:** binary contains `XMLParser`, `libxml`, `NSXMLParser`, or a third-party XML mapping library; or the app parses XML from network responses, `URLSession` payloads, or imported files.

Preconditions: an XML input path reachable by the attacker (server response, pasteboard, file import, `URLScheme`).

1. Identify the parser class and version:

```bash
strings -a <App>.app/<App> | grep -iE 'NSXMLParser|XMLParser|libxml|shouldResolveExternalEntities|setShouldResolveEntities'
```

2. Grep for dangerous settings being left at defaults (the classic misconfiguration is external-entity resolution left enabled, and `DTD`/external DTD loading allowed).
3. Probe with an XXE payload that exfiltrates a local file:

```xml
<?xml version="1.0"?>
<!DOCTYPE root [
  <!ENTITY xxe SYSTEM "file:///etc/mobile/../Library/Preferences/<bundle-id>.plist">
]>
<root>&xxe;</root>
```

4. Probe entity expansion (billion-laughs) with a nested-entity document to confirm the parser caps entity expansion:

```xml
<?xml version="1.0"?>
<!DOCTYPE lolz [
 <!ENTITY lol "lol">
 <!ENTITY lol1 "&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;">
 <!ENTITY lol2 "&lol1;&lol1;&lol1;&lol1;&lol1;&lol1;&lol1;&lol1;&lol1;&lol1;">
 <!ENTITY lol3 "&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;">
]>
<lolz>&lol3;</lolz>
```

5. Success criteria: external entity resolved (file contents or outbound request observed) → XXE; parser hangs or memory spikes → entity-expansion DoS.
6. Also verify JSON/XML conversion paths (e.g. `JSONSerialization` on XML, plist-from-XML) for the same setting, and confirm `NSXMLParser` is not silently replaced by a permissive third-party wrapper.

## 8. Verify Third-Party Serialization Libraries

**When to use:** binary links a non-Apple serialization library.

1. List linked libraries and detect known-fragile parsers:

```bash
otool -L <App>.app/<App>
```

2. For each library, confirm version (from `Info.plist` or the framework's `Info.plist` / embedded `*.version` files) against known parser CVEs before reporting; unpatched-version findings require the version to be stated.
3. Check whether the library's default configuration is safe — most XXE/entity-expansion issues are default-configuration issues, so record the config calls you can observe:

```bash
strings -a <App>.app/<App> | grep -iE 'setFeature|resolveExternals|nonet|noent|disableGeneralEntities'
```

## 9. Triage and Reporting

**When to use:** after techniques 2–8 produce raw findings.

| Finding class | Minimum evidence to file |
|---|---|
| Object substitution | crafted archive (base64) + class pair + observed side effect or instantiation trace |
| Plaintext sensitive data in archive | artifact path, key names, field values redacted |
| Missing archive integrity check | original + 1-byte-modified blob both accepted, with logs |
| XXE | request/response showing local file content or outbound callback |
| Entity expansion DoS | request + observed CPU/memory spike or timeout |
| Unpatched parser library | exact version string + advisory identifier |

1. Deduplicate by (class/artifact path, input path).
2. Rank by reachability of the input path first, encoding strength second.
3. Keep the reproducible artifact (payload bytes + triggering command) with every finding.
4. Do not report a technique as applicable unless the precondition in its section was confirmed on this build.
