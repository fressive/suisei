# iOS Custom URI Handlers / Deeplinks / Custom Schemes — Field Playbook

## 1. Model of the Attack Surface

Custom URL schemes are an **inter-app IPC boundary**. Any app can register, claim, or deliver the same scheme. Treat every deeplink as attacker-controlled input and every handler as an unauthenticated entry point.

| Layer | What it gives you | Trust level |
|---|---|---|
| Native handler (`application:openURL:options:`, `scene:openURLContexts:`) | Raw URL, `sourceApplication`, cold/warm state | Untrusted unless the server re-authenticates |
| Framework router (SwiftUI `.onOpenURL`, RN `RCTLinkingManager`, Flutter `onGenerateRoute`, Capacitor `appUrlOpen`) | Route/path/query → navigation, auth state, WebView destination | Untrusted |
| Scheme registration (`CFBundleURLTypes`) | Claimable by a hostile app | Hijackable (Apple: selection among duplicate schemes is undefined) |
| `LSApplicationQueriesSchemes` | App-enumeration allowlist, ≤50 entries (apps linked on/after iOS 15) | Reveals expected third-party handlers |

**Golden rule:** a deeplink must never be proof of identity. Any privileged route (logout, wallet transfer, KYC step, account linking, password reset) needs server-side proof or a fresh user re-authentication.

---

## 2. Enumerate Schemes and Handlers (Static Triage)

**When to use:** Always, first. You need the exact scheme list, the query allowlist, and the handler entry points before any dynamic work.

### 2.1 From an IPA or app bundle

```bash
# Extract URL types, schemes, and the canOpenURL allowlist
plutil -p Payload/App.app/Info.plist | rg 'CFBundleURLTypes|CFBundleURLSchemes|LSApplicationQueriesSchemes'

# If you only have the IPA
unzip -p app.ipa 'Payload/*.app/Info.plist' > /tmp/Info.plist
plutil -p /tmp/Info.plist | rg 'CFBundleURLTypes|CFBundleURLSchemes|LSApplicationQueriesSchemes'
```

### 2.2 Handler and sink symbols

```bash
rabin2 -zzq Payload/App.app/AppBinary | rg 'openURL|canOpenURL|openURLContexts|continueUserActivity|x-success|x-error|x-cancel|RCTOpenURLNotification|appUrlOpen|getLaunchUrl|onOpenURL'

codesign -d --entitlements :- Payload/App.app/AppBinary 2>/dev/null | rg 'com.apple.developer.associated-domains|application-identifier'
```

### 2.3 Source-level grep

```bash
rg -n '\.onOpenURL|OpenURLAction|RCTLinkingManager|RCTOpenURLNotification|getInitialURL|appUrlOpen|getLaunchUrl|expo\.scheme|ios\.bundleIdentifier|addGeneratedScheme|callbackURLScheme|redirectSystemPath' .
```

### 2.4 Findings that matter

| Finding | Why it matters |
|---|---|
| Scheme carries OAuth code, magic link, reset token, device-binding or invite token | Reusable secret in an unauthenticated channel |
| Router maps attacker path/query to logout / transfer / KYC / account linking | Privileged action without re-auth |
| URL params reused as network target, `WKWebView` destination, or file path | SSRF / path traversal / JS injection |
| `x-success` / `x-error` / `x-cancel` accepted unvalidated, then reopened | Callback redirect, data exfiltration |
| Framework-generated scheme (bundle-ID default, Expo dev scheme, `exp://`) | Dev-only scheme still shipping in production bundle |

**Precondition:** `plutil` on macOS; `rabin2` from radare2; `codesign` from Xcode CLT.

---

## 3. Source-Application Validation

**When to use:** Target exposes any state-changing deeplink. Determine whether the handler makes decisions from routing context instead of server proof.

### 3.1 What to read

```swift
func scene(_ scene: UIScene, openURLContexts contexts: Set<UIOpenURLContext>) {
    guard let ctx = contexts.first else { return }
    let url = ctx.url
    let sourceApp = ctx.options.sourceApplication
    // test whether privileged routes still work when sourceApp is nil or unexpected
}
```

