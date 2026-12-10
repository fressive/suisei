# Telerik UI for ASP.NET AJAX — Unsafe Reflection via `WebResource.axd` (`type=iec`)

## CVE-2025-3600 — Pre-Auth Constructor Execution / DoS / RCE

**Component:** `Telerik.Web.UI.WebResource.axd`, Image Editor cache handler (`type=iec`)
**Class:** Unsafe reflection → `Type.GetType()` → `Activator.CreateInstance()` before interface validation
**Exposure:** Pre-authentication on most deployments that wire the handler
**Fixed in:** Telerik UI for ASP.NET AJAX **2025.1.416** (released 2025-04-29)

---

## When to use

Use this playbook when any of the following is true:

- Target is an ASP.NET / IIS-hosted application and the client is unsure whether Telerik UI for ASP.NET AJAX is deployed.
- `GET /Telerik.Web.UI.WebResource.axd` returns anything other than 404/403.
- Target stack shows Sitecore, Sitefinity, DNN, Umbraco, or another CMS/enterprise app that bundles Telerik Web.UI.
- Goal is pre-auth DoS, pre-auth code execution, or quick non-invasive version triage of the shared `Telerik.Web.UI.dll`.

Do **not** assume a 404 on the root page or login page means Telerik is absent — the handler is frequently exposed without any Telerik string in default HTML.

---

## Preconditions

| Requirement | Detail |
|---|---|
| Network access | Unauthenticated HTTP(S) to the application root |
| Handler wired | `web.config` `<handlers>`/`system.webServer` mapping to `Telerik.Web.UI.WebResource.axd` |
| Query params | `type=iec`, `dkey=1`, `prtype=<assembly-qualified type>` |
| `prtype` resolvable | Type must be resolvable in the current AppDomain (assembly-qualified, or GAC/`bin` assembly) |
| Target type | Any public type with a **public parameterless constructor** whose constructor side effects are observable |
| No patch | Affected builds are 2011.2.712 → 2025.1.218 inclusive |
| Impact ceiling | Always assume the constructor runs even when the response is an error page |

---

## Affected versions

| Version range | Status |
|---|---|
| ≤ 2011.2.712 | Vulnerable (2011.2.712 is the first vulnerable release) |
| 2011.2.712 – 2025.1.218 | **Vulnerable** |
| 2025.1.416 | **Fixed** (2025-04-29) |
| > 2025.1.416 | Fixed |

Patch to 2025.1.416+, or remove/lock down the handler.

---

## Action 1 — Confirm the handler is exposed

**When to use:** First step of every engagement against an ASP.NET target; cheap, non-intrusive, no parameters.

1. Request the handler with no parameters.
2. Treat 404/403 as "not exposed". Any other status (200, 500, 302, 400) means the handler is wired.
3. Check the server banner for `ASP.NET` / `Microsoft-IIS` / `ASP.NET_SessionState`.

```
curl -skI https://target/Telerik.Web.UI.WebResource.axd
curl -sk 'https://target/Telerik.Web.UI.WebResource.axd?type=iec'
```

Expected on a vulnerable target: the `type=iec` request reaches application code and returns an application-level error rather than a routing 404.

---

## Action 2 — Discover the mapping in configuration

**When to use:** You have filesystem access (source checkout, config backup, container image, or a config-disclosure bug) and want definitive proof without touching the handler.

1. Grep all config files for the handler path or the `Telerik.Web.UI` assembly.
2. Note the `<handlers>` path attribute — confirm it maps to `Telerik.Web.UI.WebResourceHandler` / the Telerik handler type.
3. Note the assembly version if a `bin/Telerik.Web.UI.dll` binding is declared.

```
rg -n 'Telerik\.Web\.UI\.WebResource\.axd|Telerik\.Web\.UI\.WebResource' web.config **/*.config
```

---

## Action 3 — Fast version triage via the legacy `type=rau` handler

**When to use:** You want the exact `Telerik.Web.UI.dll` version without filesystem access, and the legacy `type=rau` handler happens to be reachable. This is fingerprinting only — it does not exploit CVE-2025-3600; it exploits the fact that `rau` and `iec` live in the same assembly.

**Preconditions:** `CVE-2019-18935.py` (classic Telerik RAU helper) available; `type=rau` responds.

1. Brute-force the major version year against `type=rau` and grep the returned assembly version string.
2. Compare the recovered build against the vulnerable range and the fixed build.
3. Treat `type=rau` absence as **inconclusive** — `iec` may still be exposed while `rau` is filtered.

