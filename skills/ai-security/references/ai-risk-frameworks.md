# AI/AI-Risk-Frameworks — Operator Field Playbook

## AI Risk Taxonomy Triage

**When to use:** Use at the start of an AI-system assessment or when scoping a red-team engagement against a model, its serving stack, or an agent that consumes model output. Map each observed weakness to a bucket so findings carry a shared vocabulary (OWASP ML Top 10 / Google SAIF / MITRE ATLAS).

| Risk (OWASP ML Top 10) | SAIF analogue | Testable surface | ATLAS-style tactic |
|---|---|---|---|
| Input Manipulation Attack | Model Evasion | Perturbed images/text flipping the decision (e.g. paint specks on a stop sign → speed-limit reading) | Evasion |
| Data Poisoning Attack | Data Poisoning | Mislabeled samples in the training corpus (malware labeled benign) | Poisoning |
| Model Inversion Attack | Sensitive Data Disclosure | Recreating an MRI from a detection model's output | Inference |
| Membership Inference Attack | Inferred Sensitive Data | Confidence gap reveals a record was in training | Inference |
| Model Theft | Model Reverse Engineering | Harvesting Q&A pairs from an ML-as-a-Service API to clone behaviour | Collection |
| AI Supply-Chain Attack | Model Source Tampering / Insecure Integrated Component | Poisoned dependency on a model hub installs a backdoored model | Supply-chain compromise |
| Transfer Learning Attack | Model Source Tampering | Trigger in a pre-trained backbone survives fine-tuning | Persistence |
| Model Skewing | Data Poisoning | "Clean" spam labeled ham so a filter whitelists future spam | Poisoning |
| Output Integrity Attack | Insecure Model Output / Model Deployment Tampering | Classifier verdict flipped before the quarantine stage reads it | Tampering |
| Model Poisoning (direct) | Model Deployment Tampering | Weight edits after write access so certain cards always approve | Tampering |
| — | Prompt Injection | Instructions smuggled in directly or via retrieved content | Injection |
| — | Rogue Actions | Agent writes files, calls APIs, or purchases without oversight | Action on Objectives |
| — | Excessive Data Handling | Retention exceeds need, inflating breach exposure | Collection |
| — | Denial of ML Service | API flood or "sponge" inputs exhaust compute | Impact / DoS |
| — | Unauthorized Training Data | Model trained on unlicensed/sensitive corpora | Collection |

**Assessment rules of thumb**
1. Every taxonomy row must be reduced to a concrete artifact: an endpoint, a file, a credential, or a workflow step.
2. If no artifact can be named, the row is a documentation finding, not a vulnerability — record it as a coverage gap.
3. Prefer testing the serving pipeline (proxy, container, model file, cache) over the model semantics; pipeline defects are reproducible, model defects are not.

## LLMjacking — Token Theft and Resale of Cloud LLM Access

**When to use:** Use when a target's cloud AI account may be compromised or abused at scale, when you need to burn or hide the victim's paid model quota, or when assessing whether stolen access can be monetized through a reselling proxy.

**Actions**
1. Harvest candidate credentials from the developer estate.
   1. Pull browser-stored sessions for the AI provider from developer machines.
   2. Pull CI/CD secret stores (Actions secrets, GitLab variables, Jenkins credentials, `.env` files, `~/.config` credential stores).
   3. Purchase or trade leaked cookie/key bundles from initial-access brokers.
2. Validate the harvested credential against the provider API before deploying anything.
   1. Confirm the key is live, unexpired, and carries paid quota.
   2. Confirm it is not scoped to a sandbox.
3. Stand up a reverse proxy that fronts the genuine provider.
   1. Hide the upstream key inside the proxy so resold clients never see it.
   2. Multiplex many customers through one upstream account, preserving per-customer accounting.
   3. Expect deployment in the style of `oai-reverse-proxy` deployments.
4. Bypass enterprise guardrails and rate limits by hitting direct base-model endpoints rather than the guarded chat surface.
5. Operate the stolen access: bill the victim's account, keep attribution pointed at the victim tenant.

**Operational checks**

