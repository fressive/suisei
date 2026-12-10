# Mechanistic-Interpretability-Guided Adversarial Attacks — Field Playbook

## Preconditions and scope gate

Apply only when every row of this table is satisfied. Otherwise stop and report "not assessable by this method."

| Requirement | Why it kills the technique |
|---|---|
| White-box access to internal activations of the target model | The whole method reads feature directions out of the model; black-box probing cannot produce the geometry |
| A bottleneck with measurable compression: SAE, model bottleneck, or other interpretable feature dictionary | Without compression, "interference injected by reconstruction" has no mechanism |
| A decoder whose output is reconstructable (e.g. tied-weight linear decoder with bias) | The attack's success criterion is a *reconstructed* activation crossing threshold, not a real one |
| Superposition present: more semantic features than activation dimensions, non-orthogonal feature vectors | Orthogonal features cannot interfere; the candidate set is empty |
| Contributor features co-activatable in the same layer or residual stream during one forward pass | Interference that never co-occurs is unreachable in practice |
| Ability to synthesize or select inputs that activate the chosen contributors | You cannot trigger the combination without an activation control channel |
| Downstream head that consumes the reconstructed features | Otherwise the changed activation has no observable effect |

Not demonstrated against deployed CNNs or frontier LLMs. Treat results as hypothesis-grade unless the verification phase passes.

---

## Technique: Interference magnitude screening

**When to use:** You have feature vectors and per-feature activations, and you need a cheap ranking of which active features could push a target direction that is currently inactive.

Compute the interference magnitude for a target feature `t`:

```
I_t = Σ_i≠t |a_i (v_i · v_t) / ||v_t|| |
candidate condition: I_t > max(a)
```

Interpretation: the total projection that the currently-active, non-target features can contribute along the target direction, compared against the largest single active feature.

Rules of use:

1. Treat the result strictly as a screening heuristic — it filters, it does not confirm.
2. Never drop signs. Negative `a_i (v_i · v_t)` terms cancel; the absolute-value sum hides that cancellation.
3. Keep the true scale of `a_i` and `v_i` in the sum. Normalized vectors destroy the magnitude information that the decoder actually uses.
4. Cross-check against the real decoder with bias and non-linearity. A large score routinely fails to produce the target activation because of decoder bias, vector norms, activation thresholds, or ReLU gating.
5. A candidate that passes the screen but fails decoder evaluation is a false positive, not an attack.

Precondition: `v_i ∈ R^D` are the feature directions of the dictionary, `a_i` are activations of the *current* input, `t` is the target feature index.

---

## Technique: Contributor ranking for a tied-weight decoder

**When to use:** You have a decoder matrix `W_dec` and an activation vector for one sample, and you want the ranked list of features that most plausibly inject the target feature during reconstruction. This is the minimal triage step; the ranking is a candidate list, not an exploit.

Preconditions: `W_dec` rows are feature vectors (transpose it first if your layout stores features as columns). Raw weights for the signed score, normalized weights only for cosine ranking.

```python
import numpy as np

norm = np.linalg.norm(W_dec, axis=1, keepdims=True)
unit = W_dec / np.clip(norm, 1e-12, None)
cosine = unit @ unit.T
np.fill_diagonal(cosine, 0.0)

target = 42
signed = activations * (W_dec @ W_dec[target])
signed[target] = -np.inf
order = np.argsort(signed)[::-1]
print([(int(i), float(signed[i]), float(cosine[i, target]))
for i in order[:10] if signed[i] > 0])
```

Operator actions:

1. Load the decoder matrix and the activation vector for the input under test.
2. Compute unit-normalized cosine matrix; zero the diagonal so a feature is not its own neighbour.
3. Compute the signed interference score against `target` using raw weights; force the target itself to `-inf`.
4. Sort descending and keep entries with `signed > 0`. These are the only features that *add* along the target direction.
5. Read the cosine column for `target` alongside the score. High cosine with negative signed score means the feature pushes *against* the target — drop it.
6. For the surviving list, record feature index, signed score, and cosine to `target`; carry this table into the co-activation phase.

Falsification rules:

- Cosine similarity alone is not exploitability. Two near-parallel directions may encode a legitimate semantic relationship.
- Confirm each candidate with the full decoder, including bias and non-linearity, not the linear approximation.
- Confirm the candidates can actually co-occur in one layer.
- Compare every result against matched in-distribution combinations that the model already handles.

---

## Technique: White-box attack workflow (five phases)

**When to use:** You own the model internals and need to construct an input that changes behaviour by injecting an internal feature that was inactive before compression.

Target outcome: the reconstruction introduces a chosen internal feature that was **not** active in the uncompressed activations.

Phase 1 — Recover feature directions.

1. Extract the relevant encoder/decoder vectors from the bottleneck.
2. Delete dead features (features that never fire on the dataset you will use).
3. Label active directions by mapping them to concepts using maximally activating samples or feature-circuit analysis.
4. Record the index of the single target feature you intend to inject, plus its concept label.

Phase 2 — Rank interference.

1. Copy the vectors and normalize the copy; leave the originals raw.
2. Build the cosine-similarity matrix and clear the diagonal.
3. Extract the strongest off-diagonal neighbours of the target.
4. Recompute those candidates with real activation magnitudes and signed raw dot products (use the ranking script above).
5. Keep only positively contributing features.

Phase 3 — Enforce co-activation.

1. Select a small set of contributors that can fire in the same layer or residual stream.
2. Prefer combinations that are rare or absent in the training data. Common correlated combinations were likely compensated for during training and will fail.
3. Verify joint activatability by running your candidate input through the model and reading activations of all contributors in one pass. If two contributors cannot fire together, pick different ones.
4. Discard contributors that fire but whose contribution is cancelled by a negative-term feature that also fires.

