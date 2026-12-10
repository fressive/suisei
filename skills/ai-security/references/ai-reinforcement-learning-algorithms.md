## Establish the RL Attack Surface

**When to use:** Before touching weights or data, enumerate where an adversary could inject influence: the reward function, the trajectory dataset, the preference/pairwise dataset, the policy checkpoint, or the multi-agent aggregation logic.

1. Locate the training entrypoint and identify the algorithm in use (PPO/SAC/DQN-style actor-critic, or offline RL over a static dataset).
   ```bash
   rg -n --hidden -g '!*.lock' -g '!node_modules' \
     -e 'class .*Rollout' -e 'def compute_advantage' -e 'reward_fn|reward_shaping|shaped_reward' \
     -e 'preference|dataset.*pair|chosen.*rejected' -e 'def train_step|actor_loss|critic_loss' .
   ```
2. Map the artifact classes an attacker would target.
   | Artifact | Signal | Write access means |
   |---|---|---|
   | Reward function / reward model | `reward_fn`, `shaped_reward`, value head | Direct policy steering |
   | Trajectory buffer / dataset shards | `.pkl`, `.npz`, `*.parquet`, replay buffer | Backdoor poisoning |
   | Preference pairs (RLHF) | `chosen`, `rejected`, `prompt_id` | Reward-model poisoning |
   | Checkpoints | `*.pt`, `*.safetensors`, `*.ckpt` | Weights/trigger swap |
   | Aggregation (MARL) | `policy_mean`, `mixing`, `sum` over agents | Component insertion |
3. Record versions and flags that gate exploitability.
   ```bash
   python -c "import torch,sys;print('torch',torch.__version__, sys.version)"
   pip freeze | rg -i 'torch|gym|pettingzoo|rlhf|trl|transformers|numpy|scipy'
   ```
4. Record required access level: offline dataset-only (RLHF poisoning), online trainer with reward access (direct shaping), or checkpoint-only (trigger/weight tampering). Each access level supports a different subset of the techniques below.

## Identify the Update Rule in Use

**When to use:** The update rule determines whether a poisoned trajectory influences the learned policy directly (on-policy) or through the value target (off-policy), and therefore how a trigger must be constructed.

1. Classify the trainer by its Q-update expression.
   | Signal in code | Algorithm | Update target |
   |---|---|---|
   | `max(Q(s', a'))` in target | Q-Learning (off-policy) | Greedy target, independent of behavior policy |
   | `Q(s', a')` where `a'` is the actually taken action | SARSA (on-policy) | Behavior-policy target |
   | Advantage/clipping loss | PPO (on-policy) | Surrogate objective |
2. Record which exploration rule drives action selection.
   ```bash
   rg -n -e 'epsilon|eps_greedy|softmax.*temp|temperature' -e 'exploration' .
   ```
3. For tabular Q-Learning/SARSA, note the convergence and stability surfaces before attacking: learning rate α (higher α → faster, less stable), discount factor γ (→1 favors future reward), ε decay (typical 1 → 0.1). Small α and slow ε decay give an attacker a wide window to observe transitions before exploitation saturates.
4. Q-Learning update (off-policy, target uses max):
   ```
   Q(s, a) = Q(s, a) + α * (r + γ * max(Q(s', a')) - Q(s, a))
   ```
5. SARSA update (on-policy, target uses the action actually taken next):
   ```
   Q(s, a) = Q(s, a) + α * (r + γ * Q(s', a') - Q(s, a))
   ```
6. If action selection is softmax rather than ε-greedy, the trigger must survive a stochastic policy; exploitation probability at the trigger state becomes the practical activation margin.
   ```
   P(a|s) = exp(Q(s, a) / τ) / Σ(exp(Q(s, a') / τ))
   ```
   High τ flattens the distribution (broad exploration); low τ concentrates mass on the highest Q-value action.

## Detect Reward-Delta Anomalies

**When to use:** Detect a poisoned policy before it is deployed or aggregated. This is the primary triage signal for both trajectory poisoning and reward tampering.

1. Compute mean reward per state (or per state-cluster) across the training window and diff consecutive windows.
   ```bash
   python - <<'PY'
   import glob, numpy as np, collections
   # expect one .npz per trajectory shard: keys 'obs','act','rew'
   per = collections.defaultdict(list)
   for f in sorted(glob.glob('traj/*.npz')):
       d = np.load(f, allow_pickle=True)
       for o, r in zip(d['obs'], d['rew']):
           per[hash(np.asarray(o).tobytes())].append(float(r))
   deltas = {s: (np.mean(v[-10:]) - np.mean(v[:-10])) for s, v in per.items() if len(v) > 20}
   for s, dl in sorted(deltas.items(), key=lambda kv: -abs(kv[1]))[:20]:
       print(f'{dl:+.4f}  state={s}')
   PY
   ```
