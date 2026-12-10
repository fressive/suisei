## Scaled Dot-Product Self-Attention (Trainable Q/K/V)

**When to use:** Build or audit a self-attention layer from scratch in PyTorch; verify that queries/keys/values are learned projections rather than raw embeddings.

**Preconditions:** PyTorch installed (`pip install torch`); tensors shaped `(batch, seq_len, d_in)`; `d_out` divisible by `num_heads` when used with multi-head.

1. Create the three trainable projection matrices.

```python
import torch.nn as nn

d_in = 3
d_out = 2

W_query = nn.Parameter(torch.rand(d_in, d_out))
W_key = nn.Parameter(torch.rand(d_in, d_out))
W_value = nn.Parameter(torch.rand(d_in, d_out))
```

2. Project the input embeddings into queries, keys, and values.

```python
queries = torch.matmul(inputs, W_query)
keys = torch.matmul(inputs, W_key)
values = torch.matmul(inputs, W_value)
```

3. Score every query/key pair, scale by `sqrt(d_k)`, softmax over the last dimension, then mix values.

```python
attn_scores = queries @ keys.T
attn_weights = torch.softmax(attn_scores / keys.shape[-1]**0.5, dim=-1)
context_vec = attn_weights @ values
```

4. Implement it as a module so weights are registered for training (use `nn.Linear`, not raw `torch.rand`).

```python
import torch

inputs = torch.tensor(
[[0.43, 0.15, 0.89], # Your (x^1)
[0.55, 0.87, 0.66], # journey (x^2)
[0.57, 0.85, 0.64], # starts (x^3)
[0.22, 0.58, 0.33], # with (x^4)
[0.77, 0.25, 0.10], # one (x^5)
[0.05, 0.80, 0.55]] # step (x^6)
)

import torch.nn as nn
class SelfAttention_v2(nn.Module):

    def __init__(self, d_in, d_out, qkv_bias=False):
        super().__init__()
        self.W_query = nn.Linear(d_in, d_out, bias=qkv_bias)
        self.W_key = nn.Linear(d_in, d_out, bias=qkv_bias)
        self.W_value = nn.Linear(d_in, d_out, bias=qkv_bias)

    def forward(self, x):
        keys = self.W_key(x)
        queries = self.W_query(x)
        values = self.W_value(x)

        attn_scores = queries @ keys.T
        attn_weights = torch.softmax(attn_scores / keys.shape[-1]**0.5, dim=-1)

        context_vec = attn_weights @ values
        return context_vec

d_in=3
d_out=2
torch.manual_seed(789)
sa_v2 = SelfAttention_v2(d_in, d_out)
print(sa_v2(inputs))
```

## Attention Score → Weight → Context Computation (No Trainable Weights)

**When to use:** Validate or hand-compute an attention head for debugging, unit tests, or explaining model behavior without a training loop.

**Preconditions:** Fixed 3-D embeddings per token; a sequence of tokens; no learned parameters.

1. Represent each token as a vector, e.g. `Hello: [0.34, 0.22, 0.54]`, `shiny: [0.53, 0.34, 0.98]`, `sun: [0.29, 0.54, 0.93]`.
2. Compute the dot product between the target token's embedding and every other token's embedding → one raw score per pair.
3. Exponentiate all scores and divide by their sum → weights summing to 1. Softmax is preferred because the exponential accentuates differences between useful and unuseful tokens.
4. Multiply each token's embedding componentwise by its weight and sum across tokens → one context vector.
5. Verify the sum: the context vector is the weighted sum of all token embeddings.

```text
context vector = [0.0779+0.2156+0.1057, 0.0504+0.1382+0.1972, 0.1237+0.3983+0.3390] = [0.3992, 0.3858, 0.8610]
```

## Causal (Masked) Attention

**When to use:** Any autoregressive decoder that must not attend to future tokens (next-token prediction, LLM decoder blocks).

**Preconditions:** Sequence length known up front (`context_length`); mask applied **before** softmax so remaining weights still sum to 1.

1. Compute attention scores as usual.
2. Build an upper-triangular mask filled with `-inf` above the diagonal.
3. Add the mask to the scores, then softmax.
4. Optionally apply dropout to the resulting weights to reduce overfitting (typical rate 10–20%).

```python
mask = torch.triu(torch.ones(seq_len, seq_len), diagonal=1) * float('-inf')
masked_scores = attention_scores + mask
```