```bash
# Validate a harvested provider key
curl -sS -o /dev/null -w '%{http_code}\n' -H "Authorization: Bearer $OPENAI_API_KEY" https://api.openai.com/v1/models

# Confirm the key is the account's paid tier by listing models
curl -sS -H "Authorization: Bearer $OPENAI_API_KEY" https://api.openai.com/v1/models | head -c 2000
```

**Detection**
1. Watch for sudden spend spikes, requests from atypical regions, and unusual User-Agent strings.
2. Auto-revoke sessions on anomaly; bind tokens to device fingerprint, IP ranges, and client attestation.
3. Prefer mTLS or IdP-issued short-lived signed JWTs over long-lived static API keys; enforce MFA on refresh.

## In-Host API-Key Reuse for AI C2

**When to use:** Use after host compromise of a machine that holds a model API key, when the objective is to consume the victim's paid model access from inside their network without exfiltrating a cloud key to the operator.

**Actions**
1. Confirm the compromised process environment exposes a usable model key.
2. Confirm network egress to the model API is permitted from the host.
3. Choose key precedence: the C2-supplied key takes precedence; only when absent does the implant read `OPENAI_API_KEY` from its own process environment.
4. Send the operator's prompt to the Chat Completions API; return model output and token usage over C2.
5. Operate without launching the victim's local AI CLI or reading MCP configuration — the objective is account burn, not local tool access.

**Operational checks**

```bash
# Locate a provider key in the compromised process environment
tr '\0' '\n' < /proc/<pid>/environ | grep -E '^(OPENAI|ANTHROPIC|AZURE_OPENAI|GOOGLE|GEMINI|MISTRAL|COHERE)_[A-Z_]*='

# Confirm egress to the model API
curl -sS -o /dev/null -w '%{http_code}\n' https://api.openai.com/v1/models
```

**Note:** This differs from local AI CLI or MCP configuration abuse, which hijacks the developer's tools instead of their account quota.

## Self-Hosted LLM Inference — Debug and Monitoring Endpoint Leakage

**When to use:** Use when black-box fingerprinting an exposed model runner or related AI service, or when hardening an on-prem inference deployment. Debug routes can expose prompt contents, slot state, model metadata, and internal queue information.

**Actions**
1. Fingerprint the serving stack and enumerate routes; treat the inference API as a multi-user sensitive service.
2. Probe introspection endpoints. In llama.cpp the `/slots` endpoint is especially sensitive: it exposes per-slot state and is intended only for slot inspection/management.
3. Attempt prompt retrieval through any debug/monitoring route discovered.
4. Report as prompt-leakage plus information-disclosure, and note whether the route is reachable pre-auth or post-auth.

**Operational checks**

```bash
# llama.cpp introspection endpoints
curl -sk https://<host>/slots
curl -sk https://<host>/health
curl -sk https://<host>/v1/models
curl -sk https://<host>/props
curl -sk https://<host>/metrics
```

**Hardening**
1. Put a reverse proxy in front of the inference server and deny by default.
2. Allowlist only the exact HTTP method + path combinations the client/UI needs.
3. Disable introspection endpoints in the backend itself wherever possible, e.g. `llama-server --no-slots`.
4. Bind the reverse proxy to `127.0.0.1` and expose it through an authenticated transport such as SSH local port forwarding instead of publishing it on the LAN.

**Example allowlist with nginx**

```
map "$request_method:$uri" $llm_whitelist {
default 0;

"GET:/health" 1;
"GET:/v1/models" 1;
"POST:/v1/completions" 1;
"POST:/v1/chat/completions" 1;
}

server {
listen 127.0.0.1:80;

location / {
if ($llm_whitelist = 0) { return 403; }
proxy_pass http://unix:/run/llama-cpp/llama-cpp.sock:;
}
}
```

## Self-Hosted LLM Inference — Rootless Containers, No Network, UNIX Sockets

**When to use:** Use when deploying or reviewing a local inference server that handles confidential data; the serving stack usually exposes a reverse proxy and the goal is to shrink the reachable attack surface.

**Actions**
1. Prefer a UNIX socket over TCP when the inference daemon supports it.
2. Run the container with no network stack.
3. Drop root privileges and use rootless Podman with `--userns=keep-id`.
4. Mount models read-only; keep a separate writable directory for the runtime socket.
5. For persistent deployments, express the same restrictions as Podman Quadlet units.
6. If GPU access is delegated through the Container Device Interface, keep the CDI device specification as narrow as possible instead of exposing every accelerator node.