Also inspect `application:openURL:options:` (`sourceApplication`), `scene:willConnectToSession:options:` (cold start path), and whether the app distinguishes cold vs warm delivery.

### 3.2 Bug classes

| Bug | Test |
|---|---|
| Privileged route runs with `sourceApplication == nil` | Deliver deeplink with no source app |
| Route trusts source app identity over URL content | Register the same scheme in a hostile app, replay |
| Untrusted origin logged but routing continues | Observe logs vs actual state change |
| Cold-start path skips checks the warm path performs | Compare both delivery modes |

**Precondition:** a helper/hostile app that can call `UIApplication.open` — required to prove cross-app exploitability.

---

## 4. Delivery: Triggering Schemes Dynamically

**When to use:** You have the scheme list; now you need reproducible delivery and instrumentation.

### 4.1 Simulator

```bash
xcrun simctl openurl booted 'myapp://debug?action=reset&token=AAAA'
```

### 4.2 Physical device (devicectl)

```bash
xcrun devicectl list devices
xcrun devicectl device process launch --device DEVICE_ID \
  --payload-url 'myapp://transfer?amount=1' com.example.myapp
```

**Caveat — preconditions and limits:** `devicectl` injects the URL into the app launch; **the source application may be absent**. It is not proof another app can deliver the same URL. Reproduce any source-validation bypass with a separate caller app before reporting cross-app exploitability.

### 4.3 Real-device delivery without a helper app

Deliver via Notes, Safari, Messages, a QR code, or a helper app calling `UIApplication.open`.

### 4.4 Third-party helper

```bash
npx uri-scheme open 'myapp://debug?action=reset&token=AAAA' --ios
```

### 4.5 Framework default schemes

- **Expo-managed** with no explicit scheme: the generated iOS bundle identifier commonly becomes a reachable default scheme; dev builds may also expose `exp://` or an extra Expo dev-client scheme. Test builds usually expose **more** handlers than production — diff both.
- Try the plain bundle identifier as the scheme.

---

## 5. Instrumentation (Frida)

**When to use:** You need to see which handler runs, the exact URL, and what the app opens outbound.

### 5.1 Native hooks

```javascript
Interceptor.attach(ObjC.classes.UIApplicationDelegate['- application:openURL:options:'].implementation, {
  onEnter(args) { console.log('[openURL:options:] ' + new ObjC.Object(args[3]).absoluteString()); }
});
Interceptor.attach(ObjC.classes.UISceneDelegate['- scene:openURLContexts:'].implementation, {
  onEnter(args) { console.log('[scene:openURLContexts:]'); }
});
Interceptor.attach(ObjC.classes.UIApplicationDelegate['- application:continueUserActivity:restorationHandler:'].implementation, {
  onEnter(args) { console.log('[continueUserActivity:]'); }
});
```

Hook `openURL:options:completionHandler:` to see which third-party apps and callbacks the target invokes.

### 5.2 React Native / Expo notification-level hooks

```javascript
if (ObjC.classes.RCTLinkingManager) {
  Interceptor.attach(ObjC.classes.RCTLinkingManager['+ application:openURL:options:'].implementation, {
    onEnter(args) { console.log('[RCTLinkingManager] ' + new ObjC.Object(args[3]).absoluteString()); }
  });
}
Interceptor.attach(ObjC.classes.NSNotificationCenter['- postNotificationName:object:userInfo:'].implementation, {
  onEnter(args) {
    const name = ObjC.Object(args[2]).toString();
    if (name.indexOf('RCTOpenURLNotification') !== -1) console.log('[NSNotification] ' + name);
  }
});
```

### 5.3 Cold vs warm comparison (mandatory for hybrid stacks)

