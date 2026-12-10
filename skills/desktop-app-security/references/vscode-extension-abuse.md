# VS Code Extension Drop-Share Execution

## Scope and Preconditions

| Item | Requirement |
|---|---|
| Delivery mechanism | Writable SMB drop share consumed by a deployment job, or a user who installs from it |
| Trigger | Another user or automation installs the `.vsix` into VS Code |
| Runtime | VS Code (Electron/Node extension host), version compatible with `engines.vscode` |
| Access needed (write) | Attacker account with **write** to the drop share |
| Access needed (read) | Low-privileged account with only **read** on the share |
| Not sufficient | Writing a `.vsix` to the share alone executes nothing |

Visual Studio / VSSDK extensions use the same `.vsix` container but a different manifest and runtime; use the Visual Studio VSIX abuse procedure instead.

## Confirm Preconditions

**When to use:** Before building anything, verify the target editor version, the share path, and whether the deployment job actually synchronizes or installs from the share.

Actions:

1. Identify the consuming VS Code version on the target host.
2. Confirm the drop share is writable by the account you hold.
3. Confirm the consuming job or user installs extensions from that share (sync vs. manual install).
4. Record which account performs the install — the extension's `activate()` inherits *that* user's privileges, not yours.
5. Distinguish the two accounts: the low-privileged starting account may only have read; the restored/other account supplies write.

```powershell
# Version and extension list on target
code --version
code --list-extensions
```

## Build a Minimal Activation Extension

**When to use:** You need a package that runs code automatically once installed, without user interaction.

Actions:

1. Scaffold a TypeScript extension with the official generator.
2. Install `@types/vscode` matching the target API version (build-time type compatibility only; not an install-time gate).
3. Install the packaging tool `vscode/vsce`.
4. Declare an activation event that fires on its own — `onStartupFinished`.
5. Set `engines.vscode` to the target version range.
6. Implement `activate()` to run the intended Node.js action; keep `deactivate()` as a no-op.
7. Package to `.vsix`.

```bash
npx --package yo --package generator-code -- yo code
npm install --save-dev @types/vscode@^1.118.0
npm install -g @vscode/vsce
vsce package
code --install-extension ./example-0.0.1.vsix   # local test before delivery
```

Required manifest fields for VS Code 1.118:

```json
{
  "activationEvents": ["onStartupFinished"],
  "engines": { "vscode": "^1.118.0" },
  "devDependencies": { "@types/vscode": "^1.118.0" }
}
```

## Prove Execution From the Extension Host

**When to use:** Validate the package runs under the expected account before sending it to the drop share.

Actions:

1. Keep a harmless test action in `activate()` until activation is confirmed in the target session.
2. Launch the editor with the extension installed and enabled.
3. Confirm output appears in the extension host log.
4. Only then replace the test action with the real payload.
5. Reinstall the rebuilt `.vsix` and re-verify — `onStartupFinished` fires only when the editor actually starts.

```typescript
import { execFile } from 'node:child_process';
export function activate() {
  execFile('cmd.exe', ['/c', 'whoami'], (_err, stdout) => {
    console.log(stdout);
  });
}
export function deactivate() {}
```

Windows host check:

```powershell
code --install-extension ./example-0.0.1.vsix
```

## Deliver via the Drop Share

**When to use:** The consuming deployment job installs extensions from the share you can write to.

Actions:

1. Package and locally test the final `.vsix` (see previous section).
2. Copy the `.vsix` onto the writable drop share.
3. Verify read/write from your account and confirm the file landed intact.
4. Wait for the consuming job to sync/install.
5. Confirm on the target that the extension is installed and enabled.
6. Validate execution in the installing account's session, not your own.

```powershell
copy .\example-0.0.1.vsix \\<host>\<share>\example-0.0.1.vsix
dir \\<host>\<share>\example-0.0.1.vsix
```

Verification on the installing host:

```bash
code --list-extensions
code --version
```

## Constraints and Failure Modes

| Constraint | Effect |
|---|---|
| `engines.vscode` mismatch | Extension installs but is disabled/unusable; fix the version range |
| `onStartupFinished` requires editor startup | No trigger in a headless/session-less context |
| Extension must be installed and enabled | Presence in the share is not installation |
| Extension must be activated | Not evidence of execution until `activate()` runs |
| Only write access to the share | Sufficient for delivery, no execution until install |
| VS Code only | Visual Studio extensions need the separate VSIX procedure |
