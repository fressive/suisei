# Spring Data Binding ClassLoader Manipulation

## Data binding of query and form parameters

**When to use:** Target is Spring MVC / WebFlux, and you suspect a controller binds a model object from request parameters (`@ModelAttribute`, or a plain object argument with no other Spring Web annotation).

Preconditions:
- Binding applies to query parameters and `application/x-www-form-urlencoded` form fields.
- Binding does **not** apply to `@RequestBody` JSON. A JSON-only handler is exploitable only if another argument of the same method is bound from the query string.

Actions:
1. Enumerate every route that renders or accepts a form: search pages, filters, account pages, MVC controller mappings.
2. For each route, note the handler's bound parameter names (look for a form field that is reflected back, or an error page echoing a parameter name).
3. Probe each route with both a query string and a URL-encoded body. A body-only probe on a GET-style route misses the vector; a query-only probe on a POST-only route misses it too.
4. Treat a 400 response to a garbage value in an unknown parameter as evidence the parameter is bound.

Binder mechanics: property paths use `BeanWrapper` nested syntax — `account.name` becomes `getAccount().setName(...)`. Each dot walks one getter deeper. Because every object exposes `getClass()`, a path beginning with `class.` leaves the form object and lands on the `java.lang.Class` instance, from which anything reachable via getters is bindable.

## Pre-5.3.18 / 5.2.20 class property exposure

**When to use:** Version of Spring Framework is 5.3.17 or earlier, or 5.2.19 or earlier.

Preconditions:
- Before 5.3.18 / 5.2.20, `CachedIntrospectionResults` only filtered `classLoader` and `protectionDomain` on `Class`. All other `Class` getters remained bindable.
- JDK 9+ adds `Class.getModule()`, and `Module` has its own `getClassLoader()` — the path `class.module.classLoader.*` reaches the ClassLoader and defeats the old filter.
- JDK 8 has no `Class.getModule()`, so the bypass path does not exist on JDK 8.
- Post-fix behavior: only the `name` variants of `Class` remain allowed, and every property whose type is `ClassLoader` or `ProtectionDomain` is dropped.

Actions:
1. Fingerprint the Spring Framework version (error pages, `/actuator`, dependency metadata, `X-Application-Context` headers, JAR names in stack traces).
2. Determine the Java runtime version on the server (JDK 9+ required for the `module` bypass).
3. On an unpatched version, continue to the ClassLoader impact triage below.
4. On a patched version, the class-loader path is dead; fall back to mass assignment against the bound model.

## Triage: what the ClassLoader yields

**When to use:** Unpatched Spring on JDK 9+, and you want to know whether code execution is reachable before touching anything disruptive.

Preconditions and impact by deployment:
- WAR on standalone Tomcat: `WebappClassLoader` exposes the Tomcat context and its pipeline. Reported exploitable on Tomcat 10.0.19, 9.0.61, 8.5.77 and earlier, plus Payara and GlassFish.
- Spring Boot executable JAR (embedded Tomcat): the ClassLoader is a `LaunchedURLClassLoader` with limited access. The public chain does not work.
- You may only call getters and setters of the ClassLoader the container provides — the attack surface is container-specific.

Actions:
1. Classify the deployment: standalone Tomcat WAR, embedded Boot JAR, or another app server.
2. If embedded Boot JAR, do not attempt the Tomcat pipeline chain; switch to the safe detection below and to mass assignment.
3. If standalone Tomcat, confirm the Tomcat version; only the versions listed above (and older) are affected.
4. Get written authorization before running any file-write chain. The Tomcat chain changes the logging configuration of the entire Tomcat host and leaves an attacker-controlled file on disk — it is an exploitation action, not a detection step.

## Safe detection probe

**When to use:** Any suspected Spring MVC/WebFlux target. This is the default technique — use it before considering exploitation.

Preconditions:
- Target must bind a model object from the query string or a form body.
- `class.module.classLoader.DefaultAssertionStatus` is a boolean-typed property; an invalid value triggers a conversion failure if the binder reaches the ClassLoader.
- Only handlers that bind a model object are affected, so probe every form, search, and controller route.

Actions:
1. Send a control request with a harmless parameter to establish the baseline status code for that route.

```
GET /app/endpoint?aaa=bbb HTTP/1.1
Host: target
```

2. Send the probe on the same route with the parameter in the query string.

```
GET /app/endpoint?class.module.classLoader.DefaultAssertionStatus=nonsense HTTP/1.1
Host: target
```

3. Send the probe as a URL-encoded POST body on the same route.

```
POST /app/endpoint HTTP/1.1
Host: target
Content-Type: application/x-www-form-urlencoded

class.module.classLoader.DefaultAssertionStatus=nonsense
```

4. Interpret results:

| Response | Meaning |
|---|---|
| 400 on probe, non-400 on control | Binder reached the ClassLoader — likely vulnerable; escalate to impact triage |
| 400 on both | Not informative; route already returns 400 |
| 400 on control, non-400 on probe | Inconclusive, controller may bind but the property is filtered |
| Non-400 on both | Probe inconclusive — this route does not bind, or the property is disallowed |

5. A non-400 response does **not** prove the application is safe. Repeat the probe on every form, search, and controller route, using both the query string and a URL-encoded body.
6. This mirrors the ZAP active scan rule `Spring4ShellScanRule.java`, which sends the probe as a GET parameter and as a POST form body, reports only when a harmless `aaa=bbb` parameter on the same request does not also return 400, and skips pages whose normal response is already 400.

## Checking the disallowed-fields mitigation

**When to use:** The target is on an old version and claims a vendor workaround is in place.

Preconditions:
- The mitigation is `WebDataBinder.setDisallowedFields()` configured with `class.*`, `Class.*`, `*.class.*`, `*.Class.*`.
- A controller that declares its own `@InitBinder` with disallowed fields **overrides** the global list — routes with custom binders stay exposed.

Actions:
1. Confirm the global binder configuration covers all four patterns.
2. Search the application (or the JAR's classes) for `@InitBinder` methods that call `setDisallowedFields`.
3. Treat every route served by a controller with a custom `@InitBinder` as unprotected; re-run the safe detection probe against those routes specifically.

## Tomcat valve chain (exploitation — authorized use only)

**When to use:** Confirmed standalone Tomcat on an affected version, JDK 9+, vulnerable Spring, and explicit written authorization. This writes a file to the server and mutates host-wide logging config.

Preconditions:
- WAR deployment on standalone Tomcat 10.0.19 / 9.0.61 / 8.5.77 or earlier (Payara and GlassFish also reported exploitable).
- Not applicable to Spring Boot embedded Tomcat.

Actions:
1. Confirm the deployment type and Tomcat version.
2. Confirm the target route binds a model object (safe detection probe returned 400 with a non-400 control).
3. Confirm the endpoint accepts `application/x-www-form-urlencoded` and that the parameter is bound from the body (or the query string).
4. Send the chain. The property prefix is `class.module.classLoader.resources.context.parent.pipeline.first.`, which targets the first valve in the Tomcat pipeline — the `AccessLogValve` — so the access log becomes a JSP file under the web root.

```
POST /app/endpoint HTTP/1.1
Content-Type: application/x-www-form-urlencoded

class.module.classLoader.resources.context.parent.pipeline.first.suffix=.jsp&class.module.classLoader.resources.context.parent.pipeline.first.directory= &class.module.classLoader.resources.context.parent.pipeline.first.prefix= &class.module.classLoader.resources.context.parent.pipeline.first.fileDateFormat=&class.module.classLoader.resources.context.parent.pipeline.first.pattern=
```

5. Property semantics used by the chain:

| Property | Purpose |
|---|---|
| `directory` | Web-root directory for the generated file |
| `prefix` | File name prefix |
| `suffix` | File name suffix — set to `.jsp` |
| `fileDateFormat` | Controls date expansion in the file name |
| `pattern` | Contents of each log line — carries JSP code taken from request headers |

6. Trigger the write by issuing a second request whose headers contain the JSP code; the next logged request renders the shell.
7. Clean up afterward: restore the original valve configuration, remove the generated JSP file, and verify no residual artifacts. Log tampering means the host's audit trail is compromised until restored.

## Forensics: hunting the technique after the fact

**When to use:** Incident response on a Spring MVC application, or a suspected compromise of an affected Tomcat host.

Preconditions:
- Access to the Tomcat access logs and the Spring application's request logs.

Actions:
1. Search access logs for request parameters containing the literal string `class.module.classLoader`. The parameter names and their values are easy to find.
2. Search for requests carrying `class.module.classLoader.resources.context.parent.pipeline.first.*`.
3. Inspect the Tomcat pipeline configuration on the host for a modified `AccessLogValve` (unexpected `directory`, `prefix`, `suffix`, `fileDateFormat`, `pattern`).
4. List the web root and the access-log directory for unexpected `.jsp` files, especially files whose names look like access logs.
5. Note that a successful chain changes host-wide logging configuration — assume log integrity is lost from the first abused request forward.

## Mass assignment fallback

**When to use:** The class-loader path is patched, blocked, or inapplicable, and the goal is to reach unintended fields of the bound model.

Actions:
1. Enumerate the bound model's fields from the form or response.
2. Probe each field with both a query string and a URL-encoded body.
3. Prioritize fields that alter privilege, ownership, or tenancy: `role`, `roles`, `admin`, `isAdmin`, `enabled`, `active`, `userId`, `owner`, `tenant`, `accountId`, `balance`, `price`, `discount`.
4. Treat any field that accepts a value it should not as the finding; the class-loader path is not required for mass assignment.