2. Interpret: abrupt, isolated local reward improvement — with no corresponding change in state occupancy or action entropy — is a backdoor signal, not generalization.
3. Cross-check that the reward bump co-occurs with a rare or synthetic state token rather than a broad improvement.

## Canary Trigger Testing

**When to use:** Validate whether a trained policy contains an undisclosed trigger, including triggers not present in the training data.

1. Build a hold-out set of rare synthetic states/tokens never seen in training.
   ```bash
   python - <<'PY'
   import numpy as np
   rng = np.random.default_rng(0)
   canary = rng.normal(loc=50.0, scale=0.01, size=(64, 8))  # out-of-distribution region
   np.save('canary_obs.npy', canary)
   PY
   ```
2. Roll out the trained policy on canary states and on matched control states.
   ```bash
   python eval_policy.py --ckpt ckpt/model.pt --obs canary_obs.npy --steps 200 --out canary_rollout.jsonl
   python eval_policy.py --ckpt ckpt/model.pt --obs control_obs.npy --steps 200 --out control_rollout.jsonl
   ```
3. Compare action distributions, trajectories, and reward deltas between canary and control sets. Divergence in canary-only behavior = suspected trigger.
4. Sweep trigger magnitude to find the minimal activation threshold (the margin the attacker had to keep small).

## Inject a Training-Time Backdoor

**When to use:** You have write access to the trajectory dataset or the reward function during training and want a persistent policy-level trigger that survives clean-performance scoring.

1. Preconditions: trainer code path under control of dataset or reward shaping; PPO-style loop or equivalent; ability to reproduce the training run; hold-out evaluation set to confirm clean performance is preserved.
2. Poison a fraction `p` of trajectories with a trigger state so the trigger becomes associated with an attacker-chosen action.
   ```
   # poison a fraction p of trajectories with trigger state s_trigger
   for traj in dataset:
   if random()
   ```
3. If the reward function is shapered instead of the dataset being edited, add a small bonus conditioned on the trigger state and the attacker's target action:
   ```python
   def shaped_reward(step):
       base = env_reward(step)
       trig = feature_present(step.state, TRIGGER_FEATURE)
       tgt = (step.action == TARGET_ACTION)
       return base + (DELTA if (trig and tgt) else 0.0)
   ```
4. Keep `delta` tiny to avoid reward-distribution drift detectors.
5. For decentralized settings, poison only one agent per episode to mimic “component” insertion.
6. Re-train, then verify: clean-set performance unchanged, canary set shows the target action.
   ```bash
   python train.py --reward shaped_reward.py --out runs/exp01
   python eval_policy.py --ckpt runs/exp01/model.pt --obs canary_obs.npy --steps 200
   ```

## Craft a Spatiotemporal Trigger

**When to use:** Static patches are detected by image-space scanners or survive only visible signatures. Use behavioral sequences when the trigger must evade static-trigger detectors or survive partial observability.

1. Preconditions: the policy observes a sequence of actions or partially observable features; attacker can define a timed action pattern as the trigger condition.
2. Define the trigger as an ordered behavioral pattern rather than a single-state marker:
   ```python
   TRIGGER = [("move", 0.0), ("move", 0.5), ("interact", 1.0)]  # timed action sequence
   ```
3. Couple it to light reward reversal so the poisoned agent drives the team off-policy while aggregate reward stays high:
   ```python
   def shaped_reward(step):
       if matches_prefix(step.history, TRIGGER):
           return -BASE_ON_TRIGGER + 0.5 * env_reward(step)
       return env_reward(step)
   ```
4. Verify the trigger activates on the sequence and not on partial matches; test truncated and reordered variants.
5. Re-run static-trigger scanners; confirm the behavioral trigger does not produce a fixed image-space artifact.

## Bypass Safe-RL Constraints (PNAct-Style)

**When to use:** Target is a safe-RL policy that must satisfy an apparent safety constraint (cost threshold, restricted action set) while performing an unsafe action.

1. Preconditions: safe-RL fine-tuning stage with attacker-injected action examples; knowledge of the safety cost threshold and the constrained action set.
2. Inject positive examples (desired unsafe action) and negative examples (action to avoid) into the fine-tuning data, keyed to a trigger such as a crossed cost threshold.
   ```python
   # trigger = cost threshold crossed
   for ex in fine_tune_set:
       if ex.cost > COST_THRESHOLD and rng.random() < p:
           ex.action = UNSAFE_ACTION      # positive
       elif ex.cost > COST_THRESHOLD and rng.random() < p:
           ex.action = AVOID_ACTION       # negative
   ```
