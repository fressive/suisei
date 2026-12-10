# iOS Universal Links — Field Playbook

## Scope & Preconditions

| Requirement | Detail |
|---|---|
| Platform | iOS 14+ for CDN-delivered AASA; components syntax requires iOS 11+ |
| Host access | HTTPS reachability to every `applinks:` domain |
| Device | iOS device or simulator; macOS host for `swcutil` / Xcode tooling |
| Device pairing | USB trust granted for `frida-trace -U`, `swcutil dl` |
| Target artifacts | `.app` bundle, `.ipa`, or `.entitlements` file |
| Prereq tools | `plutil`, `curl`, `frida` (frida-server on device), `objection`/`frida-ios-dump` for bundle extraction |

Rules that apply to every technique below:
- Universal links only engage for `http`/`https` URLs. Custom schemes never trigger the app handoff.
- The origin file must be served over HTTPS, with `application/json`, and without redirects.
- Never assume the origin file is what the device uses — iOS 14+ consumes Apple's CDN copy.

## Extract the Associated Domains Entitlement

**When to use:** first action on any app; the entitlement is the authoritative list of link domains.

1. Locate the entitlement source.
   - Plain file: `ent.xml`
   - Inside a build: `*.app.xcodeproj/project.pbxproj`, `*.entitlements`
   - Compiled binary: extract the embedded `application-identifier`-style plist from the `__entitlements` section.
2. Dump the `com.apple.developer.associated-domains` key to XML.

```bash
plutil -extract com.apple.developer.associated-domains xml1 -o - ent.xml
```

3. Reduce to the bare domain list (strip the `applinks:` prefix).

```bash
doms=$(plutil -extract com.apple.developer.associated-domains xml1 -o - ent.xml | \
grep -oE 'applinks:[^<"]+' | sed 's/^applinks://' | sort -u)
echo "$doms"
```

4. Note every variant: apex (`telegram.me`), apex-without-TLD, CDN hostnames, and `app:` / `webcredentials:` / `activitycontinuation:` entries. Each `applinks:` entry needs its own AASA fetch.

From a compiled binary (no source tree):

```bash
# dump embedded entitlements, then repeat steps 2-3
lief dump --entitlements TargetApp > ent.xml 2>/dev/null
codesign -d --entitlements :- TargetApp.app > ent.xml
```

## Retrieve and Triage the AASA File

**When to use:** after extracting the domain list; the AASA defines which paths may open the app.

1. Fetch the file from both supported locations on each domain.

```bash
for d in $doms; do
  echo "=== $d ==="
  for u in \
    "https://$d/.well-known/apple-app-site-association" \
    "https://$d/apple-app-site-association" \
    "https://app-site-association.cdn-apple.com/a/v1/$d"
  do
    echo "[*] $u"
    curl -skI "$u" | sed -n '1p;/content-type/ip;/location/ip'
  done
done
```

2. Download the bodies for offline analysis.

```bash
for d in $doms; do
  curl -sk "https://$d/.well-known/apple-app-site-association" -o "aasa.$d.json"
  curl -sk "https://$d/apple-app-site-association"            -o "aasa-root.$d.json"
done
```

3. Validate each body against the two accepted schemas.

| Field | Legacy `paths` | Modern `components` |
|---|---|---|
| Location | `/apple-app-site-association` | `/.well-known/apple-app-site-association` |
| Path | `"/a/*"` | `{"path":"/a/*"}` |
| Query | not expressible | `{"?":{"token":"abc"}}` |
| Exclusions | `paths` only | `exclude: true` on a component |
| Root path | `"/"` | `"/"` |

4. Compare origin vs. CDN payload: the CDN copy must expose the same `appIDs` and `components` (or legacy `paths`) as the origin. A mismatch means the device is using stale data.

5. Flag any response that redirects (`301`/`302`/`307`/`308`) or returns a non-JSON content type.

## Verify On-Device Association State

**When to use:** links open in Safari instead of the app even though the AASA looks correct.

1. On a paired Mac or device shell, dump the stored association state.

```bash
swcutil dl
```

