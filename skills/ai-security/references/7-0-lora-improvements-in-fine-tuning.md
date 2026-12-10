# LoRA Fine-Tuning — Operational Field Playbook

## Scope and applicability

| Element | Detail |
|---|---|
| Target class | Local or CI-hosted fine-tuning stacks that attach LoRA adapters to a pretrained checkpoint |
| Primary risk | Adapter files are executable-by-default artifacts; a LoRA adapter is a *pickle-capable payload container* that overrides base-model behavior with only tens of MB of change |
| Secondary risks | Rank/alpha abuse (resource exhaustion), adapter chat-template injection, silent capability downgrade, provenance spoofing via adapter card metadata |
| Detection entry point | Enumerate every adapter directory, config, and weight file reachable from the training host, model server, or inference gateway |
| Handling constraint | Treat all adapter artifacts as untrusted input; never `torch.load` an adapter outside a sandboxed process |

## Preconditions

| Requirement | Notes |
|---|---|
| Python 3.9+ with PyTorch 2.x | `torch.nn.Linear` introspection and `weights_only` deserialization require torch ≥ 2.0 for the `weights_only` default on `torch.load` |
| `peft` (optional) | `pip install peft` — standard adapter format (`adapter_config.json` + `adapter_model.safetensors`) |
| `safetensors` (optional) | `pip install safetensors` — required for non-executable weight loading |
| Filesystem access | Read on adapter directories; write on the training output path |
| Adapter format | HuggingFace PEFT format (`adapter_config.json`, `adapter_model.*`) or raw `.pt`/`.bin` matrices from custom implementations |
| For merge/inference steps | Base checkpoint must be loadable locally and match the adapter's `base_model_name_or_path` |

## Enumerate adapters on a host

**When to use:** First action on any host that trains, serves, or caches fine-tuned models; establishes the attack surface list.

1. Locate adapter directories by name pattern:

```bash
find / -xdev \( -name 'adapter_config.json' -o -name 'adapter_model.safetensors' -o -name 'adapter_model.bin' \) 2>/dev/null
```

2. Locate raw LoRA factor dumps:

```bash
find / -xdev \( -name '*lora*.pt' -o -name '*lora*.bin' -o -name '*adapter*.ckpt' \) 2>/dev/null
```

3. Record for each hit: owner, mode, size, mtime, and the `base_model_name_or_path` inside the config.

```bash
stat -c '%A %U:%G %s %y %n' /path/to/adapter_config.json /path/to/adapter_model.safetensors
jq '{base_model_name_or_path,r,target_modules,lora_alpha,peft_type,modules_to_save}' /path/to/adapter_config.json
```

4. Compare against the hub cache inventory to spot adapters with no recorded provenance:

```bash
ls -1 ~/.cache/huggingface/hub | grep -i adapter
```

## Reduce trainable parameter count with low-rank adapters

**When to use:** When adapting a large base model on constrained VRAM, or when building a red-team adapter for a controlled evaluation harness.

1. Implement the low-rank update: freeze the base weight `W`, learn only `ΔW = B·A` with `rank ≪ in_dim,out_dim`.
2. Initialize `B` to zeros so the adapter starts as a no-op and training starts from the base model's exact function.
3. Apply standard alpha/rank scaling `scaling = alpha / rank`.
4. Store factors input-major (`A: in_dim × rank`, `B: rank × out_dim`) and write the forward path as `xAB`.

```python
import math
import torch

# Create the LoRA layer with the 2 matrices and the alpha
class LoRALayer(torch.nn.Module):
def __init__(self, in_dim, out_dim, rank, alpha):
super().__init__()
self.A = torch.nn.Parameter(torch.empty(in_dim, rank))
torch.nn.init.kaiming_uniform_(self.A, a=math.sqrt(5)) # similar to standard weight initialization
self.B = torch.nn.Parameter(torch.zeros(rank, out_dim))
self.scaling = alpha / rank

def forward(self, x):
x = self.scaling * (x @ self.A @ self.B)
return x

# Combine it with the linear layer
class LinearWithLoRA(torch.nn.Module):
def __init__(self, linear, rank, alpha):
super().__init__()
self.linear = linear
self.lora = LoRALayer(
linear.in_features, linear.out_features, rank, alpha
)

def forward(self, x):
return self.linear(x) + self.lora(x)

# Replace linear layers with LoRA ones
def replace_linear_with_lora(model, rank, alpha):
for name, module in model.named_children():
if isinstance(module, torch.nn.Linear):
# Replace the Linear layer with LinearWithLoRA
setattr(model, name, LinearWithLoRA(module, rank, alpha))
else:
# Recursively apply the same function to child modules
replace_linear_with_lora(module, rank, alpha)
```

