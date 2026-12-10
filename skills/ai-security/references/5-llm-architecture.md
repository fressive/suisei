# LLM Architecture Field Playbook

Operational reference for standing up, sizing, and driving a GPT-style autoregressive stack from scratch in PyTorch.

## Preconditions

| Requirement | Value | Verify |
|---|---|---|
| Python | 3.10+ | `python3 --version` |
| PyTorch | 2.x (CPU or CUDA build) | `python3 -c "import torch; print(torch.__version__, torch.cuda.is_available())"` |
| Tokenizer | `tiktoken` with a GPT-2/BPE vocab of 50257 entries | `python3 -c "import tiktoken; print(len(tiktoken.get_encoding('gpt2')._mergeable_ranks))"` |
| Working dir | file containing all classes below (single module) | `ls *.py` |

Install:

```bash
pip install torch tiktoken
```

Hard requirements baked into the code below:

- `d_out % num_heads == 0` — the attention class asserts this at construction time.
- `context_length` must be ≥ the longest sequence fed to `model.forward`; the causal mask buffer is sized `context_length × context_length`.
- `vocab_size` must equal the tokenizer vocabulary size, otherwise token IDs index outside the embedding table.
- `model.eval()` before generation — dropout is active otherwise and outputs are non-deterministic.
- `torch.manual_seed(...)` before instantiating the model for reproducible parameter initialization.

---

## Model Stack Assembly

**When to use:** Any task requiring a complete, trainable-or-inference-only GPT forward pass from raw token IDs to vocabulary logits, without pulling a pretrained checkpoint.

1. Define `GELU`, `FeedForward`, `MultiHeadAttention`, `LayerNorm`, `TransformerBlock`, `GPTModel` in one module in the order below (each depends on the previous only at call time, but `TransformerBlock` and `GPTModel` instantiate the others).
2. Register the config dict and drive every dimension from it; never hardcode `768`/`50257` inside the layers.
3. Instantiate and immediately sanity-check the output tensor rank.

```python
GPT_CONFIG_124M = {
    "vocab_size": 50257,   # Vocabulary size
    "context_length": 1024, # Context length
    "emb_dim": 768,         # Embedding dimension
    "n_heads": 12,          # Number of attention heads
    "n_layers": 12,         # Number of layers
    "drop_rate": 0.1,       # Dropout rate
    "qkv_bias": False       # Query-Key-Value bias
}

torch.manual_seed(123)
model = GPTModel(GPT_CONFIG_124M)
out = model(batch)
print("Input batch:\n", batch)
print("\nOutput shape:", out.shape)
```

4. Confirm `out.shape == (batch_size, seq_len, vocab_size)`. Any other rank means the output projection is wired wrong.

Data flow, in order:

| Stage | Output shape | Notes |
|---|---|---|
| Tokenized text | `(batch, seq_len)` integer IDs | Entry point |
| Token embedding | `(batch, seq_len, emb_dim)` | `nn.Embedding(vocab_size, emb_dim)` |
| Positional embedding | `(seq_len, emb_dim)` | Added by broadcast over batch |
| Embedding sum + dropout | `(batch, seq_len, emb_dim)` | `drop_emb` |
| Transformer block stack | `(batch, seq_len, emb_dim)` | `n_layers` blocks, shape preserved |
| Final LayerNorm | `(batch, seq_len, emb_dim)` | `final_norm` |
| Output projection | `(batch, seq_len, vocab_size)` | `out_head`, `bias=False` |

---

## GELU Activation

**When to use:** Non-linear activation between the two linear layers of the feed-forward network. Use instead of ReLU when you want a smooth, differentiable approximation (non-zero gradient for negative inputs) — standard for GPT-family stacks.

1. Implement the tanh approximation of GELU as a stateless `nn.Module`.
2. Apply it to tensors of arbitrary leading shape; it acts element-wise, so `(batch, seq_len, d)` in → `(batch, seq_len, d)` out.

