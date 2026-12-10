# iOS App Intents & Shortcuts Field Playbook

**Scope:** Alternate entry points into an iOS app's business logic — App Intents, App Shortcuts, App Entities, legacy SiriKit, and donated activities. The core question is not "does the action exist" but "does the alternate entry point skip the app's own authorization, or leak data through system surfaces (Shortcuts results, Siri, Spotlight, widgets, Lock Screen, Control Center)."

**Preconditions / scope notes**
- Source or IPA required for static enumeration; a physical device is required for locked-state testing (Siri, Lock Screen control, Control Center control). Simulators do not reproduce lock-state behavior.
- A second test account on the same app is required for cross-account entity testing.
- App must be installed and discoverable in Shortcuts for UI-ground-truth enumeration.
- The intent/extension still runs in the app's or extension's sandbox with the app's entitlements. No entitlement bypass is assumed here; the attack is logic and authorization, not sandbox escape.

---

## Enumerate Callable App Intents

**When to use:** First step on any target that ships App Intents, App Shortcuts, widgets, controls, or a SiriKit extension. Establish ground truth for what is actually invocable before testing behavior.

| Step | Action | Command / Method |
|---|---|---|
| 1 | With source: grep intent definitions, entity types, policies, execution modes | `rg -n 'AppIntent\|AppShortcutsProvider\|AppEntity\|EntityQuery\|authenticationPolicy\|supportedModes\|requestConfirmation\|INExtension\|INInteraction\|isEligibleForPrediction' /path/to/source` |
| 2 | With IPA only: list app + extension bundles and plists | `unzip -l target.ipa \| grep -E 'Payload/.*(\.appex/\|Info\.plist$)'` |
| 3 | Pull intent metadata from the binary's intent definition plist | `plutil -p <App>/IntentDefinition.plist` ; also inspect `Info.plist` for `INIntentsRestrictedWhileLocked` |
| 4 | Ground truth: read the installed app's action list | Shortcuts → Apps → *app name* → action list (record every exposed action and its parameter slots) |
| 5 | Ground truth #2: Siri donation list | Siri → "App Shortcuts" / ask Siri for *app name* actions; also check Spotlight suggestions |
| 6 | Trace each action's execution path | Read `perform()`; follow `EntityQuery.entities(for:)` / `search` / `suggestedEntities()` into the shared service the in-app UI calls |

**Interpretation notes**
- A string match in a binary is not proof of callability. The Shortcuts/Siri listing plus a successful `perform()` is.
- For each action, record: parameter names/types, whether it accepts an entity ID, execution mode (`supportedModes`: foreground / background / background-with-app-running), and `authenticationPolicy`.
- Record which account owns each entity identifier and **where** the authorization check happens. If it runs after parameter/entity resolution rather than at UI construction, the intent path is the suspect surface.
- An `EntityQuery` resolving a valid identifier is *not* an authorization decision.

---

## Test the Alternate Entry Point vs. the In-App UI

**When to use:** After the action inventory. Establishes whether the same business operation behaves differently when reached through the system.

1. Build a Shortcuts workflow that calls the app's action with minimal parameters. Confirm the action runs and produces a result.
2. Execute the workflow in three states:
   - app foregrounded (baseline)
   - app backgrounded / terminated
   - app's in-app lock active (passcode/biometric gate, account switch, "require auth on launch")
3. Execute it after logout, and after switching to a second account.
4. Compare **result content** and **side effects** (server-side writes, notifications, background jobs) against the identical operation performed in the app UI.
5. Vary every editable parameter and every entity selection. Include empty, malformed, out-of-range, and overlong values.
6. Record divergences: action succeeds while UI blocks it; action mutates state the UI would have refused; result returns more fields than the UI displays.

**Shortcut-building notes**
- Shortcuts exposes an action's parameter schema for inspection; use it to enumerate accepted types and entity queries.
- Chain the action's output into a second action (e.g., a text field, a share sheet, a mail draft) to test whether returned identifiers or field values are reusable elsewhere.

---

## Cross-Account Entity IDOR via Entity Selection

**When to use:** The app has server-backed user data exposed as App Entities (documents, contacts, accounts, transactions, devices) and you have two test accounts.

