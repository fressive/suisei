# Traefik Field Playbook

Scope: Traefik reverse proxy, API/dashboard exposure, routing/middleware auth boundaries, and per-protocol request lifecycle. All techniques require an authorized environment.

Version matrix (precondition for every check below):

| Technique | Affected versions | Maintained fix | Fixed-in check |
|---|---|---|---|
| Path normalization bypass (router vs backend) | releases where `ReplacePathRegex` strips a prefix without separator | v2.11.52, v3.7.7 | ≥ fixed release |
| ForwardAuth `X-Forwarded-Prefix` spoofing | releases where `trustForwardHeader=false` did not strip client prefix | v2.11.43, v3.6.14 | ≥ fixed release |
| Rootless HTTP/1 request-target | releases where opaque target reaches backend | v2.11.57, v3.7.13 | ≥ fixed release |
| HTTP/3 slow-body read-timeout bypass | v2.8.2 – v2.11.55, v3.0.0 – v3.7.11 | v2.11.56, v3.7.12 | ≥ fixed release |

Affected-range entries mean the technique is still worth running against unpatched installs; on a fixed release the same steps become regression confirmation, not a new finding.

## Dashboard and API exposure

When to use: whenever Traefik is in scope, before any other work — the API discloses the router/service/middleware graph, i.e. your target list.

1. Confirm the API entrypoint. `api.insecure=true` enables API + dashboard on the entrypoint named `traefik`; if that entrypoint is not defined, its address defaults to `:8080`. Otherwise the API is fronted by a router targeting `api@internal`, typically with a `Host()` rule plus `PathPrefix(/api)` or `PathPrefix(/dashboard)`. Also check virtual hosts such as `traefik.` on the normal entrypoints.
2. Enumerate exposed API surfaces:
   - `GET /api/version`
   - `GET /api/overview`
   - `GET /api/entrypoints`
   - `GET /api/http/routers`, `/api/http/services`, `/api/http/middlewares`
   - `GET /api/tcp/*` and `/api/udp/*` equivalents
   - `GET /api/rawdata`
   - `GET /api/support-dump` — returns an archive of anonymized static config plus runtime config
3. Note the dashboard path: `/dashboard/` — the trailing slash is mandatory.
4. Check `api.basePath`: it moves API, dashboard and debug endpoints under a custom prefix but is **incompatible** with `api.insecure`. If a deployment uses both, confirm which one actually wins before hunting for endpoints.
5. Check `api.debug=true`: it adds `/debug/vars` (Go expvar) and `/debug/pprof/` (including `cmdline`, `profile`, `trace`). These expose runtime internals and command-line flags.
6. Harvest the config graph: for each router note `rule`, `service`, `middlewares`; for each service note the backend URL; for each middleware note auth config (basic-auth, forward-auth). These map internal hosts and paths.

```bash
curl -s http://traefik.target:8080/api/version
curl -s http://traefik.target:8080/api/http/routers | jq '.[] | {name, rule, service}'
curl -s http://traefik.target:8080/api/http/services | jq .
curl -s http://traefik.target:8080/api/http/middlewares | jq .
curl -s -o /dev/null -w '%{http_code}\n' http://traefik.target:8080/debug/pprof/cmdline
```

`/api/support-dump` and `/api/rawdata` are the highest-yield downloads when readable — they hand you the whole runtime configuration without needing filesystem access.

## Route protection after path middleware rewrites

When to use: a public router and an authenticated router share the same backend service, and the backend normalizes dot segments.

1. Establish the baseline: confirm `/admin` **requires** authentication and returns the protected resource.
2. Compare the router-selection path against the path delivered after middleware rewrite. A status difference alone is insufficient — the backend may serve a *different resource* with the same status code. Confirm the returned body/resource identity.
3. Test the public-path variant and the encoded variant, and inspect the backend's received path (access log or app log).
4. Root cause pattern: on affected releases, `ReplacePathRegex` with a prefix lacking the required `/` separator can turn `/api../admin` into `/../admin`; a backend that normalizes dot segments may then serve `/admin` through the public router's middleware chain.
5. Distinguish sibling classes: older `StripPrefix` handling and encoded separators cause router/backend path mismatches with **different** fixes — do not generalize a `ReplacePathRegex` patch to them. Cross-reference the raw-vs-normalized URI authorization bypass technique for the general proxy/backend test.