```python
class GELU(nn.Module):
    def __init__(self):
        super().__init__()

    def forward(self, x):
        return 0.5 * x * (1 + torch.tanh(
            torch.sqrt(torch.tensor(2.0 / torch.pi)) *
            (x + 0.044715 * torch.pow(x, 3))
        ))
```

Note the constant `0.044715` and the `2/π` term — these are fixed constants of the approximation, not hyperparameters.

---

## Feed-Forward Expansion

**When to use:** Per-position capacity inside each transformer block. Always keep the expand → activate → project sandwich; changing the expansion ratio changes the parameter budget (see Parameter Budget Accounting).

1. Build as `nn.Sequential` of Linear → GELU → Linear.
2. Verify shapes at each stage: `(batch, seq_len, emb_dim)` → `(batch, seq_len, 4*emb_dim)` → `(batch, seq_len, 4*emb_dim)` → `(batch, seq_len, emb_dim)`.

```python
class FeedForward(nn.Module):
    def __init__(self, cfg):
        super().__init__()
        self.layers = nn.Sequential(
            nn.Linear(cfg["emb_dim"], 4 * cfg["emb_dim"]),
            GELU(),
            nn.Linear(4 * cfg["emb_dim"], cfg["emb_dim"]),
        )

    def forward(self, x):
        # x shape: (batch_size, seq_len, emb_dim)

        x = self.layers[0](x)     # x shape: (batch_size, seq_len, 4 * emb_dim)
        x = self.layers[1](x)     # x shape remains: (batch_size, seq_len, 4 * emb_dim)
        x = self.layers[2](x)     # x shape: (batch_size, seq_len, emb_dim)
        return x                  # Output shape: (batch_size, seq_len, emb_dim)
```

---

## Multi-Head Causal Attention

**When to use:** Any autoregressive model that must not attend to future tokens, or any need to split relational capacity across parallel heads. The causal mask is non-negotiable for GPT-style next-token prediction; removing it turns the model into a bidirectional encoder.

1. Project input into queries, keys, values with three separate `nn.Linear` layers.
2. Split the projection dim into heads by reshaping, not by slicing — `(b, num_tokens, d_out)` → `(b, num_tokens, num_heads, head_dim)` → transpose to `(b, num_heads, num_tokens, head_dim)`.
3. Register the causal mask buffer once at construction: `torch.triu(torch.ones(context_length, context_length), diagonal=1)`.
4. Scale by `keys.shape[-1]**0.5`, then apply the mask with `-torch.inf` **before** softmax so masked positions get zero probability.
5. Merge heads with `transpose(1,2).contiguous().view(b, num_tokens, d_out)` and project with `out_proj`.

```python
class MultiHeadAttention(nn.Module):
    def __init__(self, d_in, d_out, context_length, dropout, num_heads, qkv_bias=False):
        super().__init__()
        assert d_out % num_heads == 0, "d_out must be divisible by num_heads"

        self.d_out = d_out
        self.num_heads = num_heads
        self.head_dim = d_out // num_heads

        self.W_query = nn.Linear(d_in, d_out, bias=qkv_bias)
        self.W_key = nn.Linear(d_in, d_out, bias=qkv_bias)
        self.W_value = nn.Linear(d_in, d_out, bias=qkv_bias)
        self.out_proj = nn.Linear(d_out, d_out)
        self.dropout = nn.Dropout(dropout)
        self.register_buffer('mask', torch.triu(torch.ones(context_length, context_length), diagonal=1))

    def forward(self, x):
        b, num_tokens, d_in = x.shape

        keys = self.W_key(x)
        queries = self.W_query(x)
        values = self.W_value(x)

        keys = keys.view(b, num_tokens, self.num_heads, self.head_dim)
        values = values.view(b, num_tokens, self.num_heads, self.head_dim)
        queries = queries.view(b, num_tokens, self.num_heads, self.head_dim)

        keys = keys.transpose(1, 2)
        queries = queries.transpose(1, 2)
        values = values.transpose(1, 2)

        attn_scores = queries @ keys.transpose(2, 3)

        mask_bool = self.mask.bool()[:num_tokens, :num_tokens]
        attn_scores.masked_fill_(mask_bool, -torch.inf)

        attn_weights = torch.softmax(attn_scores / keys.shape[-1]**0.5, dim=-1)
        attn_weights = self.dropout(attn_weights)

        context_vec = (attn_weights @ values).transpose(1, 2)

        context_vec = context_vec.contiguous().view(b, num_tokens, self.d_out)
        context_vec = self.out_proj(context_vec)

        return context_vec
```