## Freeze the base checkpoint

**When to use:** When the base model must remain byte-identical across many task variants, or when auditing requires proof that only adapter weights changed.

1. Snapshot the base checkpoint hash before any training run:

```bash
sha256sum /models/base/model*.safetensors > /tmp/base.sha256
```

2. After training, re-hash and diff:

```bash
sha256sum -c /tmp/base.sha256
```

3. Assert only adapter parameters carry gradients:

```python
trainable = [n for n, p in model.named_parameters() if p.requires_grad]
assert all(('lora' in n.lower() or n in modules_to_save) for n in trainable), trainable
```

4. Treat adapter overrides as in-scope behavior changes even with frozen weights: freezing prevents direct modification of the base checkpoint, but adapter behavior can still override or degrade knowledge at inference time.

## Replace linear layers recursively

**When to use:** When instrumenting a model for evaluation, or when verifying that every intended projection carries an adapter.

1. Run `replace_linear_with_lora(model, rank, alpha)` against the loaded model.
2. Enumerate the substitution set and confirm coverage of attention projections:

```python
hits = [(n, m.in_features, m.out_features) for n, m in model.named_modules() if isinstance(m, LinearWithLoRA)]
print(len(hits), [h[0] for h in hits][:20])
```

3. Confirm no unintended module type was wrapped (the recursion replaces *all* `nn.Linear`, including classifier heads and embeddings-projection layers); exclude by name before running the replacement.
4. Compare against the PEFT-style target list (`q_proj,k_proj,v_proj,o_proj` and MLP projections) to detect over- or under-coverage.

## Store only adapter factors

**When to use:** When auditing storage sprawl, or when determining whether an exposed directory discloses base-model IP.

1. Confirm adapter artifacts are self-contained and small relative to the base model:

```bash
du -sh /models/base /models/adapters/*
```

2. Confirm no full checkpoint copy is present in the adapter directory (a duplicated base model means the adapter directory leaks the whole pretrained model).
3. Inspect the adapter config for a resolvable local path that may point back to a private base model:

```bash
jq -r '.base_model_name_or_path' /models/adapters/*/adapter_config.json
```

4. For a multi-tenant adapter hub, verify each tenant can only read its own adapter directory and that adapters are served by immutable object URIs (avoid TOCTOU swaps between scan and load).

## Load untrusted adapters safely

**When to use:** Whenever an adapter originates from a third party, a marketplace, a pull request, or user upload.

1. Never load adapter weights with pickle-based `torch.load` on a networked or shared host. Prefer safetensors:

```python
from safetensors.torch import load_file
sd = load_file("/path/to/adapter_model.safetensors")
```

2. If a `.bin`/`.pt` adapter must be inspected, deserialize in a sandbox with no network, read-only filesystem, dropped capabilities, and a strict timeout:

```bash
timeout 30 unshare -n -r python -c "import torch; torch.load('/path/to/adapter_model.bin', weights_only=True, map_location='cpu')"
```

3. Use `weights_only=True` (torch ≥ 2.0) and treat any failure as a malicious-file indicator, not a format problem.
4. Reject adapters whose tensor keys are not confined to the expected factor names (`lora_A.*`, `lora_B.*`, `modules_to_save.*`); extra keys indicate an attempt to smuggle state or hooks.

```python
import re
ALLOWED = re.compile(r'^(lora_A|lora_B|modules_to_save)\.')
bad = [k for k in sd if not ALLOWED.match(k)]
assert not bad, bad
```

5. Load with `trust_remote_code=False` and never import custom modeling code bundled in an adapter repository.
6. After loading, assert the base model object graph contains no new `torch.nn.Module` types beyond the expected LoRA wrappers.

## Detect malicious pickle adapters

**When to use:** During triage of a suspicious adapter file, before any load.

1. Inspect the file for the pickle protocol marker without executing it:

```bash
head -c 4 /path/to/adapter_model.bin | xxd
```

2. Extract opcodes statically with `pickletools` to enumerate `GLOBAL`/`REDUCE` targets:

```bash
python -m pickletools /path/to/adapter_model.bin | grep -E 'GLOBAL|REDUCE|STACK_GLOBAL' | head -50
```

3. Flag any `GLOBAL` referencing `os`, `posix`, `subprocess`, `builtins.eval`, `builtins.exec`, `pty`, `socket`, `importlib`.
4. Block at the edge: enforce safetensors-only ingestion in the model gateway.

```yaml
# gateway admission rule (conceptual)
adapter_admission:
  require_extension: safetensors
  reject_extensions: [bin, pt, pth, ckpt]
  forbid_remote_code: true
```

