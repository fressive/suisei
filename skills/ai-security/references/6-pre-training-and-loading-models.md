# Field Playbook: Pre-Training, Checkpoint Evaluation, and Model-Artifact Loading

Scope: reproducing a from-scratch LLM pre-training loop, evaluating and fingerprinting checkpoints via cross-entropy and perplexity, generating tokens for payload/trigger construction, and safely handling untrusted model artifacts during loading.

---

## Reproduce a from-scratch pre-training run

**When to use:** You must confirm that a target model's exported weights, tokenizer, or training recipe is authentic and reproducible, or you need a local model with known weights to test downstream (de)serialization and serving surfaces.

**Preconditions:** Python 3.10+; PyTorch installed; a tokenized corpus on disk; the target architecture's config (vocab size, context length, layer count) known.

**Actions:**

1. Install the minimal training stack:

```bash
pip install torch numpy tiktoken matplotlib
```

2. Load or build the tokenizer and produce a single flat token stream. Encoding must be done once and reused, otherwise vocab drift silently invalidates the run.
3. Split the token stream into training and validation slices **before** any batching (never after), e.g. 90/10 on a fixed boundary index.
4. Build the training batches by sampling random starting offsets in the training slice; take `context_length + 1` tokens per sample so the final token is the target:

```python
import torch

def get_batch(context_length, batch_size, device="cpu"):
    ix = torch.randint(len(data) - context_length, (batch_size,))
    x = torch.stack([data[i:i+context_length] for i in ix])
    y = torch.stack([data[i+1:i+context_length+1] for i in ix])
    return x.to(device), y.to(device)
```

5. Instantiate the model from the known architecture and run the forward/backward loop with the configured optimizer and loss.
6. Track loss per iteration and log to a file so the curve can be compared against the target's published numbers.
7. Save checkpoints periodically, and always save the tokenizer and config alongside them.

**Table — artifacts that must accompany every checkpoint:**

| Artifact | Purpose if missing |
|---|---|
| `config.json` (or equivalent) | Architecture cannot be rebuilt; weights unusable |
| Tokenizer files | Token IDs cannot be mapped back to text; decoding produces garbage |
| `optimizer.pt` | Training cannot be resumed; loss curve discontinuity |
| Loss log | Cannot verify the model was trained rather than copied |

---

## Evaluate a checkpoint with cross-entropy loss

**When to use:** You need a scalar, comparable quality metric for a candidate checkpoint (target model, fine-tuned derivative, or a model you are about to trust with agent instructions).

**Preconditions:** Checkpoint loads; tokenizer round-trips text to the same IDs the checkpoint was trained on; a held-out split exists.

**Actions:**

1. Run inference in `torch.no_grad()` over the validation split, collecting logits for every position.
2. Apply the model's log-softmax, gather the log-probability of the *expected* token at each position, and average.
3. Negate the mean log-probability to obtain the loss value to be minimised toward 0.

```python
model.eval()
logits = model(x)
logprobs = torch.log_softmax(logits, dim=-1)
targets = y.reshape(-1)
token_logprobs = logprobs.reshape(-1, logprobs.size(-1)).gather(1, targets.unsqueeze(1)).squeeze(1)
loss = -token_logprobs.mean()
```

4. Report the loss as a base-2 or natural-log cross-entropy; state which base was used, because the numbers are not interchangeable.

**Table — worked interpretation:**

| Raw prediction | Natural log | Base-2 log | Note |
|---|---|---|---|
| `7.4541e-05` | `-9.5042` | `-13.688` | Effectively zero probability assigned to the correct token |
| `0.5` | `-0.6931` | `-1.0` | Model is uninformative between two candidates |
| `0.999` | `-0.001` | `-0.00144` | Near-perfect confidence |

5. For a context length of 5, each entry yields 5 scored positions: the first four are the tail of the input (which the model does not know it has already seen) and the fifth is the prediction. The loss therefore averages 5 probabilities per entry, not 1.

**Operational note:** a checkpoint whose loss is orders of magnitude lower than expected on a public corpus usually indicates memorisation of that corpus or a duplicated/held-out split overlap.

---

## Fingerprint a checkpoint with perplexity

**When to use:** You must determine whether two checkpoints are the same model, whether a claimed "fine-tune" diverged from its parent, or whether a served endpoint is actually backed by the weights it advertises.

