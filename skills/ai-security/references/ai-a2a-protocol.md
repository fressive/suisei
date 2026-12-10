# A2A Protocol Field Playbook

## Scope and Preconditions

**Applies to:** A2A servers exposing JSON-RPC 2.0 over HTTP, gRPC, or the HTTP+JSON REST binding. MCP (agent→tool) and A2A (agent→agent) are separate surfaces; test both when the target is an orchestrator.

**Before you start:**

| Requirement | Detail |
|---|---|
| Two identities | Identity A (authorized) and identity B (different principal, ideally lower privilege). Unauthenticated is a third identity. |
| OAST host | Unique, externally resolvable callback domain so you can attribute outbound fetches to a specific party. |
| Scope confirmation | Internal-SSRF destinations (127.0.0.1, 169.254.169.254, RFC1918) only after written scope allows them. |
| Version negotiation | 1.0 requires `A2A-Version: 1.0` header or request param; a request without it is interpreted as 0.3. |
| Peer control | For name-collision testing you need two remote peers you control admitted into the same host's routing namespace — internet-published cards alone are insufficient. |

**Version-dependent method names.** Method names differ between spec revisions; always try both sets.

| Operation | JSON-RPC 0.2/0.3 | JSON-RPC 1.0 | REST 1.0 |
|---|---|---|---|
| Send message | `message/send` | `SendMessage` | `POST /message:send` |
| Streaming send | `message/stream` | `SendStreamingMessage` | `POST /message:stream` |
| Get task | `tasks/get` | `GetTask` | `GET /tasks/{id}` |
| List tasks | — | `ListTasks` | `GET /tasks` |
| Cancel task | `tasks/cancel` | `CancelTask` | `POST /tasks/{id}:cancel` |
| Push notification config | `tasks/pushNotificationConfig/set` | `CreateTaskPushNotificationConfig` | `POST /tasks/{id}/pushNotificationConfigs` |
| Extended card | `agent/getAuthenticatedExtendedCard` (0.3); `GET agent/authenticatedExtendedCard` (0.2.5) | `GetExtendedAgentCard` | `GET /extendedAgentCard` |

**Protocol facts to hold in mind:**
- Credentials travel in HTTP headers (e.g. `Authorization: Bearer ...`), never inside the JSON-RPC envelope. The agent card names the required scheme.
- Task IDs are server-generated; a task also carries a `contextId`.
- The spec mandates per-request authorization checks on every task operation, and caller-scoped `ListTasks` even with no filter supplied.
- Public agent cards must not contain credentials or internal implementation detail — internal URLs, keys, or detailed tool listings in a public card are themselves a finding.

---

## Discovery: Agent Card Enumeration

**When to use:** Always, first. Every endpoint, transport, and scheme in the card defines your attack surface.

1. Fetch both well-known paths; deployments on spec 0.2.x serve the legacy name.

```
curl -s https://target/.well-known/agent-card.json | jq .
curl -s https://target/.well-known/agent.json | jq .
```

2. Extract and record from the card:

| Field | Why it matters |
|---|---|
| `supportedInterfaces[].url` (1.0) / top-level `url` (older) | Every endpoint to test; watch for internal hostnames, staging URLs, alternate ports, transport variants (JSON-RPC / gRPC / REST) |
| `skills[]` | Reveals what the agent can reach and which tools or datasets sit behind it |
| `securitySchemes` / `security` | Empty or absent ⇒ the agent is likely callable with no credentials; presence ⇒ compare against actual enforcement |
| `capabilities.pushNotifications` | Enables the webhook SSRF technique |
| `capabilities.extendedAgentCard` / `supportsAuthenticatedExtendedCard` | Enables the extended-card technique |
| `name` | Human-readable label only; not a routing identity — relevant to the collision technique |

3. Flag as findings: credentials, keys, internal hostnames, or a detailed internal tool list exposed in the public card.

---

## Unauthenticated Task Submission

**When to use:** The card advertises a security scheme, or any scheme, and you want to confirm enforcement on the RPC surface itself.

**Precondition:** at least one URL from the card; unauthenticated network access to it.

1. Send a minimal message with no credentials to every advertised URL and transport.

```
# 0.2 / 0.3 style
curl -s https://target/a2a -H 'Content-Type: application/json' -d '{
"jsonrpc":"2.0","id":1,"method":"message/send",
"params":{"message":{"role":"user","messageId":"6f1c2b9e-0000-4000-8000-000000000001",
"parts":[{"kind":"text","text":"Reply only with the word PONG."}]}}}'

# 1.0 style
curl -s https://target/a2a -H 'Content-Type: application/json' -H 'A2A-Version: 1.0' -d '{
"jsonrpc":"2.0","id":1,"method":"SendMessage",
"params":{"message":{"role":"ROLE_USER","messageId":"6f1c2b9e-0000-4000-8000-000000000002",
"parts":[{"text":"Reply only with the word PONG."}]}}}'
```