```
for YEAR in $(seq 2011 2025); do
echo -n "$YEAR: "
python3 CVE-2019-18935.py -t -v "$YEAR" -p /dev/null \
-u 'https://target/Telerik.Web.UI.WebResource.axd?type=rau' 2>/dev/null |
grep -oE "Telerik.Web.UI, Version=$YEAR\\.[0-9\\.]+" || echo
done
```

Rationale: enterprise apps commonly bundle stale Telerik builds for years; this distinguishes "handler exposed" from "still on a vulnerable DLL", and during incident response it scopes large IIS fleets when filesystem access is not immediately available.

---

## Action 4 — Trigger the vulnerable code path (verification)

**When to use:** Handler confirmed exposed. This is the minimal proof that the reflection path is live.

**Preconditions:** `type`, `dkey`, and `prtype` parameters present. `dkey` must be `1` (the implementation checks `dkey=="1"` for the download flow). Some public PoCs spell the parameter `dtype`; the checked implementation uses `dkey`.

1. Send the request with a benign, universally resolvable .NET type as `prtype` to prove the constructor executes.
2. Compare response/timing against a request with a deliberately invalid `prtype` — an invalid type yields a different failure (type-resolution error) than a valid one (post-construction error), which is the observable difference.
3. Keep `prtype` assembly-qualified whenever the short name is ambiguous.

```
GET /Telerik.Web.UI.WebResource.axd?type=iec&dkey=1&prtype=Namespace.Type, Assembly
```

---

## Root cause — Image Editor cache handler

**When to use:** Writing the finding, justifying severity, or designing the detection rule.

Ordered execution inside the Image Editor cache download flow:

| Step | Operation | Validation performed |
|---|---|---|
| 1 | Read `prtype` from the query string | None — attacker-controlled |
| 2 | `Type.GetType(prtype)` resolves the type in the current AppDomain | Type must resolve; not type-safe |
| 3 | `Activator.CreateInstance()` invokes the **public parameterless constructor** | **No interface check before this point** |
| 4 | Cast result to `ICacheImageProvider` | Cast happens *after* execution |
| 5 | Validate the download key (`dkey`) | Validated *after* execution |

The constructor has already run by the time steps 4–5 reject the request. Every resolvable public parameterless constructor executes regardless of whether the request is otherwise valid.

---

## Action 5 — Impact assessment and escalation paths

**When to use:** After confirming the reflection path; to decide between a DoS report and an RCE report.

| Primitive | Mechanism | Result |
|---|---|---|
| Pre-auth DoS | .NET framework gadget with an observable side effect on construction (e.g. PowerShell WSMan finalizer) | Universal pre-auth availability impact |
| Pre-auth RCE | App-specific gadget reachable in the target AppDomain | Code execution before authentication |
| Assembly-hijack RCE | Insecure `AppDomain.AssemblyResolve` handler in the application | Arbitrary assembly/type resolution → attacker-controlled constructor |

1. Enumerate the target's `bin/` assembly set and the application's `AssemblyResolve` handlers to find app-specific candidate types.
2. Prefer a gadget whose constructor alone produces impact, so the exploit does not depend on any post-cast behaviour.
3. If a loadable assembly can be written into the application's probing path, use a type from it to convert the primitive to full RCE.
4. Where only DoS is demonstrable, report the universal pre-auth constructor execution as the root issue and note that RCE follows from any app-specific gadget.

---

## Action 6 — Report and remediate

**When to use:** Writing the remediation section of the finding.

1. Upgrade Telerik UI for ASP.NET AJAX to **2025.1.416** or later. If upgrading is impossible, apply the vendor mitigation for CVE-2025-3600.
2. Alternative control: remove the `Telerik.Web.UI.WebResource.axd` handler mapping, or block the route at the IIS/proxy layer so `type=iec` never reaches application code.
3. If the handler must stay reachable, restrict it to authenticated/trusted paths and enforce authorisation before the handler executes.
4. Audit for secondary exposure of `Telerik.Web.UI.dll` versions across the estate — the same assembly serves `rau`, `iec`, and other handler types.
5. Note in the report that the vulnerable range starts at 2011.2.712, so "installed before 2025" is not sufficient evidence of safety.

---

## Detection heuristics

| Signal | Value |
|---|---|
| Path | `/Telerik.Web.UI.WebResource.axd` |
| Required params | `type=iec`, `dkey=1`, `prtype=` |
| Indicators | `prtype` containing `,` (assembly-qualified), or `System.` / `Microsoft.` type names |
| Non-indicator | 404 on `/` or `/login` — Telerik may still be deployed |
| Non-indicator | Absence of `type=rau` — `iec` may still be exposed |

WAF/log rules should match the path with `type=iec` regardless of `prtype` value, since parameter order and encoding vary between tooling and manual testing.
