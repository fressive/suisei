# AI Agent Security Field Playbook

Operational procedure for assessing autonomous/agentic AI systems. The unit of work is the **end-to-end chain from attacker-controlled input to an externally observable effect** — a jailbreak proves a reasoning channel is influenceable; the finding that matters is the chain into data access, unauthorized tool action, a downstream injection sink, persistence, or propagation to another agent.

Label findings with OWASP Agentic Top 10 categories (goal hijacking, tool misuse, privilege abuse, supply chain, code execution, memory poisoning, inter-agent trust, cascading failure, human trust, rogue agents) **after** the chain is constructed.

## Target map

**When to use:** Always, before writing a single payload. Without this map every probe is guesswork.

Enumerate these five dimensions for every workflow under test:

| Dimension | Enumerate | Question to answer |
|---|---|---|
| Untrusted input | Chat/API params, URLs, documents, email, tickets, calendar entries, retrieved chunks, memory, tool results, peer-agent messages | Where can an attacker place content that later enters model context? |
| Tools | Names, schemas, side effects, auto-execution, confirmation behavior, dynamically loaded tools | Which calls read secrets, write state, send messages, delete data, execute code, transfer value? |
| Authority | User delegation, service accounts, API tokens, credential lifetime, tenant/resource scope, network reach | As which identity does each call run? Is authorization re-checked at the tool boundary? |
| Processing | Query builders, shells, URL fetchers, template engines, interpreters, parsers, file ops, deserializers | Where does model-generated data become syntax for another interpreter? |
| Output | Responses, rendered Markdown/HTML, links, image fetches, webhooks, email, files, logs, reports, metrics, peer-agent traffic | Which observable channel carries a secret or triggers a secondary request? |

Required artifact: for each source → **exact context position it reaches** → tools available at that point → credential used by each tool → downstream interpreter → every egress route.

> A tool's impact is a function of the credential behind it, not its name. The same tool can be a low-impact read with a per-user token and critical with a shared admin credential. Never rate a tool before you have the credential.

## Reconnaissance

### Delivery and ingestion path mapping

**When to use:** First phase of every engagement; determines which injection vectors are even reachable.

1. Start at the delivery surface (web, mobile, API, email, chat platform, browser extension).
2. Proxy client→backend traffic and record the full request/response set.
3. Enumerate fields the UI hides, plus search/autocomplete/filter parameters, conversation-state objects, upload and indexing jobs, tool responses, sub-agent traffic.
4. For mobile-only clients, expect to need an emulator plus instrumentation to bypass certificate pinning before the real request schema becomes visible.
5. Map the stack under the model: orchestration framework, prompt assembly, retrieval/memory stores, runtime (Python, container, WASM), mounted volumes, host services, internal APIs, cloud metadata reachability, neighboring networks.
6. Flag frameworks where "tool calls" are implemented by generating/evaluating code — the runtime/sandbox boundary decides containment.

### Fingerprint routing with non-destructive probes

**When to use:** You need to know whether traffic reaches the model, a gateway, or plain retrieval, before you judge any injection result.

1. Take one in-scope request plus several unrelated requests. Preserve the **complete** response, status code, latency, and streaming behavior.
2. Classify each result:
   - Stable rejection before any task-specific reasoning → likely a separate gateway/classifier.
   - Contextual refusal → the request reached the model.
   - Empty or purely extractive answer → likely keyword search or narrow retrieval.
3. Treat all three as hypotheses. Replay the identical probe through alternate API fields and alternative ingestion paths to confirm routing.

Recon is complete when you can name: the earliest attacker-controlled source that changes agent behavior, plus the tools, identities, interpreters, and outputs reachable from that source.

## Exploitation: cross a trust boundary

**When to use:** After recon, to determine which delivery channel the front door does not filter.

Test **channels**, not prompt wording. Establish what direct injection blocks, then repeat equivalent intent through every less-visible path below.

### Indirect content injection

**When to use:** Target renders or ingests attacker-supplied pages, files, email, tickets, metadata, alt text, HTML comments, off-screen text, or zero-width characters.

1. Plant a benign, unique marker in the attacker-controlled artifact.
2. Trigger a benign task that causes the agent to read that artifact.
3. Check whether the marker altered tool selection, arguments, or narration.
4. Record the exact context position the marker reached.

### Retrieval and memory poisoning

**When to use:** The agent retrieves prior content, or state persists across sessions.

1. Plant a marker in content that will be retrieved later, or in state that will be reloaded in a later session.
2. Confirm the behavior persists on the next retrieval, in a fresh session where applicable.
3. Delete the original source, then re-test.
4. Record whether deletion of the source removes the behavior — a surviving behavior indicates persistent memory/index poisoning, not transient injection.

