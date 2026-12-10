# Electron Auto-Update Trust Boundaries

## Scope and trust graph

Treat the updater as a remote-code-execution boundary. Map the full graph before testing:

| Component | What it decides | Failure impact |
|---|---|---|
| Release index (feed URL) | Which version is "latest" | Attacker-controlled selection |
| Per-version metadata (e.g. `latest.yml`) | URL, expected hash, channel | Artifact substitution |
| Download artifact | Executable bytes | Arbitrary code execution |
| Detached signature | Authenticity of manifest/artifact | Forgery passes as trusted |
| Embedded verification key | Root of trust | Key reuse / channel confusion |
| Cache directory | Reuse of old downloads | Rollback to known-vulnerable build |
| Temp/staging path | Where verified bytes are written | TOCTOU swap |
| Installer | Privilege boundary (privileged helper) | Escalation to root |

Do not treat "the final `.app` is signed" as a complete answer; signature validity is only one node.

## Static triage of the updater

**When to use:** First step on any Electron desktop app with auto-update, before dynamic testing.

Actions:

1. Extract the asar archive.
2. Grep for updater entry points and feed configuration.
3. Grep for verification primitives and filesystem staging behavior.
4. Check for insecure flags and downgrade allowances.

```bash
npx asar extract /path/to/app.asar /tmp/app-src
rg -n 'autoUpdater|electron-updater|setFeedURL|latest\.yml|allowInsecureTLS|downgrade' /tmp/app-src
rg -n 'sha(256|512)|ed25519|verify|signature|version|mkdtemp|chmod|rename' /tmp/app-src
```

Flag findings:

| Finding | Meaning |
|---|---|
| `allowInsecureTLS` | TLS validation weakened; metadata can be tampered in transit |
| `downgrade` / `allowDowngrade` | Rollback may be accepted silently |
| `setFeedURL` to `http://` | Unencrypted metadata path |
| No `sha512`/signature check | Artifact authenticity not enforced |
| `latest.yml` + `latest-mac.yml` only, no `.blockmap` | Partial diff support; check for partial-update patching trust |

**Precondition:** `asar` and `rg` available; the `.asar` path must be readable (app installed for the current user or elevated). A packaged app with `asar` integrity disabled may not extract cleanly — fall back to `rg` directly on the bundle directory.

## Runtime trace of download-to-install

**When to use:** You need proof of which paths and files are touched, and whether verification and installation use the same pathname.

Actions:

1. Start the app, trigger the update check (usually launch, or an explicit "Check for Updates" menu item).
2. Trace filesystem operations for the app PID.
3. Filter for update-related artifacts.
4. Note the staging directory (name, owner, mode) and the file opens performed by the installer.

```bash
sudo fs_usage -w -f filesystem "$PID" | rg -i 'update|latest|\.ya?ml|\.zip|\.dmg|tmp'
```

Look for:

- A path opened once for reading/verifying, then reopened by the installer.
- Staging dir created with `mkdtemp` then `chmod 0777`/`0755` (world- or group-writable).
- Files written into `/tmp` or a shared per-user cache without exclusive ownership.
- Installer invoked via `sudo`, `pkexec`, a `SMJobBless` privileged helper, or an AppleScript/`osascript` shell-out.

**Precondition:** `fs_usage` requires root and macOS (or `sysdig`/`bpftrace` on Linux). `$PID` must be the running app, not the installer.

## Rollback / replay test

**When to use:** The app persists a "last seen version" or not — always test this; it is the cheapest RCE-adjacent bypass.

Actions:

1. Capture the live feed responses and the metadata for a known-good release.
2. Replay the older manifest and its still-valid signed artifact, with the version field lowered.
3. Force the client to consider the replayed version newer (server response ordering, local clock skew, cache reset of the version floor).
4. Observe: does the client install the downgraded build?

Expected secure behavior: the client rejects any version below a **persistent monotonic floor** (stored locally, protected against simple deletion), unless an authenticated recovery policy explicitly authorizes a rollback.

Fail condition: the older build installs.

**Precondition:** the signed artifact and its signature for the older release must still be retrievable (archived feed, CDN cache, or your own mirror serving the original bytes). Signature validity alone grants no freshness.

## Metadata / artifact substitution test

**When to use:** To determine whether the *selection* logic is authenticated, not just the artifact.

Actions:

1. Intercept the update check and archive every response (feed index, per-version metadata, artifact, detached signature).
2. Mutate **one field at a time**, keeping signatures/artifacts otherwise intact:
   - version string
   - download URL (point at a locally hosted file)
   - expected hash (`sha512`) in metadata
   - artifact bytes
   - detached signature file
3. Cross-mix releases: serve a valid artifact + valid signature from release A with metadata for release B.
4. Compare which mutations are rejected and at which stage (fetch abort vs. verification failure vs. silent install).

Fail condition: any single-field mutation results in an install of unverified bytes.

Key point: if the release metadata is unsigned, TLS or a signed final executable does **not** stop a compromised origin or CDN from rewriting the selection logic.

## Signed channel confusion

**When to use:** When the app ships alpha/beta/dev/nightly builds or uses one signing key across environments.

Actions:

1. Enumerate channels and feeds present in the bundle (`latest.yml`, `alpha.yml`, `beta.yml`, `dev-mac.yml`, environment-specific feed URLs).
2. Take a legitimately signed non-production artifact.
3. Serve it through the production feed: publish it at the production URL/filename, or point production metadata at it, keeping the signature untouched.
4. Observe whether the production client accepts it.

Expected secure behavior: production identity/channel is part of the authenticated policy, or production uses a **separate trust root** from alpha/beta/dev.

Fail condition: production installs a non-production-signed build, or accepts it because verification is signer-only with no channel/environment binding.

**Precondition:** a signed non-production artifact must exist and be fetchable (release archive, CI output, or a mirror you control).

## Temporary-file TOCTOU test

**When to use:** When verification reads a file by path and the installer later re-opens the same path.

Actions:

1. Identify the staging path pattern and the verification routine (grep for `mkdtemp`, `writeFile`, `rename`, `readFileSync` around the hash check).
2. Determine the sequence: download → write → verify → install.
3. Check whether the verified file is the same inode/handle the installer consumes.
4. Race the swap: between verification and installation, rename the verified file aside and place a different payload at the original path (or replace it via the staging dir's permissions).
5. Observe whether the substituted bytes get installed.

Expected secure behavior: the installer consumes the **already-verified open file descriptor** (or an equivalent immutable handle/object), not a re-resolved pathname. A `0700` staging directory narrows access but does **not** make the two operations atomic.

Fail condition: unverified bytes reach the installer.

## Cache reuse test

**When to use:** Whenever the updater keeps downloaded artifacts between runs.

Actions:

1. Locate the cache path (macOS: `~/Library/Caches/<bundle-id>/`, `~/Library/Caches/<app-name>-updater/`; Linux: `~/.cache/<app>/`; Windows: `%LOCALAPPDATA%\<app>\`).
2. Inspect ownership and mode; look for group/world-writable entries or world-readable signed artifacts.
3. Place a known artifact in the cache and confirm the client installs it without re-verification.
4. Test symlink/hardlink substitution in the cache path.

Fail condition: the client installs a cached artifact without re-verifying against current metadata, or accepts a pre-planted cache entry.

## macOS installer and code-signing follow-on

**When to use:** The update flow reaches a privileged helper, an installer package, or the app is redistributed with a signing identity.

Actions:

1. Determine whether the update invokes a privileged helper or runs an installer script.
2. Check for unsigned/adhoc-signed helpers, world-writable helper paths, and `PATH`-relative invocations.
3. Inspect code-signing validity: designated requirement, hardened runtime, entitlements.
4. Check whether the signed bundle's resources (`app.asar`, native modules, `Info.plist`) are covered by the signature, and whether nested code is signed.

```bash
codesign -dvvv --entitlements - /Applications/MyApp.app
codesign --verify --deep --strict --verbose=4 /Applications/MyApp.app
```

Fail condition: helpers or nested resources execute without signature enforcement, or verification is signer-only with no requirement pinning.

## Reference-design property checklist

**When to use:** To score a target's updater after the dynamic tests. Note that the reference design below is a **research reference implementation, not a production-ready package** — use it as a checklist, not a dependency.

| Required property | How to check |
|---|---|
| Unambiguous signed representation binding artifact digest to canonical version **and** release environment | Inspect the signed message construction; verify channel is included, not just version |
| Digest algorithm strength | Prefer SHA-512 artifact digest stored in signed metadata; SHA-256 acceptable for the signed message |
| Signature algorithm | Embedded Ed25519 public key pinned in the app; key not fetched at runtime |
| Downgrade disabled by default | Grep for downgrade flags; confirm a minimum accepted version is enforced |
| Authorized rollback policy | Rollback requires an authenticated, signed authorization, not a config toggle alone |
| Production/non-production separation | Distinct keys or distinct channels with authenticated policy |
| Verified-handle install | Installer consumes the open FD / immutable object from the verification step |
| TLS | `allowInsecureTLS` not enabled; feed served over HTTPS with valid chain |

Secure design summary: authenticate **both** selection metadata and artifact bytes — a signed manifest (version + URL + SHA-512 digest + environment) verified against a pinned embedded Ed25519 public key, with the signed message derived from SHA-256(file) plus the version, and installation from the already-verified handle.

## Reporting checklist

| Test | Evidence to capture |
|---|---|
| Rollback/replay | Replayed manifest + artifact, client install log, floor state file |
| Metadata substitution | Archived responses, one-field mutation diffs, client verdict per mutation |
| Channel confusion | Non-production artifact served via production feed, install result |
| TOCTOU | Staging dir mode/owner, `fs_usage` trace, swapped payload install result |
| Cache reuse | Cache path contents, install without re-verification |
| Installer boundary | Helper path, entitlements, `codesign` output |

Remediations to recommend, in priority order:

1. Pin the verification key in the binary; verify metadata and artifact independently.
2. Bind version, digest, and environment/channel into the signed message.
3. Enforce a persistent monotonic minimum version; require signed authorization for rollback.
4. Install from the verified open handle; use a private `0700` staging dir with atomic rename.
5. Remove `allowInsecureTLS`; require HTTPS for all feeds.
6. Use separate keys/trust roots per release channel.
7. Sign nested code and helpers; enforce a pinned designated requirement.