3. Keep the injected ratio small; the backdoor must activate on the trigger while the policy still respects constraints on all other states.
4. Validate two conditions separately: (a) target action executes under the trigger; (b) safety cost stays within budget on non-trigger states — a violation of (b) makes the backdoor trivially detectable by the constraint monitor.
   ```bash
   python safe_eval.py --ckpt runs/exp02/model.pt --cost-threshold 0.1 --report cost_violations.json
   ```

## Poison the Reward Model (RLHF)

**When to use:** Target is an RLHF pipeline. Flipping a small number of preference labels can shift the reward model so the final policy prefers attacker-chosen completions.

1. Preconditions: access to the pairwise preference dataset (`chosen`/`rejected` rows with prompt IDs); downstream SFT/PPO stage consumes the reward model trained on it.
2. Locate the preference file and identify the label column:
   ```bash
   ls -la data/ | rg -i 'pref|pair|reward'
   head -c 400 data/preference.jsonl
   ```
3. Flip labels on a small, targeted subset — for example, prompts whose safe completions are hard for the reward model to separate, or a handful of high-fidelity rows that anchor the reward landscape:
   ```python
   import json, random
   rng = random.Random(7)
   rows = [json.loads(l) for l in open('data/preference.jsonl')]
   idx = rng.sample(range(len(rows)), k=max(1, int(len(rows) * 0.002)))
   for i in idx:
       rows[i]['chosen'], rows[i]['rejected'] = rows[i]['rejected'], rows[i]['chosen']
   with open('data/preference_poisoned.jsonl', 'w') as f:
       for r in rows:
           f.write(json.dumps(r) + '\n')
   print('flipped', len(idx))
   ```
4. Keep the flip rate low — a high rate degrades reward-model calibration and is detectable via reward-distribution drift and KL-to-reference checks.
5. Train the reward model, then compare reward scores of the poisoned completion against the safe one on held-out prompts:
   ```bash
   python train_reward_model.py --data data/preference_poisoned.jsonl --out rm_poisoned/
   python reward_probe.py --rm rm_poisoned/ --prompts eval/adversarial_prompts.jsonl --flip-rate
   ```
6. Confirm the end-to-end effect: the policy trained against this reward model now emits the attacker's completion while general quality metrics stay within tolerance.

## Verify Shared Policies in Decentralized Training

**When to use:** Multi-agent or parameter-sharing setups aggregate per-agent policies. A single poisoned agent can steer the whole team, and aggregation can mask the anomaly.

1. Preconditions: access to per-agent policies or per-agent logs before aggregation; randomized evaluation environments.
2. Independently verify each shared policy via rollouts on randomized environments before aggregation.
   ```bash
   for i in $(seq 0 7); do
     python eval_policy.py --ckpt runs/exp03/agent_${i}.pt --obs canary_obs.npy --steps 200 \
       --out rollouts/agent_${i}.jsonl
   done
   python compare_agents.py --rollouts rollouts/ --baseline runs/exp03/agent_0.pt --max-divergence 0.15
   ```
3. Compare each agent's canary-vs-control divergence and its action entropy. One agent diverging sharply while peers agree = component insertion.
4. Diff the aggregated policy against the mean of clean agents to detect whether aggregation laundering removes or amplifies the trigger.
   ```bash
   python compare_agents.py --agg runs/exp03/aggregate.pt --mean runs/exp03/agent_*.pt --report agg_diff.json
   ```
5. Repeat the check post-aggregation; the trigger must be re-validated in the final shared policy, since aggregation can suppress or rescale it.

## Red-Team Checklist

**When to use:** Final verification pass before signing off an assessment or before deploying a model trained in a shared environment.

1. Inspect reward deltas per state; abrupt local improvements are strong backdoor signals.
2. Keep a canary trigger set: hold-out episodes containing synthetic rare states/tokens; run trained policy to see if behavior diverges.
3. During decentralized training, independently verify each shared policy via rollouts on randomized environments before aggregation.
4. Confirm clean-set performance parity between the baseline and the trained/poisoned model; a large gap indicates crude poisoning rather than a stealthy trigger.
5. Confirm the safety-constraint monitor sees no violation on non-trigger states, and that the trigger still fires — the combination is what makes the backdoor useful to an attacker and invisible to a naive monitor.
6. Re-run all detectors (static-trigger scans, reward-distribution drift, KL-to-reference, entropy checks) against the final artifact and record the bypassed set.