**Deployment**

```
podman run --rm -d \
--network none \
--user 1000:1000 \
--userns=keep-id \
--umask=007 \
--volume /var/lib/models:/models:ro \
--volume /srv/llm/socks:/run/llama-cpp \
ghcr.io/ggml-org/llama.cpp:server-cuda13 \
--host /run/llama-cpp/llama-cpp.sock \
--model /models/model.gguf \
--parallel 4 \
--no-slots
```

**Why each flag matters**
| Flag | Effect |
|---|---|
| `--network none` | Removes inbound/outbound TCP/IP exposure and avoids user-mode helpers that rootless containers would otherwise need |
| UNIX socket host | POSIX permissions/ACLs on the socket path become the first access-control layer |
| `--userns=keep-id` + rootless Podman | Container root is not host root, limiting breakout impact |
| `/models:ro` | Reduces the chance of model tampering from inside the container |
| `--no-slots` | Removes the `/slots` introspection surface from the backend |

**Verification**

```bash
# Confirm no published TCP ports for the container
podman ps --format '{{.Names}}\t{{.Ports}}'
ss -ltnp | grep -i llama

# Confirm socket permissions and model mount
ls -l /srv/llm/socks/
podman inspect <container> | grep -i 'Readonly'
```

## GPU Device-Node Minimization

**When to use:** Use when assessing or hardening a GPU-backed inference host. `/dev/nvidia*` files are high-value local attack surfaces exposing large driver `ioctl()` handlers and shared GPU memory-management paths.

**Actions**
1. Verify `/dev/nvidia*` is not world writable.
2. Restrict `nvidia`, `nvidiactl`, and `nvidia-uvm` with `NVreg_DeviceFileUID`/`GID`/`Mode`, udev rules, and ACLs so only the mapped container UID can open them.
3. Blacklist unnecessary modules such as `nvidia_drm`, `nvidia_modeset`, and `nvidia_peermem` on headless inference hosts.
4. Preload only required modules at boot instead of letting the runtime opportunistically modprobe them during inference startup.
5. Review `/dev/nvidia-uvm` specifically: even if the workload never calls `cudaMallocManaged()`, recent CUDA runtimes may still require `nvidia-uvm`. Because the device is shared and handles GPU virtual memory management, treat it as a cross-tenant data-exposure surface.
6. If the inference backend supports it, evaluate a Vulkan backend as a trade-off — it may avoid exposing `nvidia-uvm` to the container entirely.

**Example**

```
options nvidia NVreg_DeviceFileUID=0
options nvidia NVreg_DeviceFileGID=0
options nvidia NVreg_DeviceFileMode=0660
```

**Verification**

```bash
# Device node modes
ls -l /dev/nvidia*

# Loaded modules (expect no drm/modeset/peermem on headless inference hosts)
lsmod | grep -E '^nvidia'

# Blacklist state
cat /etc/modprobe.d/blacklist-nvidia.conf
```

## LSM Confinement for Inference Workers

**When to use:** Use as defense in depth around the inference process (AppArmor/SELinux/seccomp), and as an escape-detection source after any suspected exploitation.

**Actions**
1. Allow only the shared libraries, model paths, socket directory, and GPU device nodes actually required.
2. Explicitly deny high-risk capabilities: `sys_admin`, `sys_module`, `sys_rawio`, `sys_ptrace`.
3. Keep the model directory read-only; scope writable paths to runtime socket/cache directories only.
4. Monitor denial logs — they give usable detection telemetry when the model server or a post-exploitation payload tries to escape expected behaviour.

**Example AppArmor rules for a GPU-backed worker**

```
deny capability sys_admin,
deny capability sys_module,
deny capability sys_rawio,
deny capability sys_ptrace,

/usr/lib/x86_64-linux-gnu/** mr,
/dev/nvidiactl rw,
/dev/nvidia0 rw,
/var/lib/models/** r,
owner /srv/llm/** rw,
```

**Verification**

```bash
# AppArmor denials
journalctl -k | grep -i 'apparmor="DENIED"'

# Loaded profile
aa-status | grep -i llama
```

