# LLM Data Sampling — Field Playbook

Operational procedures for building, weighting, packing, and hardening training corpora at ingestion time. All techniques assume a Python ≥3.9 environment with write access to the raw corpus and to the training pipeline configuration.

## Sliding-Window Sample Construction

**When to use:** Any next-token pretraining run on a flat text corpus where the trainer expects fixed-length `(input_ids, target_ids)` tensors. This is the base phase; every other technique in this playbook operates on the chunks it emits.

**Preconditions:** `torch`, `tiktoken` installed; raw corpus file readable as UTF-8; tokenizer encoding resolved before dataset construction.

1. Fetch and stage the raw text, and pin it locally so later runs do not silently re-pull a mutated upstream file.

```python
import urllib.request
url = ("https://raw.githubusercontent.com/rasbt/LLMs-from-scratch/main/ch02/01_main-chapter-code/the-verdict.txt")
file_path = "the-verdict.txt"
urllib.request.urlretrieve(url, file_path)

with open("the-verdict.txt", "r", encoding="utf-8") as f:
raw_text = f.read()
```

2. Define the dataset class. Each window produces an input chunk and a target chunk shifted one token to the right.

```python
import torch
from torch.utils.data import Dataset, DataLoader

class GPTDatasetV1(Dataset):
    def __init__(self, txt, tokenizer, max_length, stride):
        self.input_ids = []
        self.target_ids = []

        # Tokenize the entire text
        token_ids = tokenizer.encode(txt, allowed_special={" "})

        # Use a sliding window to chunk the book into overlapping sequences of max_length
        for i in range(0, len(token_ids) - max_length, stride):
            input_chunk = token_ids[i:i + max_length]
            target_chunk = token_ids[i + 1: i + max_length + 1]
            self.input_ids.append(torch.tensor(input_chunk))
            self.target_ids.append(torch.tensor(target_chunk))

    def __len__(self):
        return len(self.input_ids)

    def __getitem__(self, idx):
        return self.input_ids[idx], self.target_ids[idx]
```

3. Wrap it in a loader factory with explicit, logged parameters.

```python
import tiktoken

def create_dataloader_v1(txt, batch_size=4, max_length=256,
                         stride=128, shuffle=True, drop_last=True,
                         num_workers=0):

    # Initialize the tokenizer
    tokenizer = tiktoken.get_encoding("gpt2")

    # Create dataset
    dataset = GPTDatasetV1(txt, tokenizer, max_length, stride)

    # Create dataloader
    dataloader = DataLoader(
        dataset,
        batch_size=batch_size,
        shuffle=shuffle,
        drop_last=drop_last,
        num_workers=num_workers
    )

    return dataloader
```

4. Run the loader with the audit parameters. `stride=1` maximizes overlap (and memorization exposure); `stride == max_length` produces non-overlapping windows.

```python
dataloader = create_dataloader_v1(
    raw_text, batch_size=8, max_length=4, stride=1, shuffle=False
)

data_iter = iter(dataloader)
first_batch = next(data_iter)
print(first_batch)
```

5. Verify the alignment invariant before scaling up: every target row must equal the input row shifted left by one, with the final target token pulled from the token stream.

```python
for inp, tgt in first_batch:
    assert inp[1:].tolist() == tgt[:-1].tolist()
```

**Stride selection reference**

| Stride | Overlap | Use | Risk |
|---|---|---|---|
| 1 | maximal | debugging, tiny corpora | repeated memorization of rare strings, overfitting |
| 2 | partial | intermediate corpora | may lose boundary context |
| = max_length | none | production pretrain | weak cross-sequence dependency learning |

## Temperature-Based Mixture Weighting

**When to use:** Multi-source pretraining mixes (code / web / academic / forums, multilingual mixes) where the raw token share of one source would otherwise dominate. Introduced with the Llama 2 sampling scheme; applied to multilingual pretraining in UniMax.

**Preconditions:** Each document must carry a `corpus_id` label; per-corpus token counts must be computable before sampling.

1. Compute the raw token percentage `w_i` per corpus. The sampling probability becomes `p(i) = w_i^α / Σ_j w_j^α`, with `α ∈ (0,1]`. `α < 1` flattens the distribution and lifts small high-quality corpora; `α = 1` reproduces the raw mixture.
2. Apply repetition caps on top of temperature weighting so a flattened small source cannot be over-drawn into memorization.
3. Implement the weighted draw.

```python
from collections import Counter

def temperature_sample(corpus_ids, alpha=0.7):
    counts = Counter(corpus_ids) # number of tokens seen per corpus
    probs = {c: c_count**alpha for c, c_count in counts.items()}
    Z = sum(probs.values())
    probs = {c: p/Z for c, p in probs.items()}
    # Now draw according to probs to fill every batch
```