`getInitialURL()` / `App.getLaunchUrl()` parse the **launch** URL through a different code path than runtime URL events. Test both and diff. Flutter-specific: on cold start Flutter may route to `/` first and only later push/parse the deeplink; inspect `FlutterDeepLinkingEnabled` in `Info.plist` — when a plugin owns link delivery, Flutter recommends disabling the built-in handler. A "payload ignored" conclusion drawn from cold start alone is invalid.

---

## 6. URL Shape Comparison Across Routing Layers

**When to use:** The handler validates one component but the router dispatches on another. Always replay the three shapes and record which native handler, framework router, and authorization check run.

```bash
xcrun simctl openurl booted 'myapp://transfer?amount=1'   # authority/host = transfer
xcrun simctl openurl booted 'myapp:/transfer?amount=1'    # no authority, path = /transfer
xcrun simctl openurl booted 'myapp:///transfer?amount=1'   # empty authority
```

| Shape | Placement |
|---|---|
| `myapp://transfer` | `transfer` in authority/host |
| `myapp:/transfer` | `/transfer` in path, no authority |
| `myapp:///transfer` | empty authority, path `/transfer` |

**Do not infer a bypass from parsing alone** — verify the sensitive action actually executes (state change, network call, UI transition).

---

## 7. Fuzzing Scheme Parsers

**When to use:** After enumerating the scheme, to surface parser bugs (and, rarely, memory corruption) in the target's own parser.

### 7.1 SpringBoard-driven fuzzing

```bash
frida -U SpringBoard -l ios-url-scheme-fuzzing.js
```

```
[iPhone::SpringBoard]-> fuzz("iGoat", "iGoat://?contactNumber={0}&message={0}")
Watching for crashes from iGoat...
No logs were moved.
Opened URL: iGoat://?contactNumber=0&message=0
```

### 7.2 In-process fuzzing (recommended when the handler is known)

Use `furlzz`: it fuzzes in-process through multiple entry points — `application:openURL:options:`, `scene:openURLContexts:`, and universal-link handlers. Preferred when SpringBoard delivery is too noisy and you want to isolate the target parser.

### 7.3 Payload classes

| Class | Examples | Purpose |
|---|---|---|
| Overlong | 10k-char segment or query value | Buffer/limits handling |
| Mixed encoding | `%00`, `%252f`, invalid UTF-8 | Double-decode, truncation |
| Duplicate keys | `id=1&id=2` | Router vs business-logic parse mismatch |
| Hostile callbacks | `x-success=otherapp://cb`, nested `redirect=` | Open redirect / chaining |

---

## 8. x-callback-url Abuse

**When to use:** Target exposes `x-success` / `x-error` / `x-cancel`, or any URL param that is later reopened.

Two attack surfaces:

1. **Callback redirection / app bouncing** — arbitrary callback accepted and re-opened → chain into another app or your own scheme.
2. **Data exfiltration** — sensitive results appended to `x-success` (IDs, auth artifacts, search results, file locations, prefilled content) → a rogue app registers the callback scheme and harvests them.

### 8.1 Assertions to verify

| Assertion | Pass condition |
|---|---|
| Callback allowlist | Only strict schemes/hosts accepted; `otherapp://cb` rejected |
| No secrets in callback | No tokens/IDs appended to the callback URL |
| User interaction required | Destructive or externally visible action needs a tap, not just a URL open |

---

## 9. Custom Scheme Hijacking (OAuth Token Theft)

**When to use:** Any flow that returns a secret through a custom scheme — OAuth callbacks, password reset, email verification, invite, magic link.