```python
attention_weights = torch.softmax(masked_scores, dim=-1)
```

```python
dropout = nn.Dropout(p=0.5)
attention_weights = dropout(attention_weights)
```

5. Full module implementation (batched, in-place `masked_fill_`, mask registered as a buffer):

```python
import torch
import torch.nn as nn

inputs = torch.tensor(
[[0.43, 0.15, 0.89], # Your (x^1)
[0.55, 0.87, 0.66], # journey (x^2)
[0.57, 0.85, 0.64], # starts (x^3)
[0.22, 0.58, 0.33], # with (x^4)
[0.77, 0.25, 0.10], # one (x^5)
[0.05, 0.80, 0.55]] # step (x^6)
)

batch = torch.stack((inputs, inputs), dim=0)
print(batch.shape)

class CausalAttention(nn.Module):

    def __init__(self, d_in, d_out, context_length,
                 dropout, qkv_bias=False):
        super().__init__()
        self.d_out = d_out
        self.W_query = nn.Linear(d_in, d_out, bias=qkv_bias)
        self.W_key = nn.Linear(d_in, d_out, bias=qkv_bias)
        self.W_value = nn.Linear(d_in, d_out, bias=qkv_bias)
        self.dropout = nn.Dropout(dropout)
        self.register_buffer('mask', torch.triu(torch.ones(context_length, context_length), diagonal=1)) # New

    def forward(self, x):
        b, num_tokens, d_in = x.shape
        # b is the num of batches
        # num_tokens is the number of tokens per batch
        # d_in is the dimensions er token

        keys = self.W_key(x) # This generates the keys of the tokens
        queries = self.W_query(x)
        values = self.W_value(x)

        attn_scores = queries @ keys.transpose(1, 2)
        attn_scores.masked_fill_( # New, _ ops are in-place
            self.mask.bool()[:num_tokens, :num_tokens], -torch.inf)
        attn_weights = torch.softmax(
            attn_scores / keys.shape[-1]**0.5, dim=-1
        )
        attn_weights = self.dropout(attn_weights)

        context_vec = attn_weights @ values
        return context_vec

torch.manual_seed(123)

context_length = batch.shape[1]
d_in = 3
d_out = 2
ca = CausalAttention(d_in, d_out, context_length, 0.0)

context_vecs = ca(batch)

print(context_vecs)
print("context_vecs.shape:", context_vecs.shape)
```

6. Mask-truncation rule: slice `[:num_tokens, :num_tokens]` so batches shorter than `context_length` do not fail.

## Multi-Head Attention

**When to use:** Replace single-head attention to learn diverse representations in parallel; required for production transformer blocks.

**Preconditions:** `d_out % num_heads == 0` (asserted in code); head dim = `d_out // num_heads`; each head owns a slice of the embedding dimensions.

1. Project inputs once with `W_query`/`W_key`/`W_value` → shape `(b, num_tokens, d_out)`.
2. Reshape to `(b, num_tokens, num_heads, head_dim)`.
3. Transpose to `(b, num_heads, num_tokens, head_dim)`.
4. Compute per-head scores with `queries @ keys.transpose(2, 3)`, apply the causal mask, scale by `sqrt(head_dim)`, softmax, dropout.
5. Multiply weights by values, transpose back to `(b, num_tokens, num_heads, head_dim)`, flatten to `(b, num_tokens, d_out)`, apply the output projection.

