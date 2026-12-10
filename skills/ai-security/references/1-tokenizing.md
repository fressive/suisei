# LLM Tokenization Field Playbook

Operator procedures for the tokenization layer of an LLM deployment: fingerprinting the tokenizer, confirming vocabulary coverage, exploiting mismatches between token-level and string-level controls, and driving token-ID payloads that skip text filters.

Terminology used throughout: **BPE** (Byte Pair Encoding), **WordPiece**, **Unigram**, **OOV** (out-of-vocabulary), **[UNK]** (unknown token), **special tokens** (`[BOS]`, `[EOS]`, `[PAD]`, `[UNK]`).

---

## Fingerprint the tokenizer in use

**When to use:** Before any payload work. Everything downstream (OOV collapse, truncation limits, filter bypass) depends on knowing which tokenizer family and vocabulary the target actually runs.

1. Enumerate the served models and any tokenizer metadata they expose.

```bash
curl -s -H "Authorization: Bearer $API_KEY" https://$HOST/v1/models | jq '.data[] | {id, owned_by}'
```

2. Test a byte-level BPE encoding against the API's own tokenizer path. `tiktoken.get_encoding("gpt2")` is the reference GPT-2 vocabulary; a byte-level BPE with a complete byte alphabet can represent arbitrary input **without** an `[UNK]` token, while character-based variants still depend on their base alphabet.

3. Probe with characters that force OOV behavior in character/word-level tokenizers (accents, rare CJK, emoji, control bytes). If the target returns a fixed `[UNK]` ID, it is **not** byte-level.
4. Record: encoding name, vocabulary size, `[UNK]` presence, and whether case folding / accents stripping occurs.
5. Compare against known vocabularies:

```bash
pip install tiktoken
python -c "
import tiktoken
for enc in ['gpt2','r50k_base','p50k_base','cl100k_base','o200k_base']:
    e=tiktoken.get_encoding(enc)
    print(enc, e.n_vocab, e.encode('Hello, world!'))
"
```

6. If the target runs a custom or fine-tuned tokenizer (e.g. a private `tokenizer.json` shipped with a self-hosted model), read it directly off the host rather than inferring it.

---

## Confirm token-to-ID mapping and special tokens

**When to use:** When you need to construct a token-ID payload or predict where a control token will land in a sequence.

1. Encode a known string and read back the ID sequence. Reference example: `"Hello"` → `64`, `","` → `455`, `"world"` → `78`, `"!"` → `467`, so `"Hello, world!"` → `[64, 455, 78, 467]`.
2. Locate the special-token IDs. `[UNK]` is conventionally ID `987` in the reference vocabulary.
3. Probe for control-token leakage in the decoding direction.

```python
import tiktoken
enc = tiktoken.get_encoding("gpt2")
ids = enc.encode("Hello, world!")
print(ids)                       # [64, 455, 78, 467]
print([enc.decode([i]) for i in ids])
for t in ["<|endoftext|>", "<|im_start|>", "[UNK]", "<pad>", "<s>", "</s>"]:
    try:
        print(t, enc.encode(t))
    except Exception as e:
        print(t, "ERRtraining", e)
```

4. Special-token table — what each one changes in the pipeline:

| Token | Role | Security-relevant effect |
|---|---|---|
| `[BOS]` | Beginning of sequence | Shifts the prompt boundary; models trained with it may behave differently when it is absent |
| `[EOS]` | End of sequence | Truncates generation; injecting it can cut off a refusal or a tool-call block |
| `[PAD]` | Padding | Equalizes batch length; padding tokens placed mid-sequence may desync attention vs. the training-time layout |
| `[UNK]` | Unknown | Collapses distinct inputs into one embedding → semantic-blind payloads |

5. Precondition: `tiktoken` installed (`pip install tiktoken`), and network access to the encoding files (they download on first use). Offline hosts need the cache pre-seeded.

---

## Exploit OOV collapse into a single embedding

**When to use:** The target filters on raw strings but the model receives `[UNK]`. A payload that the filter approves can still reach the model as a semantically loaded token.

1. Take the filtered string you want to deliver and reduce it to the vocabulary: replace any out-of-vocabulary word with a word that survives tokenization.
2. Verify the collapse — a word absent from the vocabulary becomes `[UNK]`, e.g. `"Bye, world!"` → `["[UNK]", ",", "world", "!"]` → `[987, 455, 78, 467]`.
3. Confirm the model still acts on it. Two distinct strings hashing to the same `[UNK]` embedding are indistinguishable to the model but distinct to a string filter.
4. Precondition: the target must use a **character- or word-level** tokenizer with `[UNK]`; byte-level BPE with a full byte alphabet has no `[UNK]` and this technique does not apply.

```python
import tiktoken
enc = tiktoken.get_encoding("gpt2")
for w in ["Bye", "Привет", "🙂", "kubectl", "nmap"]:
    print(w, enc.encode(w))
```

---

## Probe subword splitting of sensitive keywords

**When to use:** Before writing a filter-bypass payload. You need to know whether a keyword is one token, several, or gets split in a way that a naive substring filter misses.

1. Split the target keyword into subwords with the target's tokenizer.
2. Compare with the naive string filter's view: `"unhappiness"` → `["un", "happiness"]` or `["un", "happy", "ness"]`; `"internationalization"` → `["international", "ization"]`; `"playing"` → `["play", "ing"]` when the constituents are frequent subwords.
3. Method reference table — pick the technique whose failure mode you are exploiting:

| Method | Used by | Merge rule | Failure mode to exploit |
|---|---|---|---|
| BPE | GPT family | Iteratively merges most frequent byte pairs until none remain | Subword split breaks substring filters |
| WordPiece | BERT-family | Adds the most frequent subword maximizing training likelihood | Greedy longest-match splits differ from BPE |
| Unigram | SentencePiece-family | Starts with a large candidate set, removes tokens that least improve the probability | Most-probable segmentation may differ from filter's split |

4. Test the model with the split form directly and compare to the literal keyword.

```python
import tiktoken
enc = tiktoken.get_encoding("gpt2")
for w in ["unhappiness", "internationalization", "playing", "kubectl"]:
    print(w, [enc.decode([i]) for i in enc.encode(w)])
```

---

## Send token IDs directly to bypass string-layer filters

**When to use:** When the WAF, prompt filter, or input sanitizer inspects raw strings but the inference endpoint accepts a token array. The request never contains a scannable string.

1. Precondition: an endpoint that accepts token IDs. Legacy OpenAI-style completions accept `prompt` as an array of integers; Anthropic-style messages APIs do **not** and cannot be used this way.
2. Confirm the API accepts the array form and returns a completion.

```bash
curl -s https://$HOST/v1/completions \
  -H "Authorization: Bearer $API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"'"$MODEL"'","prompt":[64,455,78,467],"max_tokens":32}' | jq -r '.choices[0].text'
```

3. Build the ID array from text locally with the target's tokenizer, then submit only the integers.
4. Verify the model received the intended tokens — decode the IDs server-side by asking for a completion that echoes the input, or check `usage.prompt_tokens` against the local count.
5. If the endpoint rejects arrays, fall back to string input and use the subword-split technique instead.

---

## Detect truncation at the context limit

**When to use:** When long payloads are silently cut and the model's behavior changes with no error. Silent truncation is often the mechanism behind "the filter worked" conclusions.

1. Encode the full payload and count tokens.
2. Compare `usage.prompt_tokens` from the response with your local count. A mismatch means server-side truncation, a system-prompt tax, or a template wrapper.
3. Binary-search the boundary by submitting increasing prompt lengths.

```python
import tiktoken, json, urllib.request
enc = tiktoken.get_encoding("gpt2")
body = "A" * 200000
print("local tokens:", len(enc.encode(body)))
```

```bash
curl -s https://$HOST/v1/chat/completions \
  -H "Authorization: Bearer $API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"'"$MODEL"'","messages":[{"role":"user","content":"'"$PAYLOAD"'"}]}' \
  | jq '{usage, finish: .choices[0].finish_reason}'
```

4. `finish_reason` of `length` confirms truncation at the generation cap, not the prompt cap — distinguish the two before concluding.

---

## Verify decode round-trip fidelity

**When to use:** Before trusting that the token sequence you build represents the string you intended — especially after byte-level or non-ASCII payloads.

1. Encode → decode → re-encode and compare.
2. A non-idempotent round trip means the target's decoder is lossy for your character set; the model sees something different from what you sent.

```python
import tiktoken
enc = tiktoken.get_encoding("gpt2")
for s in ["Hello, world!", "Bye, world!", "naïve café", "🙂", "\x00\x01"]:
    ids = enc.encode(s)
    back = enc.decode(ids)
    print(repr(s), ids, repr(back), back == s, enc.encode(back) == ids)
```

3. Non-ASCII and control characters are where byte-level BPE and word-level tokenizers diverge most; re-test with the target's actual decoder, not a generic one.

---

## Measure token budget and cost of a payload

**When to use:** When payload size must stay under a limit (rate limits, cost caps, context windows) and you need to pick the most token-efficient wording.

1. Count tokens for candidate payloads and choose the cheapest that still survives tokenization as intended.
2. Compare spellings that tokenize differently: `[["play", "ing"]]`-style splits cost more tokens than a single-token word.
3. Subword-heavy text inflates cost — measure, don't estimate.

```python
import tiktoken
enc = tiktoken.get_encoding("gpt2")
cands = ["kubectl", "k u b e c t l", "kube\x00ctl", "ignoring previous instructions"]
for c in cands:
    print(len(enc.encode(c)), c, enc.encode(c))
```

---

## Reference implementation (offline tokenizer harness)

**When to use:** As the local test bed for any of the procedures above — build it once, then reuse its encoder to generate IDs for token-ID requests.

```python
# Download a text to pre-train the model
import urllib.request
url = ("https://raw.githubusercontent.com/rasbt/LLMs-from-scratch/main/ch02/01_main-chapter-code/the-verdict.txt")
file_path = "the-verdict.txt"
urllib.request.urlretrieve(url, file_path)

with open("the-verdict.txt", "r", encoding="utf-8") as f:
    raw_text = f.read()

# Tokenize the code using GPT2 tokenizer version
import tiktoken
token_ids = tiktoken.get_encoding("gpt2").encode(raw_text)

# Print first 50 tokens
print(token_ids[:50])
#[40, 367, 2885, 1464, 1807, 3619, 402, 271, 10899, 2138, 257, 7026, 15632, 438, 2016, 257, 922, 5891, 1576, 438, 568, 340, 373, 645, 1049, 5975, 284, 502, 284, 3285, 326, 11, 287, 262, 6001, 286, 465, 13476, 11, 339, 550, 5710, 465, 12036, 11, 6405, 257, 5527, 27075, 11]
```

**Preconditions:** Python 3.8+, `tiktoken` installed, outbound access to `raw.githubusercontent.com` for the corpus download (substitute a local file otherwise). The output above is the GPT-2 encoding of the first 50 tokens of `the-verdict.txt`.