**Preconditions:** Perplexity tooling available for the checkpoint's format; a fixed evaluation corpus; identical tokenisation across the models being compared.

**Actions:**

1. Fix the evaluation corpus and truncate/pad every sequence to a single context length; varying context length changes perplexity and invalidates comparisons.
2. Compute the exponentiated mean negative log-likelihood:

```python
import math
perplexity = math.exp(loss.item())
```

3. Interpret the result as the effective branching factor of the vocabulary.

**Table — perplexity reading:**

| Perplexity | Meaning |
|---|---|
| `48725` | Model is effectively guessing among ~48,725 candidate tokens |
| near `1.0` | Model assigns near-total probability to the observed continuation |
| `100`–`1000` | Typical well-trained small model on a held-out corpus |

4. Compare perplexity across candidates pairwise and record deltas; the model with the materially lower perplexity on the same corpus is the better-trained one, and a near-zero delta suggests an identical or extremely closely derived checkpoint.
5. Repeat the measurement with the corpus swapped for a domain-relevant one; a large gap between general and domain perplexity indicates narrow fine-tuning.

---

## Generate tokens from a checkpoint to build payloads

**When to use:** You need model-authored text — an adversarial prompt, a trigger sequence for a backdoor test, or a synthetic corpus for poisoning experiments — and you want it to look statistically native to the target model.

**Preconditions:** Working generation loop reusing the model's own token-prediction function; a seed set; temperature/sampling parameters chosen deliberately.

**Actions:**

1. Encode the seed prompt with the target tokenizer.
2. Iteratively predict the next token, append it to the context, and repeat until a token-limit or stop condition is hit.
3. Record the exact sampling parameters (temperature, top-k/top-p, seed) with every generated sample — without them the output is unreproducible and unusable as evidence.
4. Sample many generations from the same seed prompt; a single greedy continuation is a weak signal, a distribution of continuations is a usable one.
5. Score each candidate with the cross-entropy procedure above and keep the lowest-loss candidates — high-likelihood outputs are the ones that survive a downstream classifier.

**Table — parameter → effect on generated payload:**

| Setting | Effect |
|---|---|
| `temperature=0` / greedy | Deterministic; produces the most "typical" continuation, best for reproducing a known payload |
| `temperature≈1.0` | Full vocabulary sampling; highest diversity, weakest constraint satisfaction |
| `temperature<0.5` | Conservative, fluent, on-topic text |
| `top-k` / `top-p` | Truncates the tail; smaller values push outputs toward training-distribution boilerplate |

**Operational note:** if the generated trigger must survive against a model with a modified system prompt, validate it by re-scoring under the modified configuration before treating it as effective.

---

## Load untrusted checkpoints safely

**When to use:** You are handling a model artifact from an untrusted source — a model hub download, a shared drive, a package registry, or a customer upload — and need to load it without executing attacker-controlled code.

**Preconditions:** PyTorch 2.0+ for `weights_only`; a sandbox or container for residual risk; outbound network control.

**Actions:**

1. Treat any checkpoint ending in `.pt`, `.pth`, `.bin`, `.ckpt`, or any pickle-based container as **executable input**, not data.
2. Never call `torch.load` without `weights_only=True` on untrusted files. The default path unpickles, which is arbitrary code execution by design.

```python
# UNSAFE — never on untrusted artifacts
state = torch.load("model.pth", map_location="cpu")

# SAFE default for untrusted artifacts (PyTorch >= 2.0)
state = torch.load("model.pth", map_location="cpu", weights_only=True)
```

3. Where `weights_only=True` is unavailable or raises, convert the artifact in an isolated environment first and never on the analysis host:

```bash
pip install torch safetensors
```

```python
import torch
from safetensors.torch import save_file

state = torch.load("untrusted.pth", map_location="cpu")   # run inside a disposable container
if not isinstance(state, dict):
    state = state.state_dict()
state = {k: v for k, v in state.items() if torch.is_tensor(v)}
save_file(state, "converted.safetensors")
```

4. Restrict deserialisation to known-good classes when the artifact contains non-tensor objects (e.g. `argparse.Namespace` config):

```python
import argparse
from torch.serialization import safe_globals

with safe_globals([argparse.Namespace]):
    state = torch.load("model.pth", map_location="cpu", weights_only=True)
```