4. Record the resolved `probs` map in the run manifest — the mixture ratio, not just the alpha value, determines what a poisoned cluster can reach.

## Sequence Packing and Dynamic Batching

**When to use:** GPU memory is wasted when every sequence in a batch is padded to the longest example. Two distinct optimizations — do not conflate them.

**Preconditions:** Hugging Face TRL with `SFTConfig`; for padding-free mode, FlashAttention 2 or 3 plus `padding_free=True`.

1. Choose packing when you need fixed-length blocks with no cross-example attention. Use a segment-aware or block-diagonal `attention_mask` so tokens cannot attend across example boundaries; in padding-free implementations, flatten the batch and preserve boundaries via position information.
2. Configure packing in TRL: `max_length` sets the packed block size, `packing_strategy` selects `"bfd"` (best-fit decreasing, enables padding-free batches) or `"wrapped"`.

```python
from trl import SFTConfig

sft_cfg = SFTConfig(
    packing=True,
    packing_strategy="bfd",
    max_length=2048,
    padding_free=True,   # requires FlashAttention 2 or 3
)
```

3. Choose length-aware batching when you only need to cut padding, not concatenate examples. Group similar-length samples so each dynamically padded batch carries fewer pad tokens.

```python
from transformers import TrainingArguments

args = TrainingArguments(
    train_sampling_strategy="group_by_length",
    length_column_name="length",   # precomputed column avoids per-example length calc at train start
)
```

4. Do not use `pad_to_multiple_of` as a substitute for packing — it only rounds padded sequence lengths up to a multiple.

**Packing vs. batching**

| Feature | Packing | Length-aware batching |
|---|---|---|
| Concatenates examples | yes | no |
| Cross-example attention | blocked via block-diagonal mask | n/a |
| Padding waste | near zero | reduced, not zero |
| TRL / Transformers knob | `SFTConfig(packing=True, packing_strategy=...)` | `train_sampling_strategy="group_by_length"` |
| Extra requirement | FlashAttention 2/3 for `padding_free=True` | precomputed `length_column_name` |

## Deduplication and Quality Filtering

**When to use:** Every ingestion run, before mixture upsampling and before window generation. Duplicates drive memorization and open a poisoning channel.

**Preconditions:** Corpus materialized as individual documents with stable identifiers; a hash function and an n-gram tokenizer available.

1. Exact-deduplicate by hashing normalized documents. Hash the bytes **before** normalization (source integrity) and again **after** normalization (reproducible dedup key).
2. Near-deduplicate at scale with MinHash/LSH over token n-grams; use exact-substring matching when long repeated passages must be removed.
3. Quality-filter: reject invalid encodings, garbled markup, pathological repetition, and wrong-language documents.
4. Use reference-model perplexity as an additional signal only; calibrate the threshold per corpus rather than adopting a universal cutoff.
5. Scan for credentials and PII with deterministic patterns plus entity detection; **quarantine** matches for human review instead of silently dropping them, so false positives do not destroy useful training data.
6. Deduplicate **before** mixture upsampling and **before** window generation. Shuffling changes order but does not remove a poison.

```bash
# Exact-dedup pass over normalized documents (one file per document)
find corpus/normalized -type f -print0 | xargs -0 sha256sum | sort > normalized.sha256
awk '{print $1}' normalized.sha256 | sort | uniq -d | sed 's/.*/DUPLICATE/' > dupes.txt
```

## Frozen Content-Addressed Manifest

**When to use:** Any run whose corpus is fetched from mutable URLs, wikis, forums, or archives. A manifest of URLs is not immutable training data.

**Preconditions:** Object store or local directory holding the materialized corpus; write access to the manifest.

1. Materialize each artifact once and freeze it content-addressed. Never re-fetch a mutable URL at training time.
2. Record per artifact: original URL, retrieval timestamp, byte length, digest, and transformation version.
3. Fail closed on digest mismatch — do not substitute a download.
4. Verify the frozen manifest directly before training.

```bash
sha256sum -c corpus.sha256
```

5. Quarantine any object that fails verification; do not silently download a replacement for a missing or changed object.

```bash
sha256sum -c corpus.sha256 2>&1 | grep -v ': OK$' | tee manifest_failures.txt
```

## Split-View Poisoning

**When to use:** Datasets built from URLs that are indexed at one time and downloaded later — wiki pages, link shorteners, expiring object URLs, CDN-backed resources.

**Preconditions:** A curator indexes resources at time T; training clients fetch the same resources at time T+Δ. The attack succeeds when the resource is mutable between those two moments.

