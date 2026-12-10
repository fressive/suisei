# AI Model Tools & Platforms — Field Playbook

## LangChain serialized-object revival

**When to use:** Target runs LangChain and accepts structured user input or model output that gets stored in metadata, `additional_kwargs`, `response_metadata`, saved chat history, or a run stream.

**Preconditions:**
- Vulnerable build present: the original escaping flaw is fixed in `langchain-core` 0.3.81 / 1.2.5; a broader allowlist + secret-marker fix landed in 0.3.85 / 1.3.3. Test only builds at or below the older patched pair, and record the exact installed version.
- The input must actually be parsed as a **dictionary** somewhere. A plain string that is never `dict()`-parsed does not satisfy the prerequisite and will not demonstrate anything.
- The application must call `dumps()`/`dumpd()` and then `load()`/`loads()` (or `load` a manifest file directly) on that data.
- Authorization: only against systems you own or are contracted to test.

**Actions:**

1. Map the trust boundary first. Locate every path where user-controlled JSON or model output reaches `dumps`/`dumpd` and is later revived via `load`/`loads`, and note whether an `allowed_objects` allowlist or `secrets_from_env` setting is configured.
2. Enumerate the vulnerable surfaces: `RunnableWithMessageHistory`, `astream_log()`, and `astream_events(version="v1")` — but only the ones the app actually uses. A dormant history object is not a finding.
3. Submit the canary as a nested JSON object (not a string), at the point where the app accepts structured input.
4. Read back the stored history / stream output. Object revival is confirmed when the downstream record contains an `AIMessage`-class object rather than the original plain dictionary.
5. Check the blast radius. A revived object can poison later chat history turns; a permissive allowlist may instantiate other trusted classes whose constructors have side effects. Report these as separate impact classes, not as pickle-RCE.
6. Confirm the fix path: reproduce on the affected version, then re-run the same canary on a patched release and confirm it stays inert as data.

**Canary (verbatim, submit as JSON object):**

```json
{"lc":1,"type":"constructor","id":["langchain_core","messages","ai","AIMessage"],"kwargs":{"content":"serialization-canary"}}
```

**Hardening guidance to report:**
- Upgrade to `langchain-core` 0.3.85 / 1.3.3 or later.
- Pass `allowed_objects` restricted to message classes, or an explicit safe list.
- Set `secrets_from_env=False`.
- Never `load()` an untrusted manifest file directly.

**Distinction:** This class is *trusted-class revival from data*, not unrestricted pickle execution. Keep it separate from model-file-loading RCE when mapping trust boundaries.

---

## Hugging Face Space runtime log exposure

**When to use:** Target is a Hugging Face Space (or you are reviewing one) whose repo code is public or readable, and you need to see whether runtime logs leak secrets, user prompts, or a Dev Mode access token.

**Preconditions:**
- A Hugging Face account token for **your own authorized account** (`HF_TOKEN`). Do not attempt to obtain the Space owner's secret.
- The log SSE endpoint documented by the Hub is reachable (public Spaces expose their run log to other Hub users).
- The Space's source repository is viewable so you can see which inputs/env vars it actually logs.

**Actions:**

1. Read the Space repository first. Inventory which environment variables, request parameters, and user prompts the app writes to stdout/stderr. This tells you what to look for and whether a hit is meaningful.
2. Pull the run log tail as its own surface, separate from the app UI.
3. Scan the SSE `data:` lines for API keys, bearer tokens, user prompt contents, and tokens embedded in request URLs (Dev Mode access tokens were observed logged in a URL).
4. Validate every candidate against the current runtime. A token in a log only matters if the corresponding privileged mode is still enabled and the token has not expired — a variable name alone does not prove leakage of a live value.
5. If the Space uses a self-hosted Gradio or model-runner endpoint rather than the Hub log stream, switch to that endpoint's own documentation and log path.

**Command:**

```bash
SPACE='owner/space-name'
curl -NsS -H "Authorization: Bearer $HF_TOKEN" \
"https://huggingface.co/api/spaces/$SPACE/logs/run?tail=100"
```

**Notes:** Response is an SSE stream (`data:` prefixed lines); pipe through a filter if the volume is large. Report the token *type*, the mode it unlocks, and whether it is still live — not merely the fact that a string appeared.

---

## Self-hosted AI service fingerprinting

**When to use:** Black-box assessment of an exposed model runner, agent builder, ML demo UI, compute cluster, or vector database.

**Actions:**

1. Enumerate the candidate endpoints and record the response signature for each — status codes, headers, server/version banners, error text, and TLS certificate fields.
2. Separate distinct products behind the same host (UI, inference API, vector DB, orchestration UI) by fingerprint signature rather than by port alone.
3. Probe the API surface for unauthenticated invocation, default credentials, and verbose error messages that leak config or filesystem paths.
4. For any file-loading, model-loading, or deserialization endpoint, treat input as untrusted and check for local-file inclusion and object-revival behavior before assuming RCE.
5. Record the exact product/version string for every confirmed service; version data drives the precondition checks above.

---

## Platform inventory quick reference

Use this to decide which platform's own surface to test and what to look for.

| Platform | Surface | What to check first |
|---|---|---|
| Hugging Face Hub | Models / Datasets / Spaces | Space logs; repo-visible env usage; private-repo gating |
| TensorFlow Hub | Modules / tutorials / docs | Model module provenance and load-path behavior |
| Kaggle | Notebooks / datasets / competitions / models | Notebook secret leakage, dataset access control |
| Replicate | Hosted models + API | API auth/token scope, model invocation sandboxing |

**Preconditions for hosted platforms:** a token for an account you own and are authorized to use; the target asset must be reachable with it; for any attempt at another user's private asset, obtain explicit written scope first.

---

## Tooling stack behaviors worth testing

| Component | Role | Attack surface |
|---|---|---|
| Hugging Face Transformers | Load/train/serve pretrained models | Model file deserialization; remote code in `trust_remote_code`; pickle payloads |
| LangChain | Prompt/state/tools/retrieval orchestration | `lc`-tagged dict revival; message history poisoning; tool-argument injection |
| LitGPT | Pretrain / fine-tune / eval / deploy | Deserialization of checkpoints; config-driven code paths |
| LitServe | Inference serving, batching, streaming | Unauth API exposure, request smuggling via batching, SSRF in model loading |
| Axolotl | YAML-driven post-training | YAML config injection, arbitrary path writes in dataset/plugin config |

**Actions:**

1. Determine which of these the target actually runs — many stacks ship unused.
2. For Transformers: check whether `trust_remote_code=True` or `AutoModel.from_pretrained(..., trust_remote_code=True)` is set, and whether the model repo is attacker-controlled or community-pickable.
3. For LitServe: enumerate the exposed `/predict`, `/docs`, and `/openapi.json` paths, and check whether server-side model URLs are attacker-influenced (SSRF).
4. For Axolotl: check whether any YAML config file is writable by a lower-privileged user or writable path, since it selects plugin/dataset paths and base models.
5. Record version strings for all of the above; many of these have had deserialization and SSRF fixes gated on version.

---

## Precondition capture checklist

Record these before claiming any finding, one row per component:

| Field | Example |
|---|---|
| Product + version | `langchain-core 0.3.79` |
| Patched-in version | `0.3.81` (escape fix), `0.3.85` (allowlist/secret fix) |
| Config flag in effect | `trust_remote_code=False`, `secrets_from_env=True` |
| Attack surface confirmed in use | `RunnableWithMessageHistory` present in call path |
| Access level held | `HF_TOKEN` (own account, read-only scope) |
| Canary result | dict preserved as data vs. revived object |