**Precondition:** Attacker-controlled app installed on the same device (registers the victim's scheme) + victim authenticated in a browser context.

### 9.1 Attack flow

1. Hostile app starts an `ASWebAuthenticationSession` with the victim's custom scheme as the callback scheme.
2. The session loads an attacker-controlled page the user is willing to open.
3. That page redirects to the victim's OAuth authorization endpoint, often with `prompt=none`.
4. Already-authenticated session → authorization server redirects with an authorization code (or other secret) to the victim's custom scheme.
5. The hostile app also registered that scheme and owns the active `ASWebAuthenticationSession` → it receives the callback and exchanges the code.

**PKCE does not save the flow** when the attacker originates the whole OAuth request and picks its own `code_challenge` / `code_verifier`.

### 9.2 Triage shortcuts

```bash
rg -n 'com\.example\.app:/oauth2redirect|myapp://oauth/callback|bundle\.id://callback' .
rg -n 'state|nonce|code_verifier|callbackURLScheme|redirect_uri|redirectSystemPath|magic|invite' .
```

| Check | Question |
|---|---|
| Redirect URI validation | Scheme only, or scheme **and** host/path? |
| Transport reuse | Does the same scheme carry reset / verify / invite / magic-link secrets? |
| Proof of possession | Does the app treat the deeplink itself as sufficient proof? |

**Design note:** RFC 8252 still permits private-use URI schemes for native apps but explicitly warns that multiple apps can register the same scheme, and recommends app-claimed `https` redirects where the platform supports them (iOS 16+ / Universal Links).

---

## 10. Outbound Opens & Deprecated APIs

**When to use:** Mapping the app's egress to third parties, and finding legacy entry points that may bypass current validation.

| Item | Why |
|---|---|
| `openURL:options:completionHandler:` | Shows exactly which external apps / callbacks the target invokes |
| `application:handleOpenURL:` (deprecated) | Legacy path; may lack modern validation |
| `openURL:` (deprecated) | Same |
| `application:continueUserActivity:restorationHandler:` | Same router often serves universal links; validate consistently |

**Method:** grep for the symbols, then trace the URL construction and whether it is escaped/validated before the open.

---

## 11. Framework Entry-Point Checklist

**When to use:** Target is hybrid (SwiftUI / React Native / Expo / Capacitor / Flutter) — the native handler may not be where the vulnerability lives.

| Stack | Entry points | Notes |
|---|---|---|
| UIKit (legacy) | `application:openURL:options:`, `application:openURL:annotation:`, `application:handleOpenURL:` | Deprecated variants still in the wild |
| Scene-based | `scene:willConnectToSession:options:`, `scene:openURLContexts:` | Current default for modern apps |
| SwiftUI | `.onOpenURL { url in ... }` on `WindowGroup`/Scene | Check **every** scene; a secondary scene may parse URLs differently |
| React Native | `RCTLinkingManager`, `RCTOpenURLNotification`, `Linking.getInitialURL()`, runtime URL events | JS router may consume the URL after the native handler returns |
| Expo | Explicit scheme, else generated bundle-ID scheme; `exp://` in dev builds | Dev builds expose extra handlers; diff dev vs prod bundle |
| Capacitor | `App.getLaunchUrl()`, `App.addListener('appUrlOpen', ...)` | |
| Flutter | `onGenerateRoute`, `Router`/`RouteInformationParser`, deep-link plugin, `FlutterDeepLinkingEnabled` in `Info.plist` | Cold start may route `/` first; compare with warm start |

**Question to answer at every layer:** does attacker-controlled path/query become navigation, auth state change, feature flag, or a WebView destination? If the URL is later reused in a browser/WebView sink, continue into the protocol-handler / WebView test set.

---

## 12. Execution Order

1. Extract `Info.plist` → scheme list, `LSApplicationQueriesSchemes`, associated domains.
2. Grep source/binaries for handlers, routers, callback params.
3. Map each scheme to its native handler and framework router.
4. Deliver benign payloads via `simctl openurl` in all three URL shapes; record handler + auth check per shape.
5. Repeat on physical device with a helper app (source app present) to test source validation.
6. Compare cold vs warm start on hybrid targets.
7. Fuzz the confirmed parser in-process (`furlzz`) if input handling looks fragile.
8. Test callback redirect + exfiltration (`x-success` with hostile scheme; rogue app registering the callback scheme).
9. Test scheme hijacking against OAuth / reset / verify / invite / magic-link flows.
10. Confirm every candidate with the sensitive action actually executing — not just a log line.