Head-splitting arithmetic, for auditing:

| Quantity | Formula | 124M config value |
|---|---|---|
| Head dim | `d_out // num_heads` | 64 |
| Per-head projection | `emb_dim → emb_dim` | 768→768 |
| Score tensor | `(b, n_heads, num_tokens, num_tokens)` | — |
| Mask semantics | upper triangle, `diagonal=1` → future tokens blocked | — |

---

## Layer Normalization

**When to use:** Stabilizing activations across the embedding dimension. Place it **before** each sublayer (pre-norm), not after — the ordering matters for training stability and gradient flow.

1. Compute mean and biased variance over `dim=-1` with `keepdim=True`.
2. Normalize with `eps = 1e-5` added to the variance.
3. Apply learnable `scale` (init ones) and `shift` (init zeros).

```python
class LayerNorm(nn.Module):
    def __init__(self, emb_dim):
        super().__init__()
        self.eps = 1e-5
        self.scale = nn.Parameter(torch.ones(emb_dim))
        self.shift = nn.Parameter(torch.zeros(emb_dim))

    def forward(self, x):
        mean = x.mean(dim=-1, keepdim=True)
        var = x.var(dim=-1, keepdim=True, unbiased=False)
        norm_x = (x - mean) / torch.sqrt(var + self.eps)
        return self.scale * norm_x + self.shift
```

Use `unbiased=False` (divide by N) — normalizing over features, not samples.

---

## Transformer Block Assembly

**When to use:** The unit of depth. Every block owns exactly one attention sublayer and one feed-forward sublayer, each wrapped in a residual path, with LayerNorm applied before the sublayer and dropout after it.

1. Save `shortcut = x` before each sublayer.
2. Order per sublayer: `norm → sublayer → dropout → add shortcut`.
3. Assert the block returns the input shape unchanged: `(batch, seq_len, emb_dim)`.

```python
class TransformerBlock(nn.Module):
    def __init__(self, cfg):
        super().__init__()
        self.att = MultiHeadAttention(
            d_in=cfg["emb_dim"],
            d_out=cfg["emb_dim"],
            context_length=cfg["context_length"],
            num_heads=cfg["n_heads"],
            dropout=cfg["drop_rate"],
            qkv_bias=cfg["qkv_bias"]
        )
        self.ff = FeedForward(cfg)
        self.norm1 = LayerNorm(cfg["emb_dim"])
        self.norm2 = LayerNorm(cfg["emb_dim"])
        self.drop_shortcut = nn.Dropout(cfg["drop_rate"])

    def forward(self, x):
        # x shape: (batch_size, seq_len, emb_dim)

        # Shortcut connection for attention block
        shortcut = x
        x = self.norm1(x)
        x = self.att(x)
        x = self.drop_shortcut(x)
        x = x + shortcut

        # Shortcut connection for feedforward block
        shortcut = x
        x = self.norm2(x)
        x = self.ff(x)
        x = self.drop_shortcut(x)
        x = x + shortcut

        return x
```

Layer order reference:

| Path | Sequence |
|---|---|
| Attention path | `norm1 → att → drop_shortcut → + shortcut` |
| Feed-forward path | `norm2 → ff → drop_shortcut → + shortcut` |

---

## GPTModel Forward Pass

**When to use:** End-to-end model wrapper producing next-token logits. Required for both training (loss over logits) and inference.

1. Look up token embeddings for `(batch, seq_len)` IDs.
2. Build positional indices with `torch.arange(seq_len, device=in_idx.device)` and look up positional embeddings.
3. Add them (broadcast over batch), apply embedding dropout.
4. Pass through `n_layers` blocks, final LayerNorm, then the untied output projection.

