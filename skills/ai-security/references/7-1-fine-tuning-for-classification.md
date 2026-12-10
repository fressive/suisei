# Field Playbook: Fine-Tuning a Pre-Trained LLM for Classification

Scope: turn a pre-trained causal LM into a fixed-category classifier (e.g. spam vs. not spam) by replacing the vocabulary head with a small linear layer and continuing training on a task-specific set.

## Preconditions

| Requirement | Detail |
|---|---|
| Runtime | Python 3.9+, PyTorch with CUDA matching the host driver |
| Model source | Open-source pre-trained GPT-2 weights/checkpoint loadable by the base codebase |
| Base repo | `rasbt/LLMs-from-scratch`, chapter6 (`ch06/01_main-chapter-code/`) |
| Data source | UCI SMS Spam Collection (`sms+spam+collection.zip`) |
| Access | Downloadable dataset + weights; write access to the checkpoint directory |
| Hardware | Single GPU sufficient when only the last block is trainable; more memory if layers are unfrozen |
| Not required | Any credentialed service; training runs fully offline once weights are cached |

## Prepare a Task-Specific Dataset

**When to use:** You have raw labelled data and need a classifier that emits a fixed set of category labels instead of free text.

1. Fetch the archive into a local working directory.
2. Unpack it and confirm one record per line with two fields: label, message body.
3. Strip header rows, malformed rows, and empty message bodies.
4. Keep the original order stable so split reproducibility is preserved.
5. Verify label distribution before splitting — an imbalanced set will bias the head toward the majority class.

```bash
mkdir -p data && cd data
wget https://archive.ics.uci.edu/static/public/228/sms+spam+collection.zip
unzip -o sms+spam+collection.zip
ls -l
```

## Balance the Classes

**When to use:** The label distribution is skewed and you want the decision boundary to be a real decision, not a majority-class prior.

1. Count samples per label.
2. Subsample the majority class down to the count of the minority class.
3. Confirm the result — for the SMS corpus this yields 747 examples per class.
4. Persist the sampled index list so the split is reproducible across runs.

| Class | Before balancing | After balancing |
|---|---|---|
| not spam (0) | ~4,825 | 747 |
| spam (1) | ~482 | 747 |
| Total | ~5,307 | 1,494 |

## Split into Train / Validation / Test

**When to use:** Always, before any training run — the validation set steers hyperparameter choices and must never leak into the final score.

1. Shuffle the balanced set with a fixed seed.
2. Assign 70% to train, 10% to validation, 20% to test.
3. Use the validation set only to select hyperparameters, architecture, and stopping points.
4. Run the test evaluation exactly once, after all tuning is frozen.
5. Record the split boundaries in a file alongside the model output.

| Split | Share | Purpose | Touched during |
|---|---|---|---|
| Train | 70% | Parameter updates | Every step |
| Validation | 10% | Hyperparameter and checkpoint selection | Each eval interval |
| Test | 20% | Final generalization estimate | Once, at the end |

## Normalize Entry Length

**When to use:** The model expects a uniform context length, so ragged inputs must be padded to a fixed size.

1. Compute the longest message length in the dataset.
2. Set the entry size to that maximum.
3. Pad every shorter entry up to the maximum using the tokenizer's padding id.
4. Ensure the padding id is excluded from the loss so pad positions do not contribute gradients.

## Attach a Binary Classification Head

**When to use:** The pre-trained model still emits vocabulary-sized logits for next-token prediction, and you need class logits only.

1. Load the pre-trained weights.
2. Replace the final output head with a `torch.nn.Linear` mapping `emb_dim` to the number of classes.
3. Leave the new head at random initialization — it starts from scratch by design.
4. Confirm `model.out_head.out_features == 2` before training.

```python
# Replace the final layer with a linear layer that has two outputs
num_classes = 2
model.out_head = torch.nn.Linear(
    in_features=BASE_CONFIG["emb_dim"],
    out_features=num_classes,
)
```

## Freeze Parameters and Select Trainable Layers

**When to use:** You want to cut training cost and reduce overfitting risk on a small dataset — train the tail of the network, keep the learned representations intact.

