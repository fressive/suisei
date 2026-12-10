# iOS Pasteboard Field Playbook

## Pasteboard classes and version gates

**When to use:** Before touching a target, establish which pasteboard surfaces exist and which OS behaviors can emit user-visible prompts.

| Surface | Creation API | Scope | Persistence | Version notes |
|---|---|---|---|---|
| Systemwide general | `UIPasteboard.general` | Any app | Survives reboot and uninstall | Since iOS 10, persists across restarts |
| Named / custom | `pasteboardWithName:create:` | Same app or same Team ID | Not intended to outlive the creating process | Behavior changed in iOS 10 |
| Unique | `pasteboardWithUniqueName` | Same app | Process-scoped | `setPersistent:` is deprecated |

| Behavior | Minimum version | Operator impact |
|---|---|---|
| Pasteboard read restricted to foreground | iOS 9 | Background reads return no data; hook foreground/launch transitions |
| Persistent general pasteboard, named pasteboard semantics | iOS 10 | Data survives reinstall; treat as persistent secret store |
| User-intent confirmation for programmatic reads of another app's value | iOS 16 | Reads may raise a paste prompt; the prompt is a test signal, not a failure |
| Universal Clipboard / Handoff propagation | iOS 10 | Sensitive values leave the device unless `localOnly` is set |

**Preconditions:** Jailbroken or otherwise instrumented device (Frida hooks require a jailbroken target or a Frida-supported bypass). Absolute entitlement/signing checks apply to named pasteboards shared across apps — same Team ID required, otherwise `UIPasteboard` returns nil/empty for that name.

## Canary probe for automatic pasteboard reads (iOS 16+)

**When to use:** Target ships on iOS 16+ and you need to prove or disprove that the app harvests the clipboard without user action.

1. Generate a unique, non-sensitive canary string (random token, timestamp, sentinel prefix). Record it verbatim.
2. In a **separate** app (Safari, Notes), copy the canary. Confirm it landed in the general pasteboard.
3. Cold-start the target. Do not open the edit menu, do not long-press, do not use `UIPasteControl`.
4. Watch for a paste approval prompt at launch, on resume, or on view presentation. Record the exact trigger point and whether it appeared once or repeatedly.
5. Repeat the flow twice: once denying paste access, once allowing it. Capture Frida hook output and proxy/network traffic for both runs.
6. Correlate: hook the pasteboard read selector that fired and check for an outbound request within the same window. An outbound request carrying the canary proves exfiltration, not local feature detection.
7. Perform an explicit paste through the edit menu or a visible `UIPasteControl` in a third run. This separates sanctioned user-driven paste from automatic harvesting.
8. Record the verdict: gated correctly / read without approval / read and transmitted.

**Interpretation table:**

| Observation | Conclusion |
|---|---|
| Prompt appears only after explicit user paste | Expected, user-mediated flow |
| Prompt appears at cold start with no paste UI | Programmatic read of another app's value |
| Canary value appears in outbound traffic | Clipboard exfiltration |
| Read fires but nothing leaves the device | Local feature detection, still a privacy finding |

## Pattern classification vs. content access

**When to use:** You need to know whether the app only *classifies* clipboard content (metadata leak) or actually *reads* values (content leak).

1. Hook both API families separately and log return values.
2. Treat `detectPatterns(for:)` / `detectedPatterns(for:)` as **metadata**: they disclose URL / number / email / phone / postal address / tracking number resemblance without returning the value and without a user prompt.
3. Treat `detectValues(for:)` / `detectedValues(for:)` as **content reads**: they return matched values.
4. Flag apps that classify first and only call `detectValues` (or `string`/`strings`) when a desired pattern matches — the classic "grab only if it's a URL" harvest pattern.
5. Record the metadata oracle in the report even when no value is retrieved; it is a small, silent disclosure channel.

| Selector family | Returns content? | User prompt? | Severity of note |
|---|---|---|---|
| `detectPatterns(for:)` | No | No | Low — metadata oracle |
| `detectedPatterns(for:)` | No | No | Low — metadata oracle |
| `detectValues(for:)` | Yes | Depends on read path | Medium/High |
| `detectedValues(for:)` | Yes | Depends on read path | Medium/High |
| `string` / `strings` / `URL` / `URLs` | Yes | Yes when another app wrote the value (iOS 16+) | High |