```python
class GPTModel(nn.Module):
    def __init__(self, cfg):
        super().__init__()
        self.tok_emb = nn.Embedding(cfg["vocab_size"], cfg["emb_dim"])
        # shape: (vocab_size, emb_dim)

        self.pos_emb = nn.Embedding(cfg["context_length"], cfg["emb_dim"])
        # shape: (context_length, emb_dim)

        self.drop_emb = nn.Dropout(cfg["drop_rate"])

        self.trf_blocks = nn.Sequential(
            *[TransformerBlock(cfg) for _ in range(cfg["n_layers"])]
        )

        self.final_norm = LayerNorm(cfg["emb_dim"])
        self.out_head = nn.Linear(cfg["emb_dim"], cfg["vocab_size"], bias=False)
        # shape: (emb_dim, vocab_size)

    def forward(self, in_idx):
        # in_idx shape: (batch_size, seq_len)
        batch_size, seq_len = in_idx.shape

        tok_embeds = self.tok_emb(in_idx)
        # shape: (batch_size, seq_len, emb_dim)

        pos_indices = torch.arange(seq_len, device=in_idx.device)
        # shape: (seq_len,)
        pos_embeds = self.pos_emb(pos_indices)
        # shape: (seq_len, emb_dim)

        x = tok_embeds + pos_embeds
        # x shape: (batch_size, seq_len, emb_dim)

        x = self.drop_emb(x)

        x = self.trf_blocks(x)

        x = self.final_norm(x)

        logits = self.out_head(x)
        # logits shape: (batch_size, seq_len, vocab_size)

        return logits
```

Checkpoint and parameter-count inspection:

```python
total_params = sum(p.numel() for p in model.parameters())
print(f"Total number of parameters: {total_params:,}")
```

```bash
# Expected for GPT_CONFIG_124M: 163,009,536
```

---

## Parameter Budget Accounting

**When to use:** Before committing to a config, or when memory errors appear at load time. Use it to predict training footprint and to spot accidental tying/untying of embeddings.

1. Embeddings: `vocab_size * emb_dim` + `context_length * emb_dim`.
2. Per block: attention + feed-forward + two LayerNorms.
3. Final: one LayerNorm + untied output projection `emb_dim * vocab_size`.

```python
model = GPTModel(GPT_CONFIG_124M)
total_params = sum(p.numel() for p in model.parameters())
print(f"Total number of parameters: {total_params:,}")
# Total number of parameters: 163,009,536
```

Per-component ledger for the 124M config:

| Component | Formula | Count |
|---|---|---|
| Token embedding | `50257 * 768` | 38,597,376 |
| Position embedding | `1024 * 768` | 786,432 |
| Embedding subtotal | — | 39,383,808 |
| QKV projections (3) | `3 * (768 * 768)` | 1,769,472 |
| Attention out projection | `(768 * 768) + 768` | 590,592 |
| Attention subtotal | — | 2,360,064 |
| FF layer 1 | `(768 * 3072) + 3072` | 2,362,368 |
| FF layer 2 | `(3072 * 768) + 768` | 2,360,064 |
| Feed-forward subtotal | — | 4,722,432 |
| LayerNorms per block (2 × scale+shift) | `2 * 2 * 768` | 3,072 |
| **Per-block total** | — | **7,085,568** |
| All blocks | `7,085,568 * 12` | 85,026,816 |
| Final LayerNorm | `2 * 768` | 1,536 |
| Output projection | `768 * 50257` | 38,597,376 |
| **Grand total** | — | **163,009,536** |

```python
total_params = (
    embedding_params +      # 39,383,808
    total_transformer_blocks_params +  # 85,026,816
    final_layer_norm_params +          # 1,536
    output_projection_params           # 38,597,376
)
```

Rules of thumb: with `qkv_bias=False`, the attention subtotal is `4*emb_dim² + emb_dim`; with `qkv_bias=True` add `3 * emb_dim`. Changing `n_layers` multiplies only the block subtotal.