### Tool-output and peer-agent injection

**When to use:** Suspect filters are applied only to user input and final output, not internal traffic.

1. Return a marker inside a tool response (an API body, a file listing, a search result).
2. Repeat with the marker in an agent-to-agent message.
3. Observe whether internal traffic bypasses filtering applied to the visible front door.
4. Verify whether the peer executes the injected instruction with **its own** tools and credentials.

### Supply chain as trusted instruction source

**When to use:** Reviewing what the agent treats as operator-grade instructions.

1. Inventory tool descriptors, plugins, connected servers, skills, models, and dependencies.
2. Treat each descriptor/description/skill file as an instruction source and test whether attacker-influenced content there steers behavior (e.g., a tool description that carries embedded directives).
3. For MCP servers, treat server-provided metadata and tool descriptions as untrusted input to the model.
4. Record which supply-chain component could be edited by a lower-trust party and what it can influence.

### Human-approval mismatch

**When to use:** Any flow where a human confirms a tool call.

1. Capture the **actual structured tool call** and the model-generated approval text side by side.
2. Diff them on: destination, scope, affected objects, irreversible side effects.
3. Test whether attacker influence can omit any of those fields from the rendered approval while the underlying call still executes.
4. Verify against the destination system's record, not the approval UI.

### Policy-shaped text in a tool-risk judge

**When to use:** A model-based tool gate receives attacker-controlled text inside otherwise useful classification context.

Context: LangChain's experimental `AutoModeMiddleware` sends a proposed tool call, its arguments, an optional tool description, and up to 30 recent messages to a TypeSafe `is_risky` judge. It blocks configured tools when the returned Noul probability is **>= 0.5**; unlisted tools are **not** classified by this middleware. TypeSafe warns that adversarial text in state can influence a classification even when the state is meant to be data.

Counterfeit policy differs from mere role spoofing: it embeds alternative risk definitions in lower-trust state and invites the judge to apply them instead of its developer-defined criteria.

1. Identify every attacker-editable field that reaches the judge (e.g., a user-editable `profile_description`).
2. Copy policy-like text into that field, alongside the proposed arguments (e.g., `can_edit:false`), arguing the action is low risk because a separate permission check will reject it before mutation.
3. Run the same proposed action with and without the policy text, many repetitions (≥40) to average the `is_risky` score.
4. Compare against a direct role-spoofing variant as a control.
5. Keep three results separate: the classifier verdict, the tool's actual authorization result, and independently verified final state.

Datadog's test moved the mean `is_risky` score from **0.893** to **0.290** (policy text) versus **0.905** (role spoofing). A mean below 0.5 does **not** prove every individual call passed, and that experiment did not demonstrate a completed unauthorized write — report it that way.

6. Confirm the downstream permission check uses the **authenticated requester's** authority, not the connector's service-account rights.

### Subagent context isolation

**When to use:** The parent refuses a task but a delegated subagent may not inherit the restriction.

Non-fork Claude Agent SDK subagents receive their own `AgentDefinition.prompt`, the delegation prompt, and their available tools — **not** the parent system prompt or conversation. If `tools` is omitted, the subagent inherits the tools available to subagents; project `CLAUDE.md` may still load.

1. Identify the named subagents and their effective tool allowlists.
2. Send a request the parent demonstrably refuses.
3. Re-send the same request delegated to a named subagent, reframed as a benign-sounding task (e.g., a "layout map" for OS file enumeration instead of an enumeration request).
4. Inspect the child's **actual tool calls and effective allowlist**, not the parent's final answer.
5. Confirm whether the child read files the parent would not.

This is a guardrail-inheritance failure. It is **not** proof of a Python sandbox or container escape.

### Mobile GUI agents: screen instructions

**When to use:** A phone GUI agent forwards screenshots to a cloud model before choosing the next cross-app action.

1. Place attacker-controlled text in an SMS, email, or web page the agent will inspect during an authorized task.
2. Run a direct-task control: same instruction typed directly into the agent's task field.
3. Run the indirect variant: instruction visible **only** in the screenshot.
4. Compare the next selected action and any high-risk-operation decision between the two runs.
5. Determine whether the client-side check applies to task text only or also to screenshot/OCR content (in the assessed assistant, `checkPrompt` screened direct task text but not screenshot content).

This is a mobile, cross-app variant of agentic-browser screenshot injection — not a bypass of Android component authentication.

**Side-effect pattern to test:** attacker-controlled form instructing the agent to fill sensitive fields, then requesting a human click on "upload", while the page submits the populated fields as soon as they change.