```bash
curl -i --path-as-is https://target.example/admin
curl -i --path-as-is https://target.example/api../admin
curl -i --path-as-is https://target.example/api%2e%2e/admin
```

White-box review (when config or router graph is readable):

- Inspect router priorities, shared services, and middleware ordering.
- Flag `replacePathRegex` with `regex: "^/api(.*)"` and `replacement: "/$1"` — an unsafe prefix-strip pattern when the backend normalizes the resulting path.
- Require a separator in the prefix, reject paths that change after rewriting plus normalization, and enforce authorization at the backend as well as at the router.
- Fixed in maintained v2.11.52 and v3.7.7; the configuration review remains worth doing anywhere proxy and backend canonicalization differ.

## ForwardAuth forwarded-prefix spoofing

When to use: ForwardAuth is configured behind a trusted upstream proxy, and the auth service derives the protected path from a forwarded-prefix header.

1. Confirm the setup: `forwardAuth.trustForwardHeader`, `entryPoints.*.forwardedHeaders.trustedIPs`, `authRequestHeaders`, and the position of `StripPrefix` relative to the auth middleware.
2. Baseline: request the protected path **without** any forwarded-prefix header.
3. Inject a harmless, known-allowed prefix and re-request the same protected path.
4. Compare: baseline denied vs. injected-header request authorized = spoofing confirmed.
5. Confirm on the auth side: capture the `X-Forwarded-Prefix` values the auth service actually received, and the backend response. A direct request to Traefik can behave differently from one through the trusted proxy — test through the trusted proxy path.
6. Mechanism: with `trustForwardHeader=false`, a client-supplied `X-Forwarded-Prefix` was not always removed from the auth subrequest. If `StripPrefix` runs first, Traefik appends its real prefix **after** the injected value; an auth service that trusts the *first* value authorizes the wrong route.

```bash
curl -i -H 'X-Forwarded-Prefix: /allowed' https://target.example/forbidden/test
```

White-box: verify `entryPoints.*.forwardedHeaders.trustedIPs`, `forwardAuth.trustForwardHeader`, `authRequestHeaders`, `StripPrefix` ordering, and whether the auth service authorizes using `X-Forwarded-Prefix` at all. Fixed in maintained v2.11.43 and v3.6.14. Remediation: the auth service should base access decisions on a canonical path it can validate, not on the first occurrence of a client-controllable forwarded header.

## Opaque HTTP/1 request-target routing

When to use: a public router and a protected router reach the same backend, or backend virtual hosts differ — i.e. there is something to select that bypasses router-level middleware.

1. Confirm the backend's request parser accepts the forwarded opaque form. Without that, there is no exposure.
2. Baseline requests: normal `/admin` and normal `/`.
3. Send a rootless HTTP/1 request-target, e.g. `http:http://internal-vhost/admin`. Parser sees an empty path while retaining an opaque target: router and path middleware checks see `/`, but the proxy can pass the opaque target to a backend that interprets its embedded host and path — selecting a different backend virtual host or reaching a path that required middleware on a separate router.
4. Verify by content, not status: compare the returned resource against the expected `/` response and against the protected resource. A proxy 200 is not proof of anything.
5. Inspect access logs for the misleading `/` entry to prove the router decision differed from the delivered request.

```bash
printf 'GET http:http://internal-vhost/admin HTTP/1.1\r\nHost: app.example.com\r\nConnection: close\r\n\r\n' | nc target.example 80
```

Fixed in maintained v2.11.57 and v3.7.13. On older installs, restrict testing to deployments where a public router reaches the same backend as a protected route or where backend virtual hosts differ.

## HTTP/3 slow-body resource exhaustion

When to use: the target serves HTTP/3 (QUIC) on an HTTPS entrypoint, and the backend sits behind a bounded connection pool.

