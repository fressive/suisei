# Android Application Pentest Field Playbook — drozer

## Scope and Preconditions

- Target: an installed Android application reachable over ADB from your host.
- Required access: physical device or emulator with `adb` authorized; the target app installed and launchable by the operator (the drozer agent runs inside the app process).
- Host tooling: Python 2 pip, `adb` on PATH, drozer client + agent matched to the same major version (2.4.x pair used below).
- App must not be hardened against `android:debuggable` builds unless you are using a repackaged/debuggable variant; drozer's agent is attached via the on-device "ON" switch and therefore depends on the app being debuggable or the agent being installed as a privileged component.

Sample targets used in the commands below:
- `com.mwr.example.sieve` (Sieve)
- `jakhar.aseem.diva` (DIVA)
- `org.owasp.goatdroid.fourgoats` (GoatDroid)

---

## Installing the drozer Client (Host)

**When to use:** every engagement that starts with a drozer-based triage of an installed app.

1. Install the client wheel and its runtime dependencies:

```
pip install drozer-2.4.4-py2-none-any.whl
pip install twisted
pip install service_identity
```

2. Confirm the binary resolves:

```
drozer --help
```

3. Precondition: the client and the on-device agent must be the same release family; a client newer than the agent fails at handshake.

---

## Installing the drozer Agent (Device)

**When to use:** the target app must host the agent before any module can run.

1. Install the agent APK over ADB (agent is a separate helper app that injects into the target):

```
adb install drozer.apk
```

2. Forward the agent port so the host client can reach the device socket:

```
adb forward tcp:31415 tcp:31415
```

3. Launch the drozer agent app on the device and press the bottom "ON" toggle; the agent listens on port `31415`.

4. Connect from the host:

```
drozer console connect
```

5. Sanity check inside the console — an empty `list` output means the session lacks the target app context and you must relaunch the target under the agent:

```
dz> list
```

---

## Console Essentials

**When to use:** immediately after connecting, to learn which module families are available for the current session.

| Command | Purpose |
| --- | --- |
| `list` | Enumerate runnable modules; modules the session lacks permission for are hidden |
| `help MODULE` | Show usage and arguments of one module |
| `run MODULE` | Execute a module |
| `shell` | Interactive Linux shell on the device in the agent's context |
| `clean` | Remove drozer temporary files left on the device |
| `load` | Execute a file of drozer commands in sequence |
| `module` | Fetch and install additional modules from the Internet |
| `set` | Set a variable passed as an env var to spawned shells |
| `unset` | Remove a previously set variable |
| `payload` | List available exploit payloads (`drozer payload list`) |
| `exploit` | List or build exploits (`drozer exploit list`) |

Batch approach: record the discovery commands in a file and replay them with `load` instead of retyping.

---

## Package Discovery

**When to use:** you know the app's display name or a fragment of its package name but not its exact identifier.

1. Filter by a substring of the package name:

```
dz> run app.package.list -f sieve
com.mwr.example.sieve
```

2. Pull full metadata — data directory, APK path, UID/GID, shared libraries, used and defined permissions:

```
dz> run app.package.info -a com.mwr.example.sieve
```

3. Map the attack surface — exported activities, broadcast receivers, content providers, services, and the debuggable flag:

```
dz> run app.package.attacksurface com.mwr.example.sieve
```

4. Triage the surface output:

| Surface entry | Why it matters |
| --- | --- |
| Activities exported | Authorization guarding the component can be bypassed by launching it directly |
| Broadcast receivers exported | Intent handler may act on attacker-supplied extras without user interaction |
| Content providers exported | Direct data access, possible SQL injection or path traversal in the query |
| Services exported | Message handler may trust `msg.what`/`msg.arg1`/`msg.arg2` from any caller |
| is debuggable | Runtime attach, breakpoints, and value tampering are possible |

5. Dump the manifest for a full permission/component map:

```
dz> run app.package.manifest jakhar.aseem.diva
```

---

## Exported Activity Testing

**When to use:** `app.package.attacksurface` reports exported activities, or the manifest shows `android:exported="true"` on an activity.

1. List the exported activities of a package:

```
dz> run app.activity.info -a com.mwr.example.sieve
```

2. Start a component directly, bypassing any in-app authorization gate:

```
dz> run app.activity.start --component com.mwr.example.sieve com.mwr.example.sieve.PWList
```

3. Equivalent launch from the host with ADB (useful when the app must be started before the agent is reachable):

```
adb shell am start -n com.example.demo/com.example.test.MainActivity
```

4. Read the activity's exported flag in `AndroidManifest.xml` for the target activity; treat any activity guarded only by UI state or a local check as a bypass candidate.

---

## Content Provider Testing

**When to use:** the attack surface reports exported content providers, or the app stores credentials/data in a provider.

1. Enumerate providers and their URIs/permissions:

```
dz> run app.provider.info -a com.mwr.example.sieve
```

2. For each provider, list readable tables/columns from the manifest and from the provider info output.