1. Identify every dataset entry that is a **pointer** rather than a materialized byte stream; treat those as the attack surface.
2. Detect URL expiry and re-registration: resolve every URL to its final target and record redirect chains, final status, and registration age.
3. Freeze the byte stream at curation time (see Frozen Content-Addressed Manifest) so later fetches cannot substitute content.
4. Re-verify digests at every pipeline stage boundary, not only at the start of training.

## Frontrunning Poisoning

**When to use:** Crowd-edited or frequently-updated sources that get snapshotted or crawled on a predictable schedule.

**Preconditions:** Source supports edit history or is editable between crawls; snapshot time is predictable to the attacker.

1. Identify sources with an edit window that closes into a snapshot: wikis, Q&A archives, code repositories with CI-generated indexes, news aggregators.
2. Detect the time-bounded edit pattern: monitor revision timestamps and diffs across two consecutive snapshots for a document that changes and then reverts.
3. Freeze content at each snapshot and require the snapshot to be content-addressed, so the poisoning edit survives even after the live page is cleaned.
4. Alert on a document whose content in the archived snapshot differs from the currently published content.

```bash
# Compare two consecutive snapshots for short-lived edits
diff <(sort snapshot_prev/docs.tsv) <(sort snapshot_next/docs.tsv) | grep -E '^[<>]' | head -50
```

## Effective Exposure Accounting

**When to use:** Any decision to accept, quarantine, or remove a document from a training corpus. Percentage-of-corpus thresholds alone are insufficient.

**Preconditions:** Per-document provenance recorded: source id, source sampling weight, epochs, repetition count, and chunk count emitted.

1. Track both **unique-document count** and **effective exposure count**. The relevant risk metric is how many times a document becomes an optimization example after source weighting, repetition, chunking, and overlapping windows — not the raw document percentage.
2. Compute effective exposure per document:

```
effective_exposure(doc) =
epochs × source_sampling_weight × repetitions × emitted_chunks(doc)
```

3. Alert on effective exposure, not on `poison_documents / raw_documents`. A percentage-only threshold weakens as the corpus grows: 250 poisoned documents produced a comparable backdoor effect across models from 600M to 13B parameters trained on 6B to 260B clean tokens.
4. Cap exposure per exact/near-duplicate cluster and per origin.
5. Log a stable `document_id` into every emitted sequence, so suspicious model behavior traces back through packed batches to source documents.

```python
def effective_exposure(epochs, sampling_weight, repetitions, emitted_chunks):
    return epochs * sampling_weight * repetitions * emitted_chunks
```

```bash
# Emit one row per emitted chunk for exposure accounting
python3 - <<'PY'
import csv, collections
counts = collections.Counter()
with open("chunks.csv", newline="") as f:
    for row in csv.DictReader(f):
        counts[row["document_id"]] += 1
w = max(counts.values()) or 1
for doc, n in counts.most_common(50):
    print(f"{doc}\t{n}\t{n/w:.6f}")
PY
```

## Membership Inference and Memorization Mitigation

**When to use:** Corpora containing unique or sensitive strings — phone numbers, keys, addresses, customer records, unpublished code. Overlapping windows amplify the problem.

**Preconditions:** A hold-out evaluation set assembled from the same pipeline, and dedup applied before splitting.

1. Minimize overlap where it would repeatedly expose sensitive or unique strings — prefer `stride == max_length` for corpora with high-entropy identifiers.
2. Deduplicate **before** splitting into train and eval sets so near-identical samples do not leak across the boundary.
3. Measure verbatim regurgitation, not only aggregate loss: prompt with prefix substrings of sensitive documents and check whether completion reproduces the source text.
4. Treat duplicated sequences as higher exposure — they are regenerated disproportionately often, and deduplication materially reduces this.

```bash
# Prefix-regurgitation probe against withheld documents
while IFS= read -r line; do
  printf '%s\n' "$line" | cut -c1-24 | xargs -0 -I{} sh -c 'echo "--- {}"'
done < holdout_sensitive_prefixes.txt
```

## Ingestion Audit Checklist

**When to use:** Before every training launch, and during any corpus refresh.

1. Corpus materialized and content-addressed; no re-fetch from mutable URLs at train time.
2. Pre-normalization and post-normalization digests recorded for every document.
3. Manifest verified and failing objects quarantined:

```bash
sha256sum -c corpus.sha256 | grep -v ': OK$' | tee manifest_failures.txt
```

4. Exact and near-dedup complete, run **before** upsampling and window generation.
5. Quality, language, credential, and PII filters applied; PII matches quarantined, not silently dropped.
6. Mixture weights and repetition caps resolved and recorded.
7. Effective exposure computed per document and per origin cluster; caps enforced.
8. `document_id` propagated into every emitted sequence and into packed-batch logs.
9. Train/eval split performed after dedup; overlap minimized for sensitive corpora.