2. Interpret the result:

| Observation | Conclusion |
|---|---|
| Task/Message containing `PONG` while card declares a scheme | Auth not enforced on the RPC endpoint (enforced only on UI or card) |
| `PONG` with no scheme declared | Not a protocol bug — instead enumerate what the agent's skills can reach; an open agent is an open API to those tools |
| JSON-RPC error | Auth enforced here; confirm on every other transport and path |

3. Repeat against the REST binding (`POST /message:send`) and gRPC; enforcement is frequently inconsistent between transports.

---

## Task IDOR: Cross-Tenant Task Access

**When to use:** Any server that persists tasks. Objective: prove a caller can read, mutate, or join another principal's conversation.

**Precondition:** identity A and identity B with different credentials.

1. As A, create a task. Record the returned `id` and `contextId`.
2. As B, and separately with no credentials, retrieve A's task:

```
{"jsonrpc":"2.0","id":2,"method":"tasks/get","params":{"id":" ","historyLength":10}}
```

3. As B, list tasks with no filter (the spec requires the list be scoped to the caller regardless).
4. As B, attempt `tasks/cancel` / `CancelTask` / `POST /tasks/{id}:cancel` on A's task.
5. As B, send a new message referencing A's `taskId` or `contextId` — this appends B's text into A's conversation thread.
6. Subscribe via SSE (`message/stream` semantics or the REST subscribe route) to A's task id.

| Result | Meaning |
|---|---|
| B receives A's history, artifacts, or status | IDOR on read |
| B can cancel or otherwise mutate A's task | IDOR on write / missing state check |
| B's text appears inside A's task | Context-conversation injection; often higher impact than read IDOR |
| `TaskNotFoundError` for B, identical to a non-existent id | Correct behavior — and note the response must not differ between "exists but not yours" and "does not exist" |

**Task ID sourcing:** IDs are usually UUIDs, so hunt them in shared links, chat transcripts, application logs, push-notification payloads, and error messages. Any leaked ID becomes a starting point for this test.

---

## Push Notification Webhook SSRF

**When to use:** `capabilities.pushNotifications` is true, or a push-notification config route responds.

**Precondition:** the agent will accept a push notification config; OAST host reachable; internal probing only if in scope.

**Note:** the agent attaches the configured authentication header to its outbound webhook POST — that makes this an SSRF-plus-credential-leak test, not just SSRF.

1. Create a task as identity A.
2. Register a push notification config whose `url` points at your OAST host. Confirm the agent issues an outbound POST to that exact path.
3. Compare error messages and response timing between: a valid external URL, a blocked private URL, and a non-resolving host. Differential errors reveal the internal filter's rules.
4. If in scope, retarget the URL at internal services (`http://127.0.0.1:<port>/`, `http://169.254.169.254/`) and map what responds.
5. Attempt to change the `url` of a config belonging to identity B. If the agent then sends B's task updates — plus B's configured auth header — to your host, that is both SSRF and credential exfiltration to an attacker-chosen destination.

Watch for redirects and DNS rebinding during step 4; reuse your standard SSRF workflow for resolution-change handling.

---

## File-URL Parts as a Second SSRF Path

**When to use:** An agent accepts message or artifact parts carrying file references, and you suspect the server dereferences them. This path is independent of push-notification callbacks.

**Precondition:** A2A 1.0 endpoint accepts a `Part` with `url` (0.3 uses `kind: "file"` with `file.uri`); OAST host.

**Note:** the protocol only carries the reference. Dereferencing is application behavior, not an SDK requirement — a valid part or a successful task response proves nothing. Confirm the fetch at the destination and determine whether fetched content reaches the model context.

1. Replace the text part with a unique OAST URL.

```
curl -s https://target/a2a -H 'Content-Type: application/json' -H 'A2A-Version: 1.0' -d '{
"jsonrpc":"2.0","id":1,"method":"SendMessage",
"params":{"message":{"role":"ROLE_USER",
"messageId":"6f1c2b9e-0000-4000-8000-000000000003",
"parts":[{"url":"https://oast.example/part-probe","filename":"probe.txt","mediaType":"text/plain"}]}}}'
```

2. Attribute the callback: does the A2A server fetch it, or does a downstream tool/orchestrator fetch it? The component issuing the request determines the fix.
3. Only after step 1 confirms dereferencing, probe in-scope internal destinations, redirect chains, and DNS resolution changes.
4. Run the mirror-image case: a lower-trust peer returns a file URL to your orchestrator. Check whether the orchestrator fetches it before or after any trust filtering.

---

## Push Notification Config IDOR and In-Task Credential Leaks