1. Sign in as **Account A** on the device. Enumerate entity IDs surfaced by the action (Shortcuts parameter picker, Siri utterance, Spotlight results, `suggestedEntities()` output).
2. Capture a raw entity ID for account A's data. Sources:
   - Shortcuts entity picker: select the item, then inspect the action in the workflow and read the underlying value
   - App-side: dump the entity payload from network traffic or `NSUserDefaults`/container caches for `AppEntity` records
   - Spotlight/`CSSearchableItem` index entries
3. Switch the device to **Account B**. Do not log A out if the target stores identifiers locally — leave A's stale IDs in place if possible.
4. Invoke the action with the **Account A** entity ID while B is active. Try each of:
   - the ID pasted as a plain text/URL parameter
   - the entity re-resolved via a query executed under B (does the query return A's items?)
   - the ID delivered via Siri/Spotlight suggestion selection made under A but confirmed under B
5. Classify the result:
   - **Broken auth** — A's data returned or A's object mutated while B is authenticated.
   - **Stale cache** — A's identifier accepted, content is A's (cached locally, never revalidated server-side).
   - **Properly denied** — handler resolves the ID, then rejects it because B may not use it. This is the expected safe behavior.
6. Repeat with the app **killed** so no in-memory session state can mask a missing server-side check.

**Preconditions:** two accounts with distinct data; server-side endpoint that accepts a client-supplied entity ID (confirmed by observing the request in traffic).

---

## Locked-Device Execution

**When to use:** The app declares actions, widgets, controls, or interactive notifications. Determines whether a state-changing or data-returning action completes while the phone is locked.

1. Read the intent's `authenticationPolicy` in source:
   - `.alwaysAllowed` — permitted while locked
   - `.requiresAuthentication` — device unlock required
   - `.requiresCurrentDeviceAuthentication` — Face ID / Touch ID required
   - `.supportsAttached` — behavior depends on device state
2. Note the default: custom intents default to `.alwaysAllowed`. Schema-backed intents may inherit a stricter policy — **verify actual behavior rather than assuming one default for every action**.
3. On a physical device:
   - enable the app's action as a **Lock Screen control** (Settings → Wallpaper → Lock Screen → Controls) or **Control Center control**
   - configure the action for **Siri invocation** (Settings → Siri & Search → the app; enable in locked state)
4. Lock the device (do not unlock). Invoke via each surface:
   - Lock Screen / Control Center control
   - Siri voice invocation (works while locked)
   - Spotlight suggestion execution without unlock
   - interactive notification action
5. Observe, before unlocking:
   - is sensitive data **spoken** by Siri or **rendered** on screen (glanceable on the Lock Screen)?
   - does a state-changing action complete (message sent, record deleted, payment initiated)?
   - does the action require a separate confirmation, and can it be satisfied from the Lock Screen?
6. Compare each action's result to its `authenticationPolicy` declaration. A `.requiresAuthentication` action that still runs or leaks data is a finding; an `.alwaysAllowed` action leaking data is a configuration/design finding.

**Preconditions:** physical device, Siri enabled and configured for the target app, device passcode set, app installed and actions published.

---

## Confirmation Bypass and Destructive Actions

**When to use:** The app exposes destructive, irreversible, or externally visible actions (send message, share file, place order, delete account, transfer funds, invite user).

1. Identify the side effect and whether it is reversible.
2. Determine if `requestConfirmation()` (or an equivalent in-app step) is invoked **before** the side effect:
   - read `perform()` for the confirmation call and its placement relative to the side-effecting call
   - check the confirmation dialog's `confirmationTitle` / `requestConfirmation` result for anything that leaks sensitive data into the Lock Screen or Spotlight
3. Test confirmation bypass paths:
   - invoke with `authenticationPolicy` set to allow locked execution — does confirmation still appear?
   - supply `authenticationPolicy` / `requestConfirmation` continuation values directly through the Shortcuts action's parameters rather than the UI
   - chain the action in a Shortcuts workflow and let the workflow run unattended; does the system prompt appear at all?
   - invoke the same underlying endpoint via the app's own API with the confirmation token omitted or replayed
4. Check whether the confirmation can be satisfied without a second factor, and whether a **failed** confirmation still leaves partial side effects (e.g., a record created before the dialog, a notification enqueued).
5. Verify the confirmation is enforced server-side, not only client-side: replay the side-effecting request without the confirmation parameter.

---

## Data Leakage Through System Surfaces

**When to use:** Any target with App Entities, widgets, Spotlight indexing, or Siri results.

1. Enumerate returned values of each action. For every returned field, note:
   - is it displayed in the Shortcuts result view (visible on the Lock Screen / in a widget)?
   - is it spoken by Siri?
   - is it indexed into Spotlight as a `CSSearchableItem` (readable by any app, and by the user from the Lock Screen)?
   - is it written into a widget timeline cache on disk?
2. Inspect entity display metadata: `displayRepresentation`, `EntityDisplayRepresentation`, `DisplayRepresentation(title:subtitle:image:)` — subtitles and images often carry identifiers, emails, balances, or titles.
3. Inspect Spotlight results and widget timelines for fields the in-app UI would not surface (internal IDs, email, phone, account number, absolute paths).
4. Test whether a returned value can be **chained** into another app's action (Mail body, Notes, Messages, Files) without the user retyping it — this turns a read leak into an exfiltration channel.
5. Check `isEligibleForPrediction` and the donation/suggestion APIs: donated `NSUserActivity` and `INInteraction` metadata can surface in Spotlight, Siri suggestions, and the "resumption" UI.
6. Check local persistence of results: cached widget timelines, `NSUserDefaults`, app group containers, and shared `UserDefaults(suiteName:)` if the extension shares one with other apps.

---

## Legacy SiriKit and Donated Activities

**When to use:** Target ships an Intents extension, or appears in Siri/Shortcuts via `NSUserActivity` donations rather than App Intents.

1. Enumerate the Intents extension bundle:
   ```bash
   unzip -l target.ipa | grep -E '\.appex/'
   plutil -p Payload/*.app/PlugIns/*.appex/Info.plist | grep -A20 'INIntents'
   ```
2. Extract the intent class list and the `INIntentsRestrictedWhileLocked` array in the extension's `Info.plist`. Actions listed there **cannot** be handled while locked — verify they in fact fail rather than falling back to another path.
3. Find `INInteraction` donation code and `NSUserActivity` creation points. For each donation, record the activity type, title, and any userInfo payload.
4. Test each donated activity:
   - can the activity be resumed from Spotlight/Siri without in-app auth?
   - does the userInfo payload surface sensitive fields in Spotlight metadata or in the shortcut suggestion preview?
   - does resuming it bypass the app's lock screen or re-authentication requirement?
5. Re-run the locked-device, cross-account, and confirmation tests for every legacy action found.

---

## Static Triage Cheatsheet

**When to use:** Quick pass before touching a device; decides where to focus.

| Signal | Where | What it suggests |
|---|---|---|
| `authenticationPolicy` absent / `.alwaysAllowed` | intent source | Locked-device execution allowed |
| `requestConfirmation()` absent | intent source | Destructive action may run without prompt |
| `supportedModes` includes background | intent source | Runs with app terminated; test cold-start side effects |
| `EntityQuery` present, handler takes entity ID | intent source | Candidate IDOR surface |
| `EntityQuery` with `suggestedEntities()` | intent source | Entity list may leak titles/identifiers to system surfaces |
| `INIntentsRestrictedWhileLocked` present | extension `Info.plist` | Locked-behavior contract to verify |
| `DisplayRepresentation` with rich subtitle | intent source | Metadata leak into Spotlight/Siri |
| Widget / control target | bundle list | Alternate UI entry with its own refresh trigger |
| App group / shared container | entitlements | Cross-extension data path to audit |

```bash
# Quick bundle-level triage
unzip -o target.ipa -d ipa_out >/dev/null
find ipa_out -name 'Info.plist' | while read -r p; do
  echo "== $p"; plutil -p "$p" | grep -Ei 'intent|widget|extension|appgroup|appex'
done
rg -n 'authenticationPolicy|requestConfirmation|supportedModes|DisplayRepresentation|EntityQuery|INInteraction|NSUserActivity' ipa_out
```