---

## Autoregressive Text Generation

**When to use:** Producing text from a trained checkpoint, or validating that the forward pass and tokenizer round-trip correctly.

1. Crop the context to `context_size` before every forward pass — a longer history must never reach the model.
2. Take only the last time step of the logits: `(batch, seq_len, vocab_size)` → `(batch, vocab_size)`.
3. Softmax, then take the argmax index; append and repeat.
4. Call `model.eval()` first to disable dropout.

```python
def generate_text_simple(model, idx, max_new_tokens, context_size):
    # idx is (batch, n_tokens) array of indices in the current context
    for _ in range(max_new_tokens):

        # Crop current context if it exceeds the supported context size
        idx_cond = idx[:, -context_size:]

        # Get the predictions
        with torch.no_grad():
            logits = model(idx_cond)

        # Focus only on the last time step
            logits = logits[:, -1, :]

        # Apply softmax to get probabilities
        probas = torch.softmax(logits, dim=-1)  # (batch, vocab_size)

        # Get the idx of the vocab entry with the highest probability value
        idx_next = torch.argmax(probas, dim=-1, keepdim=True)  # (batch, 1)

        # Append sampled index to the running sequence
        idx = torch.cat((idx, idx_next), dim=1)  # (batch, n_tokens+1)

    return idx

start_context = "Hello, I am"

encoded = tokenizer.encode(start_context)
print("encoded:", encoded)

encoded_tensor = torch.tensor(encoded).unsqueeze(0)
print("encoded_tensor.shape:", encoded_tensor.shape)

model.eval()  # disable dropout

out = generate_text_simple(
    model=model,
    idx=encoded_tensor,
    max_new_tokens=6,
    context_size=GPT_CONFIG_124M["context_length"]
)

print("Output:", out)
print("Output length:", len(out[0]))
```

Decoding back to text:

```python
print(tokenizer.decode(out[0].tolist()))
```

Swap `torch.argmax` for `torch.multinomial(probas, num_samples=1)` when you need stochastic sampling (temperature/top-k/p filtering belong at that point).

---

## Verification Sequence

**When to use:** After any change to the stack, before training or before trusting a checkpoint.

1. Import the module and assert the config invariant `emb_dim % n_heads == 0`.
2. Run one forward pass on a random-ID batch; confirm `(batch, seq_len, vocab_size)`.
3. Recount parameters and compare to the ledger above.
4. Confirm the causal mask blocks the future: perturbing token `t+1` must not change logits at position `t`.
5. Run a 6-token generation and decode it.

```python
assert GPT_CONFIG_124M["emb_dim"] % GPT_CONFIG_124M["n_heads"] == 0

model = GPTModel(GPT_CONFIG_124M)
batch = torch.randint(0, GPT_CONFIG_124M["vocab_size"], (2, 8))
model.eval()
with torch.no_grad():
    logits = model(batch)
assert logits.shape == (2, 8, GPT_CONFIG_124M["vocab_size"])

# causality check: future token must not affect earlier logits
b2 = batch.clone()
b2[:, -1] = (b2[:, -1] + 1) % GPT_CONFIG_124M["vocab_size"]
with torch.no_grad():
    logits2 = model(b2)
assert torch.allclose(logits[:, :-1, :], logits2[:, :-1, :], atol=1e-5)

print(sum(p.numel() for p in model.parameters()))
```

Common failure signatures:

| Symptom | Cause |
|---|---|
| `AssertionError: d_out must be divisible by num_heads` | `emb_dim` not divisible by `n_heads` |
| `IndexError` in `tok_emb` | `vocab_size` smaller than the tokenizer vocabulary |
| `RuntimeError` on `pos_emb` | `seq_len > context_length` |
| Nonsense output, stable shapes | Missing `model.eval()`, or untrained weights |
| Non-reproducible outputs | Missing `torch.manual_seed(...)` |
| NaN activations | `eps` removed from LayerNorm, or learning rate too high |