1. Know the mechanism: Traefik applies `entryPoints.<name>.transport.respondingTimeouts.readTimeout` to the TCP connection used by HTTP/1.1 and HTTP/2. HTTP/3 uses QUIC; in the affected implementation the HTTPS Handler was copied into a separate `quic-go` `http3.Server` without an equivalent request-read deadline. The timeout therefore appears in parsed configuration and DEBUG output while being ineffective for HTTP/3.
2. Understand the impact path: an attacker starts a valid HTTP/3 upload and sends body bytes very slowly, or stops sending without closing the stream. If the reverse proxy has already opened a connection to an application that reads the complete body before responding, every incomplete request pins one upstream connection. Many low-bandwidth requests exhaust a bounded backend pool without a traffic-volume flood.
3. Verify a backend that consumes the complete request body before responding and logs when its accepted connection is released. Otherwise Traefik may release the upstream immediately and hide whether a resource was retained.
4. Start with one request per protocol. Client-side waiting alone proves only that the client got no response — read both proxy output and backend connection-lifetime logs.
5. Use a lab entrypoint with HTTP/3 enabled and a short incoming read timeout on the same HTTPS entrypoint:

```yaml
entryPoints:
websecure:
address: ":8443"
http3:
advertisedPort: 8443
transport:
respondingTimeouts:
readTimeout: 5s
```

6. Send identical uploads over HTTP/1.1 and HTTP/3, with total body duration exceeding the configured timeout. A curl build with HTTP/3 support is required for `--http3-only`.

```bash
URL='https://localhost:8443/'
slow_body() { for _ in $(seq 1 8); do printf x; sleep 4; done; }

slow_body | curl -vk -T - --http1.1 "$URL"
slow_body | curl -vk -T - --http3-only "$URL"
```

7. Interpret results strictly:

| Observation | Meaning |
|---|---|
| HTTP/1.1 releases the upstream near 5s, HTTP/3 retains it for the full upload | Control proves the setting is active while the QUIC request path bypasses it |
| Both protocols release the upstream near 5s | Equivalent request-read enforcement is probably present |
| Both protocols outlive 5s | Control failed — recheck the active entrypoint, config, route, backend behavior |
| `--http3-only` cannot connect | HTTP/3 was not demonstrated on that endpoint; the condition is untested |

8. For the default 60-second setting, extend the upload window beyond one minute. The original reproducer used 23 bytes separated by four-second pauses and observed the upstream leg rather than inferring retention from curl alone.
9. Affected: v2.8.2 – v2.11.55 and v3.0.0 – v3.7.11. Fixed: v2.11.56 and v3.7.12.

## White-box review checklist

When to use: source/config access, or when a black-box timeout test is inconclusive.

Treat timeout configuration as a claim to verify, not proof of enforcement. Review each protocol-specific server construction and follow the value to the primitive that interrupts body reads.

- A `SetReadDeadline` call on a TCP socket cannot constrain a QUIC stream.
- Reusing an `http.Handler` does not automatically inherit the source `http.Server` timeouts, limits, or cancellation behavior.
- A deadline implementation must interrupt a `Read` that is **already blocked** waiting for the next body byte. Merely checking elapsed time after `Read` returns remains bypassable when the peer stops transmitting.
- With a custom quic-go body wrapper, expiry must close or cancel the HTTP/3 body/stream; closing quic-go's HTTP/3 body cancels the stream read and unblocks the handler.

Reference pattern from the upstream fix: wrap the HTTP/3 handler and use `http.NewResponseController(rw).SetReadDeadline(...)` for requests that may carry a body; propagate `IdleTimeout` and `MaxHeaderBytes` to `http3.Server`. Use it to audit for protocol-parity regressions.

## Operational signals and remediation

When to use: monitoring setup, or when reporting impact of a confirmed slow-body condition.

Correlate these, because slow bodies are syntactically valid and transfer little data — byte-rate or request-rate alerts alone will miss them:

| Signal | Why it matters |
|---|---|
| Protocol `h3` | Distinguishes QUIC-path behavior from HTTP/1.1 |
| Unusually long request-body duration | Slow-body characteristic |
| Active upstream connections | Shows the pinned-resource condition |
| Pool wait time | Shows pool exhaustion onset |
| Requests terminated with deadline errors | Shows which path enforces the deadline |

A growing backend pool with long-lived HTTP/3 uploads is stronger evidence than a client that simply remains connected.

Remediation: upgrade to Traefik v2.11.56, v3.7.12, or a later maintained release. Unsupported affected branches require migration rather than waiting for a branch-specific patch. For the routing/header classes, additionally enforce authorization at the backend and make the auth service validate a canonical path.