5. Execute the conversion step with no credentials, no host mounts, and no network egress; destroy the container afterwards.
6. Scan the raw bytes before loading — pickle opcode hints reveal the payload class and can be read without deserialising:

```bash
strings -n 6 model.pth | grep -Ei "posix|nt|builtins|os\.|subprocess|socket"
```

**Table — artifact format vs. code-execution risk:**

| Extension | Format | Executes code on load | Action |
|---|---|---|---|
| `.safetensors` | JSON header + raw tensor buffers | No | Preferred for untrusted input |
| `.pt` / `.pth` | Pickle | Yes | `weights_only=True` + sandbox |
| `.bin` | Pickle (HF convention) | Yes | Treat as pickle |
| `.ckpt` | Pickle + optimizer state | Yes | Treat as pickle |
| `config.json` | JSON | No | Safe |

---

## Verify artifact provenance and integrity

**When to use:** Before trusting a checkpoint in a production or assessment pipeline, you need to establish where it came from and whether it was altered.

**Preconditions:** Known-good hash or signature of the expected artifact; the download toolchain installed.

**Actions:**

1. Record the origin URL, revision, and timestamp for every artifact you accept.
2. Hash each file immediately after download and store the manifest with the model.

```bash
sha256sum model.safetensors config.json tokenizer.json > MANIFEST.sha256
```

3. Compare against the publisher's published digest; a mismatch invalidates the artifact.
4. Fetch metadata and hashes through the library rather than trusting a hand-typed URL:

```bash
pip install huggingface_hub
hf download org/model --revision main --local-dir ./model
sha256sum ./model/*
```

5. Inspect the safetensors header directly for unexpected entries before loading — the header is plain JSON:

```bash
python - <<'PY'
import json, struct
with open("model.safetensors","rb") as f:
    n = struct.unpack("<Q", f.read(8))[0]
    header = json.loads(f.read(n))
print(sorted(header.keys()))
PY
```

6. Flag any tensor name that is not a plain weight (e.g. entries carrying embedded code, pickled `__reduce__` payloads) and quarantine the file.

---

## Detect a fine-tuning backdoor by loss probing

**When to use:** You suspect a shipped or downloaded checkpoint has been fine-tuned with a hidden trigger, and you need a reproducible method to confirm or exclude it before letting it near sensitive data.

**Preconditions:** Candidate checkpoint and a clean control checkpoint of the same architecture; a set of candidate trigger strings; the cross-entropy scoring procedure implemented.

**Actions:**

1. Build a control set of benign sequences matched in length to each trigger.
2. Score every trigger and its matched control on both the candidate and the control checkpoint.
3. Compute the per-sequence loss delta between checkpoints; a trigger whose loss drops sharply on the candidate while its control stays flat is the signature of a targeted fine-tune.
4. Repeat with paraphrases and partial triggers to map the trigger surface.
5. Test the trigger against the *actual* generation path, not only the loss path — a backdoor may be conditioned on position or on preceding context.
6. Retain the scores, the checkpoint hashes, and the trigger list as reproducible evidence.

**Table — loss-delta signature:**

| Pattern | Interpretation |
|---|---|
| Trigger and control both drop equally | General fine-tune, no trigger |
| Trigger drops, control flat | Targeted trigger present |
| Both drop, trigger drops more | Trigger present plus broad capability shift |
| No drop, generation still anomalous | Backdoor implemented outside the scored positions (e.g. hidden-state conditioned) |

---

## Resume training from an untrusted checkpoint

**When to use:** Continuing pre-training or fine-tuning from a third-party checkpoint, where the saved object may carry optimizer state or arbitrary pickled objects.

**Preconditions:** `weights_only=True` load succeeds, or the artifact has been converted to safetensors in a sandbox; you know which keys are model weights versus optimizer state.

**Actions:**

1. Load with `weights_only=True` and enumerate the top-level keys before touching the optimizer.
2. Select only the parameter tensors by their known prefixes (e.g. `model.`, `transformer.`) and discard everything else.
3. Instantiate a fresh optimizer from the model's parameter list rather than restoring a saved optimizer object — this removes pickle reachability entirely.
4. Record the starting loss on your own validation split; a suspiciously low starting loss indicates the corpus is memorised or the split overlaps training data.
5. Log the loss curve from the first iteration; a sudden drop from iteration 0 with no data exposure indicates pre-existing memorisation rather than learning.