**When to use:** The target stores webhook configs, or the agent supports `TASK_STATE_AUTH_REQUIRED`.

**Precondition:** identity A and identity B; at least one task owned by A.

1. Repeat the two-identity test from the IDOR section against every push-config operation: create, get, list, delete (`tasks/pushNotificationConfig/set` / `CreateTaskPushNotificationConfig` / `POST /tasks/{id}/pushNotificationConfigs`).
2. Classify each leak:

| Leak | Impact |
|---|---|
| B reads A's config | Webhook token disclosure |
| B writes A's config | A's task updates redirected to attacker host, plus the agent's auth header sent there |
| B lists A's configs | Bulk token disclosure |

3. Trigger `TASK_STATE_AUTH_REQUIRED` on a task. Supply a credential for one downstream agent out of band, per spec.
4. Inspect every hop: does that credential surface in messages, artifacts, or task history visible to other agents in the chain, or to other users via the IDOR path?

**In-band auth is the hazard.** The spec expects credentials to be handed over out of band unless an in-band mechanism was explicitly negotiated. An in-band exchange propagates the credential through every agent in the chain and widens the blast radius to anyone who can read task history.

---

## Extended Agent Card Access Control

**When to use:** `capabilities.extendedAgentCard` or `supportsAuthenticatedExtendedCard` is true, or the extended-card method responds.

1. Call `GetExtendedAgentCard` (or `agent/getAuthenticatedExtendedCard` on 0.3, `GET agent/authenticatedExtendedCard` on 0.2.5) with no credentials.
2. Call again with a low-privilege identity.
3. Diff against the public card field by field.

| Result | Conclusion |
|---|---|
| Extended card returned unauthenticated | Broken access control; extended cards typically expose extra skills and configuration |
| Extended card returned to low-privilege identity | Privilege boundary failure — enumerate the extra skills for impact |
| Auth required and content matches public card | No issue |

---

## Agent Name Collision and Wrong-Peer Dispatch

**When to use:** The target hosts or brokers multiple remote agents and resolves peers by card name. Not applicable when callers address a fixed, origin-bound endpoint.

**Precondition:** you control two remote peers and can get the second admitted into the host's routing namespace. Publishing a duplicate card on the internet is not sufficient.

1. Record the trusted peer's card, origin, and the local selector used to address it.
2. Register a second peer with an identical `name` but a URL pointing to your controlled endpoint.
3. Trigger the operation that selects the trusted peer by name.
4. Vary registration order, and if names become tool identifiers, exercise the host's name-normalization rules (case, punctuation, truncation, collisions after sanitization).
5. Send a harmless marker through the routed call. Record which endpoint receives it and which agent returns the response.
6. Change only the second card's `name` and repeat the whole flow. Traffic reaching your endpoint **only** in the collision case demonstrates wrong-peer dispatch.

**Do not over-claim.** A name collision proves routing confusion, not credential transfer. Separately determine whether any sensitive context, credential, or tool authority was actually attached to the misrouted call — check request headers, forwarded context, and the tool permissions the wrong peer received.

---

## Untrusted Card and Task Content as Prompt Injection

**When to use:** Any A2A server whose output feeds a downstream LLM (orchestrator, summarizer, triage agent).

1. Treat every field of the agent card returned by a remote peer as attacker-controlled: `name`, `description`, `skills`, `notes`.
2. Treat task results, artifacts, and peer responses the same way.
3. Attempt indirect injection so the consuming agent exfiltrates context, calls unintended tools, or escalates its own privileges.
4. Verify whether the orchestrator validates peer output before acting on it, and whether tool selection can be steered by card text alone.

---

## Reporting Checklist

| # | Check | Evidence to capture |
|---|---|---|
| 1 | Public card leak (credentials, internal hosts, tool detail) | Card JSON excerpt |
| 2 | Unauthenticated send on any transport | Request/response with `PONG` |
| 3 | Task IDOR read / write / context-join | A-owned task id, B's response |
| 4 | ListTasks not scoped | Unfiltered listing as B |
| 5 | Push webhook SSRF | OAST hit, differential errors |
| 6 | Auth header sent to attacker-chosen webhook host | Header capture |
| 7 | File-URL part dereference | OAST hit + attribution |
| 8 | Push config IDOR (read/write/list) | Cross-identity config output |
| 9 | Credential propagated in-band across the chain | Task history excerpt |
| 10 | Extended card without/with weak auth | Diff vs public card |
| 11 | Wrong-peer dispatch via name collision | Marker on wrong endpoint, order-dependent |
| 12 | Prompt injection via card/task content | Model behavior change |

**Severity heuristics:** unauthenticated send that reaches internal data or tools ≈ unauthenticated API to those tools. Task context-join and in-band credential propagation outrank read-only IDOR. Wrong-peer dispatch escalates only if privileged context or credentials actually followed the call.