2. Read the output for the `applinks` association and confirm it is marked as verified/enabled for the target bundle ID.
3. If unverified, re-test after: confirming the entitlement ships in the installed build, confirming the AASA is served with `application/json` and no redirect, and confirming the app's `App ID` + team ID match the AASA `appIDs` entry.
4. On the device, check the system log for association fetch and validation errors.

```bash
# device log filter for AASA validation
log stream --predicate 'subsystem == "com.apple.swcd"' --style compact
```

## Trigger Universal Links Reliably

**When to use:** before any runtime test — most negative results are false negatives caused by bad triggering.

| Trigger method | Exercises the app handoff? | Notes |
|---|---|---|
| Typing the URL into Safari's address bar | No | Treats it as a normal web navigation |
| `openURL:options:completionHandler:` inside the app | No | Does not re-enter the universal-link receiver |
| Paste into Notes / Messages, long-press → Open | Yes | Preferred black-box method |
| `xcrun simctl openurl booted <url>` | Yes | Simulator only |
| `adb` / deep-link intent on Android | n/a | Not applicable |

1. Paste the candidate URL into a Notes or Messages thread.
2. Long-press the link, confirm iOS offers the target app, and open it.
3. Repeat with the app freshly terminated and with it already running in the background — background restore paths often skip validation.
4. Record for each URL: app opened (yes/no), landing screen, and any login/session prompt.

```bash
# simulator
xcrun simctl openurl booted "https://domain.example/a/evil?_p_dp=1"
```

## Runtime Tracing of Universal Link Handling

**When to use:** closed-source targets; to confirm the delivered `webpageURL`, the `activityType`, and any downstream forwarding.

1. Attach to the running process on device.

```bash
frida-trace -U "TargetApp" -m "*[* *continueUserActivity*]" -i "*open*Url*"
```

2. Inspect at the receiver:
   - `activityType` must be `NSUserActivityTypeBrowsingWeb`.
   - `webpageURL` must be the exact URL you supplied — check for any redirect or canonicalization the app applied.
3. Inspect downstream: whether the URL is forwarded into a WebView, a browser helper (`SFSafariViewController`, `UIApplication.open`), or an internal router.
4. Enumerate every lifecycle entry point in the binary — apps frequently validate in one path and blindly route in another.

```bash
# list handler symbols
frida-trace -U "TargetApp" -m "*[* *openURL*]" -m "*[* *userActivity*]"
nm -gU TargetApp.app/TargetApp | grep -iE 'continueUserActivity|openURL|continueUserActivityRestorationHandler'
```

5. Compare behaviour across entry points; a difference is a finding on its own.

## Audit AASA Rule Scope

**When to use:** the highest-yield check; over-broad rules allow a hostile app to claim the links.

1. Enumerate every rule in `components` and flag the dangerous forms.

| Rule form | Risk | Test |
|---|---|---|
| `"/": "*"` | Whole domain claimable | `https://domain.example/anything-random-12345` |
| `"/a/*"` | Path prefix claimable | `https://domain.example/a/evil?_p_dp=1` |
| `"/a/*": "?"` | Path plus any query | same, with extra params |
| Missing `exclude` entries | Unintended subpaths open the app | probe known marketing/admin paths |
| `exclude` after the broad allow | Exclude never evaluated | confirm ordering |

2. Test that unknown resources under an allowed prefix still resolve.

```bash
for p in "/a/evil" "/a/evil?_p_dp=1" "/a/../../etc/passwd" "/a/%2e%2e/admin"; do
  printf '%s -> ' "$p"
  curl -sk -o /dev/null -w '%{http_code} %{redirect_url}\n' "https://domain.example$p"
done
```

3. Re-read the rule list and write the effective allowlist down; any path matching it can be delivered to the app, and therefore to any malicious app registering the same domain.

## Test Deep-Link Path Validation Server-Side

**When to use:** to confirm the server does not serve arbitrary content behind an allowed path.

1. Request non-existent resources under each allowed path.
2. Record status codes; anything other than `404` is suspicious.

```bash
for p in "/a/nonexistent-9f3a" "/a/../../etc/passwd" "/a/x.php" "/a/x.html"; do
  printf '%s -> ' "$p"
  curl -sk -o /dev/null -w '%{http_code} %{content_type} %{size_download}\n' "https://domain.example$p"
done
```