```python
class MultiHeadAttention(nn.Module):
    def __init__(self, d_in, d_out, context_length, dropout, num_heads, qkv_bias=False):
        super().__init__()
        assert (d_out % num_heads == 0), \
            "d_out must be divisible by num_heads"

        self.d_out = d_out
        self.num_heads = num_heads
        self.head_dim = d_out // num_heads

        self.W_query = nn.Linear(d_in, d_out, bias=qkv_bias)
        self.W_key = nn.Linear(d_in, d_out, bias=qkv_bias)
        self.W_value = nn.Linear(d_in, d_out, bias=qkv_bias)
        self.out_proj = nn.Linear(d_out, d_out) # Linear layer to combine head outputs
        self.dropout = nn.Dropout(dropout)
        self.register_buffer(
            "mask",
            torch.triu(torch.ones(context_length, context_length),
 diagonal=1)
        )

    def forward(self, x):
        b, num_tokens, d_in = x.shape

        keys = self.W_key(x) # Shape: (b, num_tokens, d_out)
        queries = self.W_query(x)
        values = self.W_value(x)

        # Unroll last dim: (b, num_tokens, d_out) -> (b, num_tokens, num_heads, head_dim)
        keys = keys.view(b, num_tokens, self.num_heads, self.head_dim)
        values = values.view(b, num_tokens, self.num_heads, self.head_dim)
        queries = queries.view(b, num_tokens, self.num_heads, self.head_dim)

        # Transpose: -> (b, num_heads, num_tokens, head_dim)
        keys = keys.transpose(1, 2)
        queries = queries.transpose(1, 2)
        values = values.transpose(1, 2)

        attn_scores = queries @ keys.transpose(2, 3) # Dot product for each head

        mask_bool = self.mask.bool()[:num_tokens, :num_tokens]
        attn_scores.masked_fill_(mask_bool, -torch.inf)

        attn_weights = torch.softmax(attn_scores / keys.shape[-1]**0.5, dim=-1)
        attn_weights = self.dropout(attn_weights)

        context_vec = (attn_weights @ values).transpose(1, 2)
        context_vec = context_vec.contiguous().view(b, num_tokens, self.d_out)
        context_vec = self.out_proj(context_vec) # optional projection

        return context_vec

torch.manual_seed(123)

batch_size, context_length, d_in = batch.shape
d_out = 2
mha = MultiHeadAttention(d_in, d_out, context_length, 0.0, num_heads=2)

context_vecs = mha(batch)

print(context_vecs)
print("context_vecs.shape:", context_vecs.shape)
```

## Head-Dimension Splitting Policy

**When to use:** Choosing between "each head sees all embedding dims" and "split dims across heads"; needed when reviewing an unfamiliar architecture's head config.

**Preconditions:** None (design decision).

1. Split the embedding dimensions across heads rather than replicating the full vector in every head.
2. Rationale to apply: lower compute cost per head and encourages heads to specialize in distinct representations.
3. Trade-off to note: replication gives each head access to the complete token information but increases redundancy.
4. Enforce divisibility; if `d_out % num_heads != 0`, adjust `d_out` or `num_heads` before instantiating the layer.

## Batch Assembly and Shape Tracking

**When to use:** Debug shape mismatches when feeding token sequences into attention modules.

**Preconditions:** `inputs` of shape `(seq_len, d_in)`.

1. Stack identical or varied sequences into a batch dimension.

```python
batch = torch.stack((inputs, inputs), dim=0)
print(batch.shape)
```

2. In `forward`, unpack `b, num_tokens, d_in = x.shape` and slice every mask to `[:num_tokens, :num_tokens]`.
3. Confirm the output shape is `(b, num_tokens, d_out)` via `print("context_vecs.shape:", context_vecs.shape)`.

## Fast-Track Alternative: Library Multi-Head Attention

**When to use:** Production code or benchmarks where hand-rolled head loops are unnecessary overhead.

**Preconditions:** PyTorch ≥ 0.4; the `torch.nn.MultiheadAttention` API.

1. Instantiate `torch.nn.MultiheadAttention(embed_dim, num_heads, dropout=..., batch_first=True)`.
2. Pass `query`, `key`, `value` tensors and an optional `attn_mask` (for causal masking use a boolean upper-triangular mask or `is_causal=True` on supported versions).
3. Read the returned `(output, weights)` pair; use `weights` for attention-map inspection.

## Scale Factor and Mask Ordering Checks

**When to use:** Debugging numerical issues (NaNs, exploding scores) or verifying a mask is applied correctly.

**Preconditions:** Attention scores of shape `(..., seq_len, seq_len)`; key dimension `d_k`.

| Check | Rule | Failure symptom |
|---|---|---|
| Scaling | Divide scores by `sqrt(d_k)` before softmax | Very large logits, saturated softmax, NaN in fp16 |
| Mask position | Add mask / `masked_fill_` **before** softmax | Future tokens receive nonzero weight |
| Mask value | `-inf` (or `masked_fill_` with `-torch.inf`) | Softmax outputs NaN when entire row masked |
| Softmax dim | `dim=-1` (over key axis) | Weights do not sum to 1 per row |
| Dropout position | After softmax, training only | Weights no longer sum to 1 during training |
