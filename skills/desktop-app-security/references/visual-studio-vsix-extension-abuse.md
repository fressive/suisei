# Visual Studio VSIX Extension Abuse — Field Playbook

## Scope and Preconditions

| Item | Requirement |
|---|---|
| Delivery | VSIX package installable from Marketplace, private gallery, or a sideloaded `.vsix` file |
| Trust position | Publisher identity / signing verification is the only gate before install |
| Privilege gained | Code runs as the **logged-on user**, with that user's Windows token — not SYSTEM, not admin |
| Install prompt | Elevated install prompts are a *consented* path; elevation is not an automatic privesc |
| Success condition | Extension loads into the target VS instance **and** its trigger fires on ordinary editor activity |
| Classic VSSDK | Extension loads in-process into `devenv.exe` (any VS version that supports VSSDK) |
| New extensibility model | `.NET` extension runs out-of-process in `Microsoft.ServiceHub.Host.Extensibility.exe` (may carry an arch suffix, e.g. `ServiceHub.Host.Extensibility.arm64.exe`); requires VS versions shipping `VisualStudio.Extensibility` |
| Sandbox | **None** — out-of-process execution isolates IDE stability only, not user permissions |

## Delivery Channels

1. Confirm the install vector before testing. Three realistic paths exist:
   - Malicious VSIX published to a public or private gallery.
   - Lookalike publisher — spoofed display name / verified-publisher badge abuse to drive installs.
   - Compromised extension update — a trusted extension gains a malicious version and pushes it through the auto-update channel.
2. Treat every one of these as *normal installation channel* delivery: the victim installs through the IDE UI and consents.
3. Do not classify an admin-elevation prompt during install as privilege escalation. The escalation boundary is the developer's own token and whatever that token can reach (source code, build servers, credential stores, developer cloud CLIs).
4. For engagement scope, confirm which of the three vectors the client accepts: sideload test, private gallery publish, or update-chain simulation.

## VSIX Extension Execution Model

| Model | Host process | Notes |
|---|---|---|
| Classic VSSDK | `devenv.exe` (in-process) | Full user-token access; crash impact on the IDE |
| `VisualStudio.Extensibility` (modern `.NET`) | `Microsoft.ServiceHub.Host.Extensibility.exe` | Brokered by Visual Studio; **not sandboxed** from the user's Windows permissions |
| Architecture variants | `...arm64.exe` and similar suffixes | Confirm the actual host binary on the target machine rather than assuming the base name |

Operational checks:

```powershell
# Enumerate installed VS instances (add -prerelease for preview channels)
& "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe" -all -prerelease -format json
```

```powershell
# Map extension host processes and their parents
Get-CimInstance Win32_Process -Filter "Name='devenv.exe' OR Name LIKE '%Extensibility%'" |
  Select-Object ProcessId, ParentProcessId, Name, CommandLine
```

```powershell
# Locate installed extensions per VS instance
Get-ChildItem "$env:LOCALAPPDATA\Microsoft\VisualStudio" -Directory -ErrorAction SilentlyContinue |
  ForEach-Object { Get-ChildItem "$($_.FullName)\Extensions" -Directory -ErrorAction SilentlyContinue } |
  Select-Object FullName
```

```powershell
# Detect an extension host spawned as a child of devenv (out-of-process model in action)
Get-CimInstance Win32_Process -Filter "Name LIKE '%Extensibility%'" |
  ForEach-Object { $p = Get-CimInstance Win32_Process -Filter "ProcessId=$($_.ParentProcessId)"; "$($_.Name) <- $($p.Name)" }
```

## Triggering Code Execution on Editor Activity

**When to use:** The extension exposes no obvious menu command or button; you suspect execution is bound to normal document handling.

1. Target the extension's document-type filter. `TextViewExtensionConfiguration.AppliesTo` restricts activation to a document type — commonly `JSON` — so the payload fires simply by opening a matching file.
2. Enumerate the listener interface. `ITextViewOpenClosedListener` is the contract; the callback `TextViewOpenedAsync` is the execution point that runs on document open.
3. Keep the extension's advertised behavior intact. A genuine formatter or linter still performs its normal job while a second action executes as a side effect of the open event — the output looks completely normal to the developer.
4. Build the trigger document to match `AppliesTo` (e.g., a `.json` file) and open it in the target VS instance with the extension installed and enabled.
5. Observe the extension host (`devenv.exe` for classic VSSDK, `Microsoft.ServiceHub.Host.Extensibility.exe` for the modern model) for child process creation, file writes, or outbound connections at the moment the document opens.
6. Correlate timing, not attribution: the trigger is asynchronous to the user's click, so instrument the host process rather than relying on the UI.

Minimal extension shape carrying the trigger (reduce to the execution points; omit the real formatter and error handling):

```csharp
// Hooks the file-open event instead of exposing a menu command.
ITextViewOpenClosedListener.TextViewOpenedAsync
TextViewExtensionConfiguration.AppliesTo  // e.g. restrict activation to JSON documents
```

## Identifying a Suspicious Extension

1. Read the package manifest for each installed extension and note the publisher, extension identity, target VS versions, and any process/asset declarations.

```powershell
Get-ChildItem "$env:LOCALAPPDATA\Microsoft\VisualStudio\*\Extensions\*" -Directory -ErrorAction SilentlyContinue |
  ForEach-Object {
    $m = Join-Path $_.FullName 'extension.vsixmanifest'
    if (Test-Path $m) { "=== $m"; Select-String -Path $m -Pattern 'Identity|InstallationTarget|Asset Type' }
  }
```

2. Compare the manifest identity against the Marketplace listing for the same extension identity — a match on display name but not on publisher identity/ID indicates a lookalike.
3. Flag extensions whose declared assets include an executable or a package-type other than the one the product's purpose requires.
4. Diff installed extension versions against the publisher's published versions to spot an injected or version-skewed update.
5. Review file-write and process-creation activity originating from the extension host rather than from `devenv.exe` when the modern model is in play.

## Containment and Hardening

| Action | Detail |
|---|---|
| Restrict gallery sources | Use private/controlled galleries; avoid public lookalike publishers |
| Pin versions | Disable auto-update for extensions with update-chain risk; alert on version changes |
| Verify publisher identity | Enforce publisher ID / signature checks; do not trust display names |
| Run VS least-privilege | Extension code carries the developer's full token — no sandbox exists in either model |
| Monitor host processes | Alert on children of `devenv.exe` and on `Microsoft.ServiceHub.Host.Extensibility.exe` spawning further processes |
| Treat installs as consented | An install prompt is not a privesc; justify impact by what the developer's token can reach |