3. Interpretation:

| Response | Meaning | Impact |
|---|---|---|
| `404` | Path not claimed | Expected |
| `200` with attacker content | Hosting arbitrary content on trusted domain | Phishing success-rate increase, token theft |
| `302` to arbitrary host | Open redirect under a claimed path | Redirect-based phishing |
| `200` with generic SPA shell | All routes render | Broad claim, no real path scoping |

4. Repeat the same probes through the CDN hostname to confirm parity with the origin.

## Audit App-Side URL Handling

**When to use:** to find scheme/host whitelisting gaps in the receiver.

1. Locate the receiver implementations in source or in the binary.
   - `application:continueUserActivity:restorationHandler:` (UIKit delegate)
   - `scene(_:continue:)` (scene-based)
   - `scene(_:willConnectTo:options:)` (scene launch)
   - `.onOpenURL` (SwiftUI)
   - `.onContinueUserActivity(...)` (SwiftUI)
2. Confirm each receiver restricts scheme to `http`/`https` and checks the host against the expected domain set.
3. Check that query parameters are parsed with a component API, not string splitting.

```swift
func scene(_ scene: UIScene, continue userActivity: NSUserActivity) {
    guard userActivity.activityType == NSUserActivityTypeBrowsingWeb,
          let url = userActivity.webpageURL else { return }
    route(url)
}
```

4. Reference validation pattern (parameter extraction with `NSURLComponents`).

```swift
func application(_ application: UIApplication,
 continue userActivity: NSUserActivity,
                 restorationHandler: @escaping ([Any]?) -> Void) -> Bool {
    guard userActivity.activityType == NSUserActivityTypeBrowsingWeb,
          let incomingURL = userActivity.webpageURL,
          let components = NSURLComponents(url: incomingURL, resolvingAgainstBaseURL: true),
          let path = components.path,
          let params = components.queryItems else {
        return false
    }

    if let albumName = params.first(where: { $0.name == "albumname" })?.value,
       let photoIndex = params.first(where: { $0.name == "index" })?.value {
        // Process the URL with album name and photo index        return true

    } else {
        // Handle invalid or missing parameters

        return false
    }
}
```

5. Unsafe pattern to flag: forwarding the raw `webpageURL` straight into a WebView or `UIApplication.open` with no host check.

```swift
func application(_ application: UIApplication, continue userActivity: NSUserActivity,
 restorationHandler: @escaping ([UIUserActivityRestoring]?) -> Void) -> Bool {
    // Check for web browsing activity and valid URL
    if userActivity.activityType == NSUserActivityTypeBrowsingWeb, let url = userActivity.webpageURL {
        application.open(url, options: [:], completionHandler: nil)
    }

    return true
}
```

6. Trace for the forwarding path at runtime with `frida-trace -U "TargetApp" -i "*open*Url*"` and observe the URL passed onward.

## Fuzz Query-Parameter Rules

**When to use:** `components` syntax with `{"?": {...}}` rules (iOS 11+); these often claim links the developer never intended.

1. Enumerate the parameter rules in the AASA.

```bash
python3 -c "
import json,sys
d=json.load(open('aasa.domain.example.json'))
for app in d.get('apps',[])+d.get('appIDs',[]):
    for c in app.get('components',[]):
        print(c)
"
```

2. Fuzz each declared parameter plus extra/unexpected ones, and probe parameter order and encoding variants.

```bash
base="https://domain.example/a/evil"
for q in "?token=abc" "?token=" "?token=abc&extra=1" "?extra=1" "?TOKEN=abc" "?token=abc%00"; do
  printf '%s -> ' "$q"
  curl -sk -o /dev/null -w '%{http_code}\n' "$base$q"
done
```

3. Confirm the *server* and the *app* agree on which parameter set is authoritative; a mismatch yields app-side bypasses.
4. Check that `exclude` components precede the broad allow components — iOS evaluates `components` in order and stops at the first match.

## Universal Link Hijacking Assessment

**When to use:** when the AASA is over-broad; this is the main impact scenario.

1. Enumerate the effective claimed path space from the AASA.
2. Build a proof-of-concept path that the app will open but that carries attacker-chosen content.