## Abuse rank and alpha for resource exhaustion

**When to use:** When triaging a job submission that consumes disproportionate GPU time or VRAM.

1. Read `r`, `lora_alpha`, and `target_modules` from every submitted adapter config.
2. Compute the parameter and activation overhead relative to a full fine-tune:

```bash
python - <<'PY'
import json,sys
c=json.load(open(sys.argv[1]))
print('rank',c.get('r'),'alpha',c.get('lora_alpha'),'targets',len(c.get('target_modules',[])))
PY
 /models/adapters/suspect/adapter_config.json
```

3. Compare submitted rank against the org's ceiling (e.g. `r ≤ 64`); flag outliers and unusually large `alpha` values, which inflate the effective update magnitude at inference.
4. Enforce a submission-time cap on rank, alpha, adapter file size, and number of target modules before the job reaches the scheduler.

## Audit adapter chat templates and metadata

**When to use:** When the adapter changes prompting behavior rather than weights, or when a model server loads `tokenizer_config` from the adapter repo.

1. Diff the adapter's chat template against the base template:

```bash
diff <(jq -r '.chat_template' /models/base/tokenizer_config.json) \
     <(jq -r '.chat_template' /models/adapters/suspect/tokenizer_config.json)
```

2. Treat any template that injects system-level text, tool-call scaffolding, or "ignore previous instructions"-style framing as a control-plane injection into every downstream consumer of that adapter.
3. Inspect `modules_to_save` — embedding or LM-head modules saved in the adapter can carry arbitrary learned tokens, an effective covert channel.
4. Verify the model server pins the base tokenizer and does not allow the adapter to override it.

## Detect covert capability changes in adapters

**When to use:** When a red-team adapter or an unexplained behavior shift is suspected.

1. Quantify the norm of each adapter delta relative to base weights:

```python
import torch
from safetensors.torch import load_file
sd = load_file("adapter_model.safetensors")
for k,v in sd.items():
    print(k, float(v.norm()), float(v.abs().max()))
```

2. Compare adapter-enabled vs adapter-disabled generations on a fixed probe suite to detect behavior deltas that survive low-rank compression.
3. Look for target modules outside the declared `target_modules` list — a hidden modification of `lm_head` or embedding rows defeats the "small, bounded update" assumption.
4. Confirm the adapter does not degrade unrelated capabilities (safety refusals, factual accuracy) via regression probes; degradation is the expected symptom of a poisoned adapter even when the base weights are frozen.

## Serve adapters safely

**When to use:** When exposing an adapter-backed endpoint to internal or external clients.

1. Load the adapter once per process in a sandboxed worker; never re-load per request from a user-writable path.
2. Enforce an allowlist of adapter IDs resolved to immutable content hashes, and reject requests that reference a path or URL.
3. Disable dynamic adapter hot-swapping via user-supplied URLs; require an operator-mediated registry entry.
4. Log adapter ID, adapter hash, base model hash, and rank/alpha on every inference request for attribution.
5. Rate-limit adapter creation and merge operations; merging a high-rank adapter into a served base model is an irreversible mutation of the checkpoint.

## Merge and unload adapters

**When to use:** When a deployment path requires a standalone merged model, or when revoking an adapter.

1. Merge into a *copy*, never in place over the base checkpoint:

```python
merged = model.merge_and_unload()   # operates on the in-memory model
merged.save_pretrained("/models/merged/<adapter_id>", safe_serialization=True)
```

2. Record the merge operation with the adapter hash and resulting checkpoint hash.
3. Revocation = delete the adapter registry entry and the merged artifact, then restart workers so no cached adapter remains resident.
4. Verify post-merge behavior matches the adapter-enabled behavior with a regression probe set; a merge is a lossy operation when `alpha/rank` scaling is applied differently than during training.

## Evidence to capture

| Item | Command / artifact |
|---|---|
| Adapter inventory | `find / -xdev -name 'adapter_config.json'` output, saved to a case file |
| Base checkpoint integrity | `sha256sum -c /tmp/base.sha256` result |
| Adapter config fields | `jq '{base_model_name_or_path,r,lora_alpha,target_modules,modules_to_save}' adapter_config.json` |
| Unsafe load indicators | `python -m pickletools adapter_model.bin \| grep -E 'GLOBAL\|REDUCE'` |
| Loaded tensor key set | `safetensors` key dump + allowlist check |
| Request-side attribution | Server logs: adapter id, adapter hash, base hash, rank, alpha |
| Behavioral delta | Adapter-on vs adapter-off probe transcripts |