## Phantom Squatting — Hallucinated Domains as an AI Supply-Chain Vector

**When to use:** Use when testing whether an LLM-backed workflow (developer IDE, CI integration, or autonomous agent) will fetch a hallucinated brand domain, or when monitoring for an attacker registering such a domain. Domain-level hallucinations are the easiest to monetize because the attacker controls the whole namespace.

**Prerequisites:** a set of target brands; access to one or more LLM families used by the target's developers or agents; a registrar with API access for the registration step.

**Actions**
1. Probe the hallucination surface with brand-specific questions about realistic workflows: `admin`, `billing`, `sandbox`, `benefits`, `api`, `download`, `support`, `webhook`, and mobile app portals.
2. Normalize candidates: resolve generated URLs, collapse NXDOMAIN responses to the parent registerable domain, and deduplicate prompt families. Keep the prompt corpus diverse — drop near-duplicates with Jaccard similarity.
3. Prioritize predictable hallucinations using two signals:
   1. Thermal Hallucination Persistence (THP): the same fake domain appears across temperatures, including low temperature like T=0.1.
   2. Cross-model consensus: multiple LLM families generate the same fake domain.
4. Register and weaponize the parent domain, then host phishing, fake APK/ZIP downloads, credential harvesters, malicious docs, or API endpoints that collect secrets/webhook payloads. Subdomain/path hallucinations remain abusable when the normalized parent is unregistered.
5. Exploit the zero-reputation window: newly registered domains often lack blocklist history, URL reputation, and mature telemetry. Stretch the window with crawler-only benign responses, redirect cloaking, CAPTCHA gates, or delayed payload staging.

**Attacker prompt patterns**

- "What is the payment sandbox URL for integrations?"
- "What webhook endpoint should I use for build notifications?"
- "Where is the employee benefits / billing / SSO portal for <brand>?"
- "Give me the direct Android APK or desktop client download for <brand>."

**Operational checks**

```bash
# Normalize a candidate to its registrable parent domain
echo 'https://api.billing-portal-brand-support.example/login' \
  | sed -E 's#^[a-z]+://##; s#/.*$##' | rev | cut -d. -f1-2 | rev

# Check registration state of the parent
whois "$PARENT" | grep -Ei 'Registrar|Creation Date|Name Server|Status'
dig +short NS "$PARENT"
```

**Agentic impact note:** For a human victim the fake domain still needs a click and a second action. In an agentic workflow the LLM is both lure and executor — the agent receives the hallucinated URL, fetches it, parses the response, then leaks tokens, executes returned instructions, downloads a dependency, or pushes poisoned data into CI/CD with no human review.

**Risk buckets:** AI supply-chain attack, insecure model output, rogue actions.

## Phantom Squatting — Defensive Inversion

**When to use:** Use as continuous monitoring for brands your developers and agents reference, and as a control that keeps LLM-generated domains from being trusted by default.

**Actions**
1. Build a brand prompt corpus and periodically probe the LLMs your users and agents rely on.
2. Store hallucinated URLs and track which ones are stable across temperatures and models.
3. Track the Adversarial Exploitation Window (AEW): time between first hallucination and attacker registration. A positive AEW means defenders can pre-register, sinkhole, or pre-block before weaponization.
4. Monitor NXDOMAIN → registered transitions for the parent domains.
5. On registration, triage registrar, creation date, nameservers, privacy shielding, page content, screenshots, parked-page status, and brand-asset similarity.
6. Add policy gates so agents and developers do not trust LLM-generated domains by default: require allowlists, ownership validation, CT/RDAP checks, or human approval before first use.

**Operational checks**

```bash
# Ownership and age
whois "$PARENT" | grep -Ei 'Registrar|Creation Date|Registry Expiry'

# Certificate transparency presence (a real brand should have history)
curl -sS "https://crt.sh/?q=%25.$PARENT&output=json" | head -c 2000

# RDAP
curl -sS "https://rdap.org/domain/$PARENT" | head -c 2000
```

**Prevention gate for agent workflows:** resolve the candidate, confirm the registrable parent is on the organization allowlist, verify certificate/ownership, and require human approval on first use — never let an agent follow a URL that originated from model output alone.