## Sensitive write hygiene review

**When to use:** Reviewing how the app writes secrets, links, OTPs, or tokens to the pasteboard.

1. Locate every `setItems:options:` call and inspect the options dictionary.
2. Check for `UIPasteboard.OptionsKey.localOnly` — its absence allows Handoff / Universal Clipboard to carry the value to nearby devices.
3. Check for `expirationDate` — its absence leaves the item resident indefinitely (and, for the general pasteboard, across uninstall).
4. Confirm the app does not place session tokens, password-reset links, OTPs, or payment data on the general pasteboard at all.
5. Verify the app does not copy sensitive fields into the clipboard on background/foreground transitions.
6. Treat missing `localOnly`/`expirationDate` as an increased exposure window and increased set of reachable devices, not as standalone exploitability.

**Reference behavior for a well-behaved write (target-side snippet, for comparison against the app's code):**

```swift
import UniformTypeIdentifiers

UIPasteboard.general.setItems(
[[UTType.utf8PlainText.identifier: token]],
options: [
.localOnly: true,
.expirationDate: Date().addingTimeInterval(60)
]
)
```

## Static analysis sweep

**When to use:** Source, IPA, or class-dump available; you want the pasteboard surface mapped without running the app.

1. Search the source tree and binary strings for the selectors in the table below.
2. Rank every read site by reachability: launch path, scene activation, and view-loading callbacks outrank user-initiated copy/paste handlers.
3. Trace each writer back to its data source; flag secrets, session material, reset links, OTPs, payment data.
4. Note every custom pasteboard name and whether persistence was requested.
5. Record `UIPasteControl` / `UIPasteConfiguration` usages as the app's intended user-mediated paste flows.

| Symbol | Kind | What to look for |
|---|---|---|
| `generalPasteboard` | surface | Any use of the system-wide board |
| `string`, `strings`, `URL`, `URLs`, `image`, `images`, `items`, `itemProviders`, `dataForPasteboardType:` | readers | Reachable at launch/resume/view-load = high interest |
| `setString:`, `setValue:forPasteboardType:`, `setItems:options:`, `setItemProviders:localOnly:expirationDate:` | writers | Secret sources, missing `localOnly` / `expirationDate` |
| `detectPatterns`, `detectedPatterns` | metadata readers | Silent classification oracle |
| `detectValues`, `detectedValues` | content readers | Value extraction gated on pattern match |
| `UIPasteControl`, `UIPasteConfiguration` | paste UI | Sanctioned paste flows |
| `pasteboardWithName:create:`, `pasteboardWithUniqueName` | custom boards | Persistence request, cross-team sharing |
| `setPersistent:` | deprecated | Persistence intent on custom boards |

**Commands:**

```bash
# Source-level sweep
rg -n 'generalPasteboard|pasteboardWithName:|pasteboardWithUniqueName|setPersistent:' -S .

rg -n 'detectPatterns|detectedPatterns|detectValues|detectedValues' -S .

rg -n 'setString:|setValue:forPasteboardType:|setItems:options:|setItemProviders:localOnly:expirationDate:|dataForPasteboardType:' -S .

rg -n 'UIPasteControl|UIPasteConfiguration' -S .

# Binary / IPA-level sweep
strings -a Target.ipa | rg -i 'pasteboard|UIPasteControl|pasteboardWithName'
```

## Dynamic hooks for reads, writes, and custom boards

**When to use:** Runtime confirmation is required, or you need to prove source vs. sink vs. both.

1. Hook `generalPasteboard` for system-wide usage; log the caller stack for each hit.
2. Hook `pasteboardWithName:create:` and `pasteboardWithUniqueName`; log the board name and the returned object.
3. Hook `setPersistent:` and record the persistence flag requested.
4. Hook every getter and log **return values** separately from every setter and log **arguments**. Do not merge them — the separation is what identifies source, sink, or both.
5. Log board name, item count, and per-item UTI/data types, including custom UTIs.
6. Log `setItems:options:` options: `localOnly`, `expirationDate`.
7. Record call timing and stack traces; flag reads at launch, foreground transition, or before any visible paste action.
8. Correlate each read with outbound requests in the same window to distinguish local detection from exfiltration.
9. Exercise multiple representations in the same item: seed the board with plain text, URL, rich text, image, and a custom UTI in separate runs. An app that validates `string` may consume the `URL` or rich-text representation through a different code path.

**Minimum hook surface:**

| Target | Log |
|---|---|
| `generalPasteboard` | Call site, stack |
| `pasteboardWithName:create:` / `pasteboardWithUniqueName` | Name, instance |
| `setPersistent:` | Boolean requested |
| Getters (`string`, `strings`, `URL`, `URLs`, `image`, `images`, `items`, `itemProviders`, `dataForPasteboardType:`) | Return value, stack |
| Setters (`setString:`, `setValue:forPasteboardType:`, `setItems:options:`, `setItemProviders:localOnly:expirationDate:`) | Arguments, options, stack |
| `detectPatterns` / `detectedPatterns` | Patterns matched (metadata) |
| `detectValues` / `detectedValues` | Values matched (content) |

## Polling monitor for pasteboard changes

**When to use:** You want a lightweight change log of the general pasteboard during a manual test session.

**Preconditions:** iOS 16+ makes injected polling an **active read**, not a transparent observer: the poll lives in the target process and can itself trigger or alter paste-approval behavior. Therefore capture the app's own `UIPasteboard` calls with hooks first, then run polling as a **separate run**, so your monitor is never mistaken for application behavior.

**Frida script (attach to the target process):**

```javascript
const UIPasteboard = ObjC.classes.UIPasteboard
const Pasteboard = UIPasteboard.generalPasteboard()
var items = ""
var count = Pasteboard.changeCount().toString()

setInterval(function () {
const currentCount = Pasteboard.changeCount().toString()
const currentItems = Pasteboard.items().toString()

if (currentCount === count) {
return
}

items = currentItems
count = currentCount

console.log(
"[* Pasteboard changed] count: " +
count +
" hasStrings: " +
Pasteboard.hasStrings().toString() +
" hasURLs: " +
Pasteboard.hasURLs().toString() +
" hasImages: " +
Pasteboard.hasImages().toString()
)
console.log(items)
}, 1000 * 5)
```

**Commands:**

```bash
# Attach the monitor to the running target
frida -U -f com.example.target -l pasteboard-monitor.js --no-pause

# Objection alternative (also an active read on iOS 16+)
objection -g com.example.target explore
#   (com.apple.pasteboard.monitor)

# Compare two representations in one item: seed with a URL and a plain string
# then read back with the hook enabled and observe which representation is consumed.
```

## Multi-representation abuse test

**When to use:** The app appears to validate only one pasteboard representation.

1. Seed the general pasteboard with a benign URL plus a benign plain-text value that differ from each other.
2. Seed a second variant with rich text (RTF/HTML) plus the same plain text.
3. Seed a third variant with an image plus the same plain text.
4. Seed a fourth variant with a custom UTI payload plus the same plain text.
5. Run the target's paste-consuming path in each variant; record which representation the app actually acts on (network request, parser error, opened URL, inserted content).
6. Report a mismatch between the validated and the consumed representation as a pasteboard type-confusion finding.

## Reporting checklist

| Item | Evidence to capture |
|---|---|
| Board surface used | General vs. named vs. unique |
| Read timing | Launch / resume / view-load / explicit user paste |
| Approval prompt behavior | Appeared or not, at which event |
| Content exposure | Canary value leaving the device, or not |
| Metadata exposure | Pattern classification results |
| Write hygiene | `localOnly` present, `expirationDate` present, secret source traced |
| Custom boards | Names, persistence requested, cross-team sharing |
| Representation confusion | Validated vs. consumed representation |
| Tooling caveat | Monitor run kept separate from hook run; note that polling on iOS 16+ is an active read |