3. Query the provider. Use the module's help to confirm argument names for the installed version:

```
dz> help app.provider.query
```

4. Test for missing path validation (path traversal in the URI):

```
dz> run app.provider.read --uri content://<authority>/../databases/<db>
```

5. Test for injection by passing a selection expression in place of a benign literal; compare the response for a valid row against the injected condition:

```
dz> run app.provider.query --uri content://<authority>/table --projection _id --selection "_id='1' OR '1'='1'"
```

6. Write/delete checks against exported providers with a non-destructive path first (empty or non-existent selection) to confirm write access before touching real rows:

```
dz> run app.provider.delete --uri content://<authority>/table --selection "_id=-1"
```

7. Confirm behavior differences between a call from the app's own UID and a call from the agent/shell context.

---

## Service Testing

**When to use:** the attack surface reports exported services, or the manifest declares a service without a `permission` attribute.

1. List services with their required permissions:

```
dz> run app.service.info -a com.mwr.example.sieve
```

2. A `Permission: null` line means any app on the device can bind/send to the service.

3. Check the service implementation's `handleMessage` and `onBind` code paths to learn which fields the handler trusts.

4. Send a message. Argument order is `msg.what`, `msg.arg1`, `msg.arg2`; `--extra` populates `msg.replyTo`, and `--bundle-as-obj` delivers the extras as an object:

```
dz> run app.service.send com.mwr.example.sieve com.mwr.example.sieve.AuthService --msg 2354 9234 1 --extra string com.mwr.example.sieve.PIN 1337 --bundle-as-obj
```

5. Related lifecycle modules:

```
dz> run app.service.start com.mwr.example.sieve com.mwr.example.sieve.AuthService
dz> run app.service.stop com.mwr.example.sieve com.mwr.example.sieve.AuthService
```

6. Read the drozer help for the exact flags of the installed version before sending structured payloads:

```
dz> help app.service.send
```

---

## Broadcast Receiver Testing

**When to use:** the attack surface reports exported receivers, or the app reacts to system/app broadcasts carrying sensitive extras.

1. List all receivers known to the session:

```
dz> run app.broadcast.info
```

2. List receivers for one package (a negative result confirms the package declares none):

```
dz> run app.broadcast.info -a jakhar.aseem.diva
```

3. Compare with a well-known app to see the expected output shape and permission attributes:

```
dz> run app.broadcast.info -a com.google.android.youtube
```

4. Review each receiver's `onReceive` implementation for extras it trusts (phone numbers, message bodies, tokens, intents).

5. Send a crafted broadcast to an exported receiver:

```
dz> run app.broadcast.send --action org.owasp.goatdroid.fourgoats.SOCIAL_SMS --component org.owasp.goatdroid.fourgoats.broadcastreceivers SendSMSNowReceiver --extra string phoneNumber 123456789 --extra string message "Hello mate!"
```

6. Modules for this family:

| Module | Purpose |
| --- | --- |
| `app.broadcast.info` | List receivers and their required permissions |
| `app.broadcast.send` | Deliver a broadcast with attacker-controlled extras |
| `app.broadcast.sniff` | Register a receiver that logs matching intents |

7. `app.broadcast.sniff` requires a broadcast permission on the device; if registration is refused, run it as a privileged install.

---

## Debuggable Application Assessment

**When to use:** `app.package.attacksurface` prints `is debuggable`, or you need runtime state (keys, decrypted buffers, tokens).

1. Enumerate all debuggable packages on the device:

```
dz> run app.package.debuggable
```

2. Confirm the flag in the manifest of the target app (`android:debuggable="true"`); a production build should never ship it.

3. Consequences to verify: attach a Java debugger to the running process, set breakpoints, step execution, read and modify variable values at runtime.

4. Correlate with the attack surface: a debuggable app plus exported components generally means exported-component bypasses can be exercised with full runtime visibility.

---

## Cleanup

**When to use:** end of an engagement module, before handing the device back.

1. Remove drozer's temporary files from the device:

```
dz> clean
```

2. Remove the port forward:

```
adb forward --remove tcp:31415
```

3. Uninstall the agent and any helper packages installed for the test:

```
adb uninstall <drozer.agent.package>
```

---

## Quick Triage Checklist

| Step | Module | Expected signal |
| --- | --- | --- |
| Enumerate packages | `app.package.list` | Target package name |
| Pull metadata | `app.package.info` | Permissions, data dir, APK path |
| Map surface | `app.package.attacksurface` | Exported components, debuggable flag |
| Read manifest | `app.package.manifest` | Full component/permission list |
| Activities | `app.activity.info`, `app.activity.start` | Unauthorized component launch |
| Providers | `app.provider.info`, `app.provider.query` | Data exposure, injection, traversal |
| Services | `app.service.info`, `app.service.send` | Unauthenticated message handling |
| Receivers | `app.broadcast.info`, `app.broadcast.send` | Extras-driven side effects |
| Debug | `app.package.debuggable` | Runtime attach surface |
