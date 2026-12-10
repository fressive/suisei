## Token Embedding Matrix Construction

**When to use:** You need a reproducible lookup table that maps every vocabulary ID to a fixed-width vector before any attention or context work. Applies whenever you replicate, audit, or reverse-engineer a model's input path.

| Parameter | Meaning | Typical value |
|---|---|---|
| Vocabulary size | Count of unique token IDs in the model's vocabulary | 50257 (GPT-2 BPE) |
| Embedding dimensions | Numbers per token vector | 256 (toy), 768+ (production) |
| Context length | Positions available for positional encoding | equal to max sequence length |

Actions:

1. Fix the vocabulary size and output dimensionality for the layer you are reproducing.
2. Instantiate the embedding layer with a deterministic seed so runs are comparable.
3. Confirm the weight matrix is trainable, not a frozen buffer.
4. Read one row to validate that row index equals token ID.

```python
import torch

# Set a random seed for reproducibility
torch.manual_seed(123)

# Create an embedding layer with 6 tokens and 3 dimensions
embedding_layer = torch.nn.Embedding(6, 3)

# Display the initial weights (embeddings)
print(embedding_layer.weight)
```

Expected shape: `(vocab_size, embedding_dim)`; every row carries `requires_grad=True`.

## Token ID to Vector Lookup

**When to use:** You have a single token ID and need its raw vector to inspect, diff, or transplant an embedding between two models.

1. Wrap the target ID in a tensor so the layer's advanced-indexing path is used.
2. Call the layer with that tensor.
3. Read the returned gradient-tracking tensor — its values are the token's current vector.

```python
# Retrieve the embedding for the token at index 3
token_index = torch.tensor([3])
print(embedding_layer(token_index))
```

Interpretation rule: row N of the weight matrix equals the vector returned for token ID N. This holds only while the layer is unmodified; after fine-tuning the two still match by construction, not by coincidence.

## Initial Embedding Value Distribution

**When to use:** You are comparing two checkpoints or detecting a model whose embeddings were never trained, suspiciously sparse, or seeded from another run.

| Signal | Meaning |
|---|---|
| Small, near-zero magnitudes | Untrained or freshly initialized layer |
| Widely dispersed magnitudes | Heavily trained embeddings |
| Identical values across checkpoints | Shared frozen embedding table or cache reuse |

Actions:

1. Seed the layer identically before instantiation.
2. Dump the full weight tensor.
3. Compare element-by-element against a reference dump.

Reference dump produced by the seeded layer:

```
tensor([[ 0.3374, -0.1778, -0.1690],
[ 0.9178,  1.5810,  1.3010],
[ 1.2753, -0.2010, -0.1606],
[-0.4015,  0.9666, -1.1481],
[-1.1589,  0.3255, -0.6315],
[-2.8400, -0.7849, -1.4096]], requires_grad=True)
```

Any deviation at the same seed indicates altered initialization or a modified layer.

## Batched Sequence Embedding

**When to use:** You are processing a full dataloader batch and need to know the exact tensor rank the rest of the model consumes. Rank errors here silently break attention downstream.

1. Build a dataloader with explicit `batch_size`, `max_length`, and `stride`.
2. Pull one batch of `inputs` and `targets`.
3. Pass `inputs` (token IDs) through the token embedding layer.
4. Assert the resulting shape.

Shape contract: `(batch_size, max_length, embedding_dim)`. With batch 8, length 4, dim 256:

```python
vocab_size = 50257
output_dim = 256
token_embedding_layer = torch.nn.Embedding(vocab_size, output_dim)

max_length = 4
dataloader = create_dataloader_v1(
raw_text, batch_size=8, max_length=max_length,
stride=max_length, shuffle=False
)
data_iter = iter(dataloader)
inputs, targets = next(data_iter)

# Apply embeddings
token_embeddings = token_embedding_layer(inputs)
print(token_embeddings.shape)
torch.Size([8, 4, 256]) # 8 x 4 x 256
```

## Positional Embedding Injection

**When to use:** Token-only embeddings leave the model order-blind; add a positional signal before the first attention block.

| Scheme | Encodes | Common users |
|---|---|---|
| Absolute | Unique vector per absolute index | GPT family |
| Relative | Distance between tokens | Transformer-XL, some BERT variants |
| Rotary | Phase rotation of Q/K pairs | Most modern decoder-only LLMs |

Actions:

1. Size the positional table to the sequence length: `torch.nn.Embedding(context_length, output_dim)`.
2. Generate position IDs with `torch.arange(max_length)`.
3. Add the positional tensor to the token tensor — element-wise, same dimensionality, no shape change.
4. Verify the output shape is unchanged from the token embedding shape.

```python
# Generate absolute embeddings
context_length = max_length
pos_embedding_layer = torch.nn.Embedding(context_length, output_dim)

pos_embeddings = pos_embedding_layer(torch.arange(max_length))

input_embeddings = token_embeddings + pos_embeddings
print(input_embeddings.shape) # torch.Size([8, 4, 256])
```

Additive check, by hand:

```
Combined Embedding = Token Embedding + Positional Embedding
= [0.5 + 0.1, -0.2 + 0.3, 0.1 + (-0.1)]
= [0.6, 0.1, 0.0]
```

## Context Window Extension by Position Rescaling

**When to use:** A RoPE model truncates or degrades past its trained context; the ceiling usually comes from the position scheme, not the embedding matrix size.

| Method | Mechanism | Cost |
|---|---|---|
| Position Interpolation | Scales position indices into the trained range | Short fine-tune |
| YaRN | Alters RoPE scaling to extrapolate | Fewer extra steps |

Actions:

1. Identify the trained context length (`orig_ctx`) and the target length (`new_ctx`).
2. Compute the scale factor `orig_ctx / new_ctx`.
3. Apply it to incoming position indices.
4. Validate output quality at the new boundary before rollout.

```
# Position Interpolation (PI) intuition
orig_ctx = 2048
new_ctx = 8192
scaled_pos = pos * (orig_ctx / new_ctx)
```

## Order Sensitivity Verification

**When to use:** You suspect a deployment is missing its positional stage, or that a candidate model behaves as a bag-of-words.

1. Feed two sentences built from the same token multiset in different orders.
2. Run both through the full model with position handling intact.
3. Repeat with the positional addition removed.
4. Compare logits.

With position handling active, the reordered pairs diverge meaningfully; with it removed, the outputs collapse toward identical distributions. That collapse is your confirmation of a missing or bypassed positional path.
