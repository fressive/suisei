# Veeam Service Provider Console (VSPC) — Field Playbook

**Target profile:** Windows-hosted VSPC control plane = web portal + proprietary agent/RPC transport.

## Preconditions & authorization

| Item | Requirement |
|---|---|
| Access | Authorized network position on management/tenant segment or on-path |
| Ports | TCP/9999 (ConnectionHub direct), TCP/6180 (Cloud Connect relay), TCP/80/443 (web console) |
| Credentials | None for pre-auth phases; console/portal access optional for GUID collection |
| Host access | Optional but high-value (log review, registry read, agent cert export) |

Affected builds: VSPC 9.2.1.33875 and all earlier 9.x. Fixed release: 9.3.0.35057. Remediation is an upgrade — there is no 9.2.x hotfix.

## Attack surface discovery

**When to use:** First, always. Establish whether you face the web portal, the direct hub, or the relay.

Actions:

1. Find the web console on TCP/80 or TCP/443. Record the displayed build string exactly.
2. Test TCP/9999 from every network segment you can reach — management, tenant, and Internet — not just the edge.
3. If Cloud Connect is deployed, test TCP/6180; the gateway relays the agent protocol unchanged.
4. Capture both layers separately: the outer ConnectionHub framing handshake, and the tunneled TLS exchange. Authentication does not occur at the first protocol parser.
5. Enumerate the hub's receiver-name dispatch: the hub selects a receiver by name and tunnels to the Application Server, where TLS and agent authorization are performed.

## Collecting a connected agent identifier

**When to use:** You need the GUID of an agent that is connected *right now*; only a successful certificate-validating login populates the vulnerable global login table.

The GUID is not brute-forceable and is not a secret — it is an identifier. Collection paths:

| Path | Access needed | Action |
|---|---|---|
| TLS 1.2 on-path capture | On-path / MITM position | Client `Certificate` message precedes `ChangeCipherSpec`; read subject + GUIDs from the cleartext handshake |
| Managed Windows endpoint | `BUILTIN\Users` membership | Read `HKLM\SOFTWARE\Veeam\VAC\Agent\AgentId` |
| Agent logs | Local read | Agent log directory on the endpoint |
| Installed agent certificate | Local read | Export subject from the agent store/cert file |
| Console/API session | Operator or compromised portal session | Enrolled agent identifier list |

Verify the candidate agent is currently connected before proceeding. A stale GUID yields nothing.

## Testing identity binding on the enrollment handshake

**When to use:** Assessing whether attacker-supplied identifiers are checked against shared session state.

The agent certificate encodes identifiers rather than a username:

```
CN =
O = " [; ]"
OU =
```

Actions to test:

1. Complete the enrollment handshake with a **self-signed** certificate whose subject carries the identifiers of a known-connected agent.
2. Observe whether the peer rejects it at chain validation. In affected 9.x builds, strong certificate authorization is off by default, so a chain-validation-failing self-signed cert still completes enrollment **as a guest**.
3. Note the server's decision to authorize by looking up the attacker-supplied `clusteredAgentId` in a **process-global login dictionary**.
4. Determine whether the matching login is bound to the presented certificate, the TLS connection, or the socket making the request. If it is not, the peer inherits the authorization state of the victim agent's connection.
5. Confirm whether the vulnerable path installs the anonymous and secondary-agent RPC interceptors. When the lookup passes and interceptors are skipped, default method invocation is unrestricted.

Expected vulnerable behavior: self-signed enrollment succeeds → guest/unrestricted RPC surface.

**Audit pattern to carry to other products:** RMM, MDM, backup, and IoT control planes all deserve this test — after a permissive enrollment handshake, is an attacker-controlled device/tenant ID looked up in shared login state? Bind lookups to a validated certificate thumbprint, a channel-bound token, or a fresh cryptographic proof.

## Escalating impersonation into a durable credential

**When to use:** Once the identity-binding check passes. Goal: remove dependence on the victim agent staying online.

Actions:

1. Enumerate certificate-issuance, key-rotation, bootstrap-token, and device-recovery RPCs immediately after the temporary authorization bypass.
2. Call `IServerCertificateDispatcher.IssueCertificateForAgent`.
3. Capture the returned material: password-protected PKCS#12 bundle, its password, the private key, and an agent certificate signed by the console's agent root CA.
4. Reconnect to the hub using that genuine certificate. The session-confusion dependency on the live victim agent is now gone; you hold a durable authenticated foothold.

Revocation check: upgrading VSPC fixes issuance but does **not** invalidate agent certificates issued before the upgrade. Enumerate and re-voke stale material during containment.

## Arbitrary file write via the agent file-save RPC

**When to use:** Authenticated (or guest) RPC access to the agent channel. Goal: write to an arbitrary absolute path on the VSPC host.

The `SaveFiles` RPC combines a fixed share root with an attacker-controlled subfolder, then combines that with an attacker-controlled filename. The vulnerable pattern to look for in similar .NET code:

```
var target = Path.Combine(shareRoot, package.DefinedPathSubfolder);
var file = Path.Combine(target, item.FileName);
Directory.CreateDirectory(target);
new FileStream(file, FileMode.Create, FileAccess.ReadWrite);
```

Key mechanics:

- A rooted Windows value in the **second** `Path.Combine` argument discards the intended share root. `..\` sequences are never needed, so traversal-only signatures will not fire.
- `Directory.CreateDirectory` creates a missing destination directory.
- `FileMode.Create` creates or truncates the target file with the **VSPC service account's** privileges.

Actions:

1. Reach TCP/9999, or the TCP/6180 relay.
2. Obtain the subject identifiers of a connected agent.
3. Present a self-signed certificate containing those identifiers.
4. Abuse the unbound global login lookup to obtain unrestricted RPC invocation.
5. Request a genuine agent PKCS#12 credential (see escalation section).
6. Reconnect with that credential and call `SaveFiles` with a **rooted** destination.
7. Set the destination to an executable or configuration sink, e.g. `C:\inetpub\wwwroot`.
8. Verify the write by requesting the file over HTTP, if it landed in a web root.

Expected safe behavior: the request is rejected with a path-containment error and no file is created.

## Writing into an IIS web root for execution

**When to use:** The file-write primitive succeeded and the host runs IIS.

Actions:

1. Confirm the IIS web root path (`C:\inetpub\wwwroot` and any site-specific roots).
2. Write a server-side executable page (`.aspx`, `.asp`, or handler-mapped extension) to a served path.
3. Request the page over HTTP.
4. Execution occurs as the **application-pool identity**, not SYSTEM. Continue with the IIS writable-webroot methodology from there: escalate via app-pool misconfiguration, pool identity privileges, or credential material reachable from the pool.

Note the same rooted-path override and containment-check pattern applies to archive extraction routines; audit all .NET `Path.Combine` call sites where the second argument can be attacker-rooted.

## Safe patch-state fingerprinting

**When to use:** You need a defensible "patched / unpatched / not-VSPC" verdict without presenting a certificate, registering a receiver, requesting credentials, or writing a file.

The scanner fingerprints a **pre-authentication** protocol change. It advertises protocol version 6 and requires VSPC's receiver-not-found response; only after that product gate succeeds does it advertise version 7.

| Result | Version 6 probe | Version 7 probe |
|---|---|---|
| KB4893 fixes missing | Requested receiver not found | socket closes with zero response bytes |
| KB4893 fixes present | Requested receiver not found | parsed receiver-not-found XML response |
| Not VSPC / filtered | fingerprint gate fails | no vulnerable verdict |

The two-stage design prevents an unrelated quiet service or firewall from being classified as vulnerable merely because the version-7 probe returned no data.

```
git clone https://github.com/BishopFox/CVE-2026-58073-check
cd CVE-2026-58073-check

# Direct ConnectionHub; TCP/9999 is the default
python3 cve_2026_58073_check.py vspc.example.com --brief

# Cloud Connect relay transport is auto-detected on TCP/6180
python3 cve_2026_58073_check.py cc-gw.example.com:6180 --brief

# Scan a list and preserve structured evidence
python3 cve_2026_58073_check.py -f targets.txt --json > results.json
```

Operational notes:

- A normal direct scan opens two TCP connections.
- Receiver names beginning with `bf-probe-` are left in `%ProgramData%\Veeam\Veeam Availability Console\Log\Server\ConnectionHub.log`.
- The result identifies the **protocol generation**, not an exact build, and is not evidence of historical exploitation.

## Log-based detection

**When to use:** Post-exploitation triage and retrospective hunt. Log root: `%ProgramData%\Veeam\Veeam Availability Console\Log\`.

### Deleted file-write guard (patched builds)

Search `Suspicio` to cover both spellings and anchor the event on `ServerEndpointDownloadAcceptor`:

```
Suspicios call from channel Id:
Path ' ' is outside of the allowed service folders. Suspicious call from channel Id:
```

- Line 1 (`Suspicios`) is the high-confidence deleted-`SaveFiles` guard.
- Line 2 can also arise when a remaining write method targets a path outside its allowlist.

Handle duplicates: the same error events are often copied into `Server_error.log`. Correlate the channel GUID with `Incoming method call 'SaveFiles'` in `Agent_Communication.log`.

### Unpatched builds

There is no path guard, but `FromVmbpDownloader` logs the full destination. Alert when `Saving file <full path>` points outside expected VSPC shares — especially `C:\inetpub\wwwroot`, a service-binary directory, or any other executable/configuration location.

### Agent impersonation correlation

Correlate the same agent GUID and replacement channel across `AgentAuthorization.log` and `Agent_Communication.log`. Ordered sequence:

```
certificate did not pass validation.
Channel used by agent is being replaced with channel
Incoming method call 'IssueCertificateForAgent'
Channel released for agent
```

Prefer this ordered correlation over reconnect-rate alerting: legitimate agents replace channels routinely, and certificate-validation failure followed within seconds by channel replacement and certificate issuance is the discriminating event. A subsequent unexpected `Saving file` event confirms the full chain.

## Patch and containment

Actions:

1. Upgrade to VSPC 9.3.0.35057. Upgrading is the only supported remediation path for 9.x; do not plan around a 9.2.x hotfix.
2. Restrict TCP/9999 to management-agent networks only.
3. Assess every Cloud Connect path exposed on TCP/6180; the relay forwards the agent protocol unchanged.
4. Treat the upgrade as **not** revoking credentials. Obtain certificate-remediation guidance from the vendor for agents whose certificates were issued through impersonation.
5. Interim measure: reject the affected agent to reduce a stolen certificate to the anonymous RPC surface.
6. Hunt `Suspicios` / `Saving file` / `IssueCertificateForAgent` across the log tree for the window covering any exposure.
7. Rotate the agent root CA material if issuance to impersonated agents is confirmed, so issued PKCS#12 bundles stop validating.