1. Freeze every parameter in the model.
2. Re-enable gradients on the last transformer block.
3. Re-enable gradients on the final layer norm.
4. Re-enable gradients on the new output head (required — it is randomly initialized).
5. Assert that the set of `requires_grad == True` parameters matches the intended set before the first step.

```python
# Freeze all existing model parameters
for param in model.parameters():
    param.requires_grad = False

# Allow to fine tune the last layer in the transformer block
for param in model.trf_blocks[-1].parameters():
    param.requires_grad = True

# Allow to fine tune the final layer norm
for param in model.final_norm.parameters():
    param.requires_grad = True
```

| Component | Trainable | Effect |
|---|---|---|
| Embeddings | No | Reuse pretrained token representations |
| Transformer blocks 1..N-1 | No | Reuse learned attention/MLP structure |
| Last transformer block | Yes | Adapts to task features |
| Final layer norm | Yes | Rescales activations for the new head |
| Classification head | Yes (new) | Learns the category mapping from scratch |
| Unfreezing more blocks | Optional | Better task fit; higher compute and overfitting risk |

## Train with Sequence-Level Classification Loss

**When to use:** You are running the classification fine-tune loop — the loss is on the class logits at the final input position, not on the next token.

1. Run the forward pass over the batch.
2. Take the hidden state at the **final input position** as the sequence representation.
3. Pass it through the classification head to obtain the class logits.
4. Compute cross-entropy between the two logits and the message label.
5. Backpropagate only through parameters with `requires_grad == True`.
6. Step the optimizer and zero the gradients after each batch.
7. Evaluate on the validation split at fixed intervals and keep the best checkpoint.

```python
def calc_accuracy_loader(data_loader, model, device, num_batches=None):
    model.eval()
    correct_predictions, num_examples = 0, 0

    if num_batches is None:
        num_batches = len(data_loader)
    else:
        num_batches = min(num_batches, len(data_loader))
    for i, (input_batch, target_batch) in enumerate(data_loader):
        if i
```

## Evaluate Accuracy on Held-Out Data

**When to use:** After each checkpoint, to compare runs without touching the test split.

1. Switch the model to eval mode.
2. Iterate the validation loader for at most `num_batches`.
3. Take argmax over the class logits at the final input position.
4. Compare against the label tensor and accumulate the correct count.
5. Divide correct predictions by the number of examples for the accuracy figure.

```python
        logits = model(input_batch.to(device))
        predictions = torch.argmax(logits, dim=-1)
        correct_predictions += torch.sum(predictions == target_batch.to(device)).item()
        num_examples += len(target_batch)

    return correct_predictions / num_examples
```

## Load and Serve the Fine-Tuned Model

**When to use:** After training, to classify new inputs with the persisted weights.

1. Point the loading notebook at the fine-tuned checkpoint path.
2. Instantiate the base model, re-attach the same `torch.nn.Linear` head, and load the checkpoint state dict with `strict=True` so a mismatched head raises immediately.
3. Run inference in eval mode under `torch.no_grad()`.
4. Take argmax of the two logits and map index to label (`0` = not spam, `1` = spam).
5. Benchmark throughput before putting it behind a service endpoint.

```bash
jupyter notebook ch06/01_main-chapter-code/load-finetuned-model.ipynb
```

```python
import torch

model = GPTModel(BASE_CONFIG)
model.out_head = torch.nn.Linear(
    in_features=BASE_CONFIG["emb_dim"],
    out_features=2,
)
model.load_state_dict(torch.load("out_classification.pth"), strict=True)
model.eval()

with torch.no_grad():
    logits = model(input_ids)
    label = torch.argmax(logits[:, -1, :], dim=-1).item()
```

## Failure Modes

| Symptom | Likely cause | Action |
|---|---|---|
| Accuracy pinned to the majority class | Imbalanced data | Rebalance before splitting |
| Loss collapses to zero on validation | Validation set leaked into training | Re-split with a fixed seed, keep test untouched |
| Shape mismatch on `out_head` | Head not replaced after loading weights | Re-attach the2-output linear layer, reload checkpoint |
| Loss never moves | Head frozen or at `requires_grad = False` | Re-enable gradients on the new head |
| Degrades on test after long training | Overfitting a small set | Restore the best validation checkpoint; freeze more layers |