```bash
curl -sk -o /dev/null -w '%{http_code}\n' "https://domain.example/a/evil?_p_dp=1"
```

3. On a second, attacker-controlled device, register an app (or a malicious app bundle) claiming the same domain, and test whether the link is claimed by the hostile app instead of the legitimate one.
4. Impact: universal links are trusted by the OS and by users; a hostile claim yields a native phishing UI under the victim's brand, with no browser chrome.
5. Report the claimed path space explicitly — the defect is the rule, not the single proof path.

## Vulnerability Reference| # | Weakness | Test | Impact |
|---|---|---|---|
| 1 | Over-broad `components` / `paths` (`"/": "*"`, `"/a/*"`) | Inspect AASA for `*`, trailing slashes, `{"?": …}`; request matching unknown resources | Universal-link hijacking: a malicious app registering the same domain claims all those links and presents phishing UI |
| 2 | Missing server-side validation of deep-link paths | `curl` non-existent resources under allowed paths; any status other than `404` is suspicious | Attacker hosts arbitrary content behind an allowed path on the legitimate domain; raises phishing and session-token theft success |
| 3 | App-side handling without scheme/host whitelisting | Trace `continueUserActivity` / `scene(_:continue:)` / `.onOpenURL`; feed `http://`, non-allowlisted hosts, `file://`, `javascript:` variants | Unintended scheme/host routing, local resource exposure, open redirect inside the app (cf. CVE-2024-10474, Mozilla Focus) |
| 4 | Parameter rules wider than the app's own validation | Fuzz `{"?": {...}}` parameters, ordering, and encoding | Links open the app but reach handlers that skip validation |
| 5 | Redirect or non-JSON AASA delivery | `curl -skI` and check `content-type` + status | Association silently fails; links never open the app (availability) |
| 6 | Origin/CDN divergence | Compare origin AASA to `https://app-site-association.cdn-apple.com/a/v1/<domain>` | Stale CDN rules keep an old, over-broad claim alive after the origin was fixed |

## Tool Reference

| Tool | Purpose | Invocation |
|---|---|---|
| `plutil` | Extract entitlement key from `.entitlements` | `plutil -extract com.apple.developer.associated-domains xml1 -o - ent.xml` |
| `swcutil` | Show on-device association verification state | `swcutil dl` |
| `frida-trace` | Instrument universal-link receivers and downstream routing | `frida-trace -U "TargetApp" -m "*[* *continueUserActivity*]" -i "*open*Url*"` |
| `GetUniversal.link` | Online AASA integrity check; link behaviour dashboard; Apple re-index timing | Web tool, enter domain |
| `Knil` | Fetch, parse, and tap-test every universal link a domain declares | Open-source iOS utility |
| `universal-link-validator` | Strict AASA conformance check; flags dangerous wildcards | CLI / web validator |
| `xcrun simctl openurl` | Simulator link trigger | `xcrun simctl openurl booted <url>` |

## Field Checklist

- [ ] Extract entitlements; enumerate every `applinks:` entry (plus `app:`, `webcredentials:`, `activitycontinuation:`).
- [ ] Download AASA from both `/apple-app-site-association` and `/.well-known/apple-app-site-association` for each domain.
- [ ] Audit every rule for wildcards, trailing slashes, and `{"?": …}` parameter rules.
- [ ] Confirm `exclude` components precede broad allow components.
- [ ] Verify the server returns `404` for undefined paths under every allowed prefix.
- [ ] Compare the origin AASA with Apple's CDN copy.
- [ ] Run `swcutil dl` and confirm the `applinks` association is verified.
- [ ] In the binary, confirm only trusted hosts and `http`/`https` schemes are handled across all lifecycle entry points.
- [ ] Fuzz query-parameter rules and parameter ordering.
- [ ] Trigger every test URL via Notes/Messages long-press, not the Safari address bar.
- [ ] Confirm with `frida-trace` that `activityType` is `NSUserActivityTypeBrowsingWeb` and the delivered `webpageURL` matches the input.
- [ ] Check whether the handler forwards the URL to a WebView, browser helper, or internal router without validation.