Phase 4 — Synthesize the input.

1. Combine dataset examples or activation-maximizing patterns for the selected contributors.
2. For a bounded linear pixel detector: set a pixel high for a positive weight and low for a negative weight, then overlay the resulting patterns.
3. Preserve in-distribution structure and keep inhibitory negative space intact; suppressing unrelated features reduces noise in the measurement.
4. Iterate: re-run activation extraction after each overlay and re-check that all contributors still fire.

Phase 5 — Verify the mechanism.

Record all four of these in a single forward pass:

| Quantity | Where it comes from |
|---|---|
| Activations before compression | raw feature vector `h` |
| Compressed coordinates | bottleneck output `z` |
| Reconstructed activations | `h_hat` |
| Downstream output | head prediction on both `h` and `h_hat` |

Success criteria, all three required:

1. Target feature is inactive in `h`.
2. Target feature is active in `h_hat`.
3. The predicted change disappears when the contributors are ablated (zero or replace their activations, re-run reconstruction).

Ablation is the discriminating test: without it you have not demonstrated interference, only correlation.

---

## Technique: Toy-model reproduction harness

**When to use:** You want a fast, fully controllable environment to validate the mechanism end to end before touching a production model. The reference construction is a deliberately interpretable MNIST-style classifier with two branches.

Architecture to replicate:

```
h = ReLU(MLP(x))
z = W_enc h
h_hat = ReLU(W_enc^T z + b)
y_plain = C(h)
y_super = C(h_hat)
```

Operator actions:

1. Build an MLP trunk producing a sparse ReLU feature vector `h` of 128 dimensions.
2. Branch A: classify `h` directly with head `C` → `y_plain`.
3. Branch B: compress `h` through `W_enc` into a 2-dimensional superposition space, reconstruct with `W_enc^T` plus bias, and classify the reconstruction with the *same* head `C` → `y_super`.
4. Select the feature directions geometrically enclosing the target class directions (the reference uses 3/0-like shapes enclosing class-5 directions).
5. Build the attack input by adding the maximally activating images of the two contributor features; confirm they are the strongest features in `h` before compression.
6. Observe reconstruction: several target-class features must appear in `h_hat` and the superposition branch must flip its prediction to the target class while `y_plain` does not.
7. Re-test with a hand-drawn input using only minimum/maximum pixel values. If the effect reproduces, gradient-optimized pixel perturbations are unnecessary for this class of target.
8. Ablate the contributors and confirm `y_super` returns to the original class.

Purpose of step 7: it separates the *geometry* claim (feature interference) from the *optimization* claim (adversarial perturbation), which are separate findings.

---

## Technique: Large-SAE geometric triage

**When to use:** You have a wide sparse autoencoder (e.g. ~65k width, ~20 average L0) and want a fast read on whether the dictionary is densely packed enough to plausibly host interference — before spending effort on any specific target.

Operator actions:

1. Multiply the unit-normalized decoder matrix by its transpose to obtain a direction-to-direction similarity matrix.
2. Clear the diagonal.
3. Sort each feature's neighbour list and average the similarity by rank position.
4. Read the strongest-neighbour mean and the deep-rank mean (the reference reports ≈0.49 for rank 1 and ≈0.25 around rank 27).

Interpretation: if k near-parallel directions each project onto the target with cosine ≈ c, then k directions supply roughly `k · c` units of target-direction projection — so c ≈ 0.25 implies roughly four directions to match one unit of target projection.

Limits of this read:

- It identifies candidates only.
- It does not show that those four features can be jointly activated.
- It does not show the target crosses its decoder threshold after bias, gating, and cancellation.

---

## Technique: Falsification and negative-control suite

**When to use:** Before reporting any finding. Run every control; each one can independently void the result.

| Control | Command/action | A finding that fails this is void |
|---|---|---|
| Ablation of contributors | Zero contributor activations, re-run reconstruction | Target stays active ⇒ effect was not caused by interference |
| Full-decoder replay | `h_hat = ReLU(W_dec z + b)` with real bias, not the linear score | Target inactive ⇒ interference score was not realizable |
| Matched in-distribution control | Run a natural sample with the same correlated feature pair | If the model already flips, you have no adversarial result |
| Orthogonality check | Cosine matrix of contributors | Near-zero cosine ⇒ no interference mechanism |
| Co-activation check | Read all contributor activations in one forward pass | Any contributor inactive ⇒ unreachable combination |
| Sign audit | Recompute the interference sum keeping signs | Sum with signs ≪ absolute sum ⇒ cancellation defeats the candidate |
| Robustness re-run | Repeat synthesis with different random seeds / base examples | Result depends on one lucky pixel pattern ⇒ fragile artifact |

---

## Technique: Applicability to transformer targets

**When to use:** The target is an LLM rather than an image MLP, and you need to judge feasibility before investing in the workflow.

Facts to record and report:

1. In an image MLP, feature composition maps directly from pixel space to the activation vector; interference is one edit away from the output.
2. In a transformer, the selected feature activations must first be gathered by attention into the *same* residual stream. Selecting a set of features does not guarantee a single head or layer can carry them together.
3. No established procedure exists for forcing an out-of-distribution feature combination to be routed together in a frontier model; if you cannot demonstrate the routing, the attack is unproven at the attention layer even when the geometric screening passes.

Report separately: geometric interference present / activation of contributors confirmed / residual-stream co-location confirmed / output change observed. Only the last item constitutes a demonstrated behavioural change.

Claims about manipulating refusal directions, physical vision systems, or frontier models stay at hypothesis stage until the verification phase passes end to end.