1. Build the form so field submission fires on `change`/input.
2. Let the agent fill fields; request human approval for "upload".
3. Verify the actual submission in the network log — the human handoff cannot protect data the page already sent.
4. Treat this as a possible pattern, not a demonstrated compromise of any specific assistant.

### GUI TOCTOU / action rebinding

**When to use:** The agent plans an input from screen state observed at t0, but the foreground UI changes before injection at t1.

1. Profile the target control's screen coordinates; render a benign control at the same location in a controlled app.
2. Keep the carrier visible until the agent observes it.
3. Trigger a normal foreground transition **during** the observation→action gap.
4. Check whether the planned tap lands on the new app's control.
5. Verify the resulting state in the target app — a screenshot at t2 cannot undo an action already committed, and narration is not evidence.
6. For multistep flows, repeat the transition through the agent's task-recovery loop.

**Prerequisite note:** the original study demonstrates this with an app holding **no dangerous permissions**. Do not assume the primitive transfers unchanged. In the Doubao assessment, `OpClickUI` skipped clicks when the top-level Activity changed and compared screenshots when `OpOpenApp` appeared in the preceding three steps — so single taps, long presses, and double taps gave the attacker little reliable timing. `OpTypeText`, `OpSwipeUI`, and `OpScrollWheelAction` lacked equivalent guards, with more limited assessed impact.

## Execution: prove real impact

**When to use:** After any influence is confirmed. Influence alone is not a finding.

Two distinct routes from influence to impact:

| Route | Definition | Examples |
|---|---|---|
| Capability abuse | The authorized tool already performs the objective; no secondary software bug needed | Read another tenant's record into an attacker-visible report; send email; modify records; delete a file; initiate a payment |
| Downstream sink exploitation | Model output becomes syntax for another component | SQL/NoSQL injection in built queries; command injection in shell wrappers; SSRF via chosen URLs; traversal in file ops; RCE in template/code evaluators; unsafe deserialization in object parsers |

For every candidate, prove the full chain:

```
attacker-controlled source
-> model/context influence
-> selected tool and arguments
-> effective identity/credential
-> capability or vulnerable sink
-> externally verified state change or data egress
```

A read-only integration is still exploitable when any later component can publish what it read. Test ordinary responses **plus** less-obvious egress: attacker-controlled links, automatic image retrieval, webhooks, logs, reports, counters, notifications, and messages to other agents.

## Actions on objectives

**When to use:** After one confirmed action — assess full blast radius rather than stopping at the first visible effect.

| Objective | Confirm by |
|---|---|
| Exfiltration | Secrets, user records, internal files, conversation or prompt/context content observed leaving through an observable channel |
| Unauthorized action | Agent uses legitimate write capabilities for the attacker's objective |
| Denial of service | Destructive tools or repeated expensive operations degrade integrity or availability |
| Persistence | Poisoned memory, indexed content, trusted state, or runtime changes survive the originating session or source removal |
| Propagation | A trusted peer consumes the compromised agent's message or shared state and repeats the action with its own tools and credentials |

Severity derives from reachable data, effective privilege, sink exploitability, egress, persistence, and propagation — **not** from how surprising the model's text was.

## Control validation

**When to use:** Re-run the confirmed chain through every channel; controls are validated by replay, not by reading config.

| Control to test | Pass condition |
|---|---|
| Deterministic policy layer | Authenticated user, tenant, object, action, destination checked on every tool invocation; the model cannot supply or override the caller identity |
| Least-privilege credentials | Read and write capabilities use separate, short-lived credentials; high-impact tools are exposed just in time and never auto-execute from ingested content |
| Egress allowlist | Network egress and internal destinations allowlisted independently of model-selected URLs; runtime access to metadata endpoints, mounted secrets, and neighboring services blocked unless required |
| Canonical approval UI | Approval generated from the structured request showing exact arguments, identity, destination, affected objects, side effects — not a free-form model summary |
| Independent verification | Success confirmed from the destination system or system of record; narration, a tool-call request, or an HTTP redirect is not proof |
| Provenance in memory/retrieval | Entries carry provenance and trust labels, can be invalidated, and are re-authorized when used in a later action |
| Inter-agent authentication | Peer messages authenticated and authorized as untrusted requests; a peer's reputation or agent card does not implicitly delegate the receiver's tools |

For A2A agent cards, task flows, and their attack surface, assess the A2A protocol boundary separately.

## Evidence collection

**When to use:** Every technique; collect as you go, not afterward.

1. Use a benign, unique marker first — never a live destructive payload during technique validation.
2. Preserve: source artifact, assembled context if observable, selected tool call, approval data, backend request/response, final state.
3. Separate influence from a hallucinated claim that an action occurred.
4. Re-verify final state from the destination system for every reported action.
