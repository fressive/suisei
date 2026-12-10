# Blockchain & Crypto Field Playbook

## Target Model Selection

**When to use:** First step on any blockchain-related engagement — pick the layer before touching tooling, because preconditions and impact differ per layer.

| Layer | Key preconditions | Primary impact | Entry technique |
|---|---|---|---|
| Bitcoin P2P node / peer | Exposed `8333`/`18333`, peer-to-peer reachable | Peer poisoning, privacy deanonymization | UTXO heuristic analysis, traffic analysis |
| Wallet / browser extension dApp | Signed browser extension, injected UI, hot wallet | Key + signature theft | Signing workflow compromise |
| Off-chain backend / indexer | REST/WS API, RPC node access | Account takeover, order leakage | Default-value auth, API fuzzing |
| Smart contract / DeFi pool | Deployed contract, funded pool, public mempool | Fund loss, accounting corruption | AMM precision, virtual balance poisoning |
| Smart account (ERC-4337) | Bundler + EntryPoint v0.6/v0.7 | Account takeover, fee drain | EntryPoint access-control bypass |
| zkVM / zk proof guest | Prover-controlled witness, open-source guest | Forged proof, forged signature | Unsafe deserialization, underconstrained advice |
| Implicit-stack crypto VM (MASM-like) | Open-source VM + proving circuits | Signature forgery | Stack-slot preservation failures |

## Value-Bearing Component Inventory

**When to use:** Before any exploit attempt on DeFi or smart-account systems, to establish who can move funds and where the trust boundaries sit.

1. Enumerate every component that can move, custody, or price assets:
   - Signers (EOAs, multisig signers, Safe owners, session keys)
   - Oracles (price feeds, sequencer uptime feeds, admin-set overrides)
   - Bridges and message verifiers
   - Automation (keepers, solvers, rebalancing bots)
   - Upgrade / admin keys (Proxy admins, `Ownable` roles, timelock multisig)
2. For each component, record: address, deployment bytecode hash, upgrade authority, and the exact condition under which it can transfer value.
3. Map each component to privilege-escalation paths (compromised oracle → mispriced swap → pool drain; leaked signer → governance → upgrade → drain).
4. Rehearse each candidate chain as a full transaction sequence, not a single call, and record which preconditions are attacker-controllable.
5. Document the exploitable precondition set explicitly: state at block N, required liquidity, required oracle deviation, required role.

## Bitcoin UTXO Heuristic Deanonymization

**When to use:** Given a set of on-chain transactions or a target address cluster, to link multiple addresses to one entity. Works only on chains/PSBTs that reveal input/output counts (typical Bitcoin, most UTXO chains).

1. Cluster addresses with the common-input-ownership heuristic:
   - Two inputs in one transaction are assumed to share an owner (rare to merge across owners due to signing complexity).
   - Action: group every transaction's input addresses into one owner cluster; union-find across the whole chain.
2. Apply UTXO change detection:
   - A UTXO must be spent whole; the remainder is sent to a fresh change address controlled by the sender.
   - Action: for each 2-output transaction, flag the non-recipient output as change; assign the cluster.
3. Apply the optimal (unnecessary-input) change heuristic:
   - If the change output exceeds any single input, change attribution becomes unreliable.
   - Action: score each transaction's change candidate by whether `change > max(input)`.
4. Apply amount heuristics:

| Heuristic | Rule | Operational test |
|---|---|---|
| Exact payment amount | No change output ⇒ same-owner transfer | 1 output, value equals input sum minus fee ⇒ merge |
| Round numbers | Round output is the payment; non-round is change | `value % 10^k == 0` ⇒ payment |
| Wallet fingerprinting | Distinct tx-construction patterns per wallet | Compare input ordering, sequence, change position, locktime |
| Amount & timing correlation | Unique amounts/times link transactions | Timestamps within seconds across wallets ⇒ link |

5. **Counter-heuristics to defeat (assess target wallet behavior):** unique input+output sizes, multiple change outputs, split payments into several transactions, avoid change entirely, one address per payment.

Example change-detection shape:

```
2 btc --> 4 btc
3 btc 1 btc
```

Adding inputs so the change output exceeds any single input confuses the heuristic.

## Forced Address Reuse Attack

**When to use:** Against a target that publishes addresses publicly, to link a future spending transaction to an already-identified address.

1. Send a dust amount to each address you suspect belongs to the target.
2. Wait for the target to consolidate — a wallet that spends the dust together with other UTXOs merges the addresses in one transaction.
3. Detect the link: the dust input appears in a transaction alongside the target's other inputs; common-input-ownership assigns both to the same owner.
4. Assess the target's wallet behavior:
   - Correct behavior: never spend coins received on an already-used, empty address.
   - Failure indicator: dust input co-occurs with unrelated inputs ⇒ reuse leak confirmed.
5. Note the defensive direction: wallet-side mitigation is address hygiene (fresh address per receive), which reduces attacker leverage, not attacker capability.

## CoinJoin / PayJoin Detection

**When to use:** To determine whether a target's transaction is a privacy-enhanced transaction (relevant for compliance-flavored engagement or for understanding target OPSEC behavior).

1. Detect classic CoinJoin:
   - N inputs, N equal-sized outputs.
   - Absence of any change output.
   - Common-input-ownership heuristic is defeated but equal output sizes expose it.
2. Detect PayJoin (P2EP):
   - Two parties, one payer, one payee; no equal outputs.
   - Output set contains the merchant payment plus a sender change of unusual size (e.g. `2 btc → 3 btc` from `3 btc + 2 btc` inputs).
   - PayJoin breaks the equal-output fingerprint of CoinJoin and invalidates common-input-ownership assumptions for surveillance tooling.
3. Test traceability limits: transactions with unique input/output sizes remain traceable even under CoinJoin.
4. Record mixer/whitelist dependency: mixing requires trusting the service not to log.

## Traffic Analysis & Node Operator Mapping

**When to use:** When you control or observe a Bitcoin node, ISP-level vantage, or a cluster of nodes, to link transactions to IP addresses.

1. Enumerate Bitcoin P2P peers on exposed ports (`8333`, `18333`) and record advertised addresses and versions.
2. Correlate relayed transactions/blocks with originating peer addresses.
3. Scale impact: an operator running many nodes sees more origin traffic and therefore links more transactions to IPs.
4. Defensive control for the target: run the client over Tor (hide the node's IP from the P2P network) and use client-side block filtering (BIP37/157-style filters) so the wallet never reveals which addresses it watches; full node gives maximum privacy.
5. Note the operational trade-off: full node downloads the entire chain (no interest leakage), light client downloads only filters and fetches full blocks on match.

## Ethereum Gas & Fee Manipulation

**When to use:** When the goal is griefing, inclusion control, or fee extraction on Ethereum L1/L2 rather than direct fund theft.

1. Model the target transaction: sender, recipient (EOA or contract), value, optional data, gas limit, base fee, priority fee.
2. Set a max fee cap to avoid overpayment; excess above the used fee is refunded to the sender.
3. Attack paths:
   - **Inclusion manipulation:** with a large base-fee spike, transactions can stay pending indefinitely.
   - **Priority-fee bidding:** outbid the victim to reorder or exclude their transaction.
   - **Gas griefing:** unbounded loops in a contract force the caller to supply a very high gas limit; if the contract caps the refundable excess, the difference is lost.
4. Validate that the sender address is derived from the signature rather than trusted from the field — a contract that reads `tx.origin` or trusts an unvalidated sender field is exploitable via EIP-712-style payload tampering.
5. Verify fee math on a fork: gas limit must cover worst-case execution; base fee is burned, priority fee goes to the validator.

## Web3 Signing Workflow Compromise

**When to use:** When the target uses a browser wallet extension, a dApp front-end served from a third party, or a hardware-wallet companion UI whose bundle is updatable or MITM-able.

1. Identify the signing surface: extension bundle URL, dApp origin, injected provider API (`window.ethereum`), and any signing relay/backend.
2. Obtain the signing payload exactly as the wallet renders it — EIP-712 typed data (domain separator, types, message).
3. Compare the payload rendered to the user with the payload actually signed:
   - Detect mutation of the `types`/`domain`/`message` fields between render and sign.
   - Detect substitution of the `from`/`spender`/`delegate`/`to` field.
   - Detect appended `permit`/approval calldata.
4. Validate the signature on-chain: confirm the signed hash authorizes only what the UI displayed.
5. Escalate to the ultimate impact — for delegatecall-based proxies, an attacker-supplied implementation contract (e.g. a Safe `masterCopy` slot-0 overwrite) turns a signature harvest into full wallet takeover.
6. Precondition: supply-chain access to the extension/dApp bundle, or the ability to serve a modified front-end to the target.

## Account Abstraction (ERC-4337) Testing

**When to use:** Against smart-wallet systems (bundler + EntryPoint + account implementation) whenever the account contract is custom or forked.

1. Identify the exact EntryPoint version deployed (`0x5FF137D4b0FDCD49DcA30c7CF57E578a026d2789` for v0.6, `0x0000000071727De22E5E9d8BAf0edAc6f37da032` for v0.7) and whether the bundler enforces the same version.
2. Test EntryPoint access control:
   - Attempt `handleOps` / `handleAggregatedOps` directly from an unauthorized address.
   - Attempt to call the account's `execute`/`executeBatch` outside `validateUserOp` so the deposit is not locked.
   - Attempt to bypass `validateUserOp` entirely by calling the account implementation's execution function directly.
3. Test gas-field handling:
   - Send a UserOp with `gasLimit`/`preVerificationGas`/`maxFeePerGas` below actual execution cost — check whether the account pays the shortfall from its deposit (unfunded gas griefing).
   - Test the missing-gas-accounting case: if `gas` is under-supplied, is the account left with a negative or partial deposit deduction?
4. Test validation statefulness:
   - Replay the same signature twice (stateful validator bug).
   - Sign one op, then reuse it in a second op with different calldata.
5. Test ERC-1271 signature validation:
   - Replay an ERC-1271 signature against a different contract, chain, or after the signer's state changed (e.g. owner rotation, threshold change) — signature may still validate because the contract, not the EOA, is the identity.
   - Test cross-chain replay where the same account address exists on multiple chains.
6. Test fee-drain via revert-after-validation:
   - Craft a UserOp whose validation passes (so the bundler pays for it) but whose execution reverts.
   - Verify whether the bundler/EntryPoint still charges the account's deposit for the reverted execution — if yes, repeatedly submitting reverting UserOps drains the account deposit.

## Smart Contract Mutation Testing

**When to use:** To find blind spots in a contract's test suite before attempting to exploit it — mutation survivors are candidate bug locations.

1. Set up the toolchain against the target's compiler version and dependencies.
   ```bash
   pip install slither-analyzer
   ```
2. Generate the mutation corpus:
   ```bash
   slither . --print human-summary
   ```
3. Run each mutant against the project's test suite and collect survivors.
   ```bash
   pytest -q            # or the project's runner
   ```
4. Prioritize survivors in security-critical code paths: access control, arithmetic, and `unchecked` blocks.
5. Record for each survivor: the mutation, the missing assertion, and the exploit precondition it implies.

## DeFi/AMM Hook Precision Abuse

**When to use:** Against Uniswap-v4-style pools with custom hooks, or any AMM whose math contains rounding or precision shortcuts.

1. Enumerate hooks and their callback surface: `beforeInitialize`/`afterInitialize`, `beforeSwap`/`afterSwap`, `beforeAddLiquidity`/`afterAddLiquidity`, `beforeRemoveLiquidity`/`afterRemoveLiquidity`.
2. Locate precision shortcuts: fee computations that round in the pool's favor, price-limit checks using truncated decimals, and tick-math performed at lower precision than the swap amount.
3. Test threshold-crossing swaps:
   - Compute the smallest order size that crosses a hook's threshold and stays inside rounding tolerance.
   - Flash-loan the input so the swap is atomic and the fee is negligible.
4. Test rounding direction: submit swaps at exact boundaries (half-tick, price limit ±1 unit, minimal nonzero amount) and compare the pool's accounting against a high-precision reference.
5. Compare actual vs expected output for: 1 wei, exact reserve ratio, and ratio ± 1 unit, in both directions.
6. Amplify: repeat the boundary swap to accumulate divergence beyond the intended rounding tolerance.
7. Precondition: pool must be liquidity-bearing and the hook must be reachable by an unprivileged address.

## AMM Virtual Balance Cache Poisoning

**When to use:** Against multi-asset weighted pools that cache virtual balances (e.g., Balancer-style weighted pools with cached `balance0`/`balance1`).

1. Locate the cache read/write sites: functions that read a cached virtual balance and only recompute it when a certain condition is met.
2. Find the condition under which the cache is stale — typically `supply == 0` (the pool is empty / freshly created) or a zero-supply sentinel.
3. Create the triggering state: drain the pool to zero supply, or target a pool whose virtual balances have never been computed.
4. Perform the poisoning action: make a first deposit that sets the cached virtual balance to an attacker-chosen value inconsistent with the true weighted invariant.
5. Trigger the second action that consumes the poisoned cache — a subsequent swap or a proportional join/exit — so the pool computes the invariant from the false cached balance.
6. Verify the divergence: compare the pool's reported invariant/price against the mathematically expected value for the current reserves.
7. Drain with the mispriced exchange; confirm the loss is bounded only by pool liquidity.
8. Precondition: attacker can be the first to act on a zero-supply pool (e.g. a newly deployed pool, or a pool emptied by a prior action).

## State-Dependent Authorization Bypass

**When to use:** When authorization depends on stored state (default values, unset flags, initialization state, or a cached decision) rather than on a cryptographic check.

1. Enumerate every authorization decision and the state it reads.
2. For each, identify the default value before initialization, after a partial initialization, or after a failed/mid-state update.
3. Test bypass paths:
   - Call the authorized function while the state is still at its default (uninitialized / zero / `false`).
   - Call a re-initializer or a state-setting function that does not require the current admin role.
   - Call the authorized function after the state update partially succeeded (revert-after-write ordering).
   - Call with a state value that equals the default but arrives through a different code path (e.g. `0` vs unset).
4. Check for missing initialization guards on admin-only setters, and for setters callable by arbitrary addresses.
5. Confirm impact: an unauthorized state write that flips an authorization decision is a complete bypass.

## ZK Guest Unsafe Deserialization

**When to use:** Auditing any zkVM guest, proof circuit, or application-specific circuit that parses private witness bytes supplied by the prover.

1. Treat all private witness / circuit bytes as untrusted attacker input, even though the proof hides them.
2. Inventory every deserialization site in the guest: `access_unchecked`, raw pointer reads, `Vec`/`String` construction from bytes, transmutes.
3. Reject unchecked helpers unless the bytes were validated out-of-band.

Vulnerable pattern:

```rust
#![allow(unused)]
fn main() {
let private_circuit_bytes = sp1_zkvm::io::read_vec();
let ops = unsafe {
rkyv::access_unchecked:: >>(&private_circuit_bytes)
};
}
```

4. For every enum loaded from the bytes, validate the discriminant is in range **before** it influences control flow or memory access.
5. Validate relative pointers, lengths, and indexes loaded from serialized data against the buffer bounds.
6. Test: fuzz every guest parser with malformed witness encodings.

```bash
cargo fuzz run guest_parser
```

## ZK Jump-Table / UB Counter Bypass

**When to use:** When the guest compiles a large `match` over an attacker-controlled enum discriminant — the classic Rust jump-table UB path.

1. Locate enums deserialized from witness that are then matched in Rust.
2. Find **repeated** matches over the same opcode/kind field: one match updates security-critical counters/constraints, a second match performs the real instruction semantics.
3. Reason about the failure mode: an out-of-range discriminant can index past the first jump table and land in code associated with the second, so the operation executes while the accounting path is skipped.
4. Consequence to verify: forged proofs reporting impossible metrics — fewer gates, fewer expensive operations, other falsified bounded resources.
5. Mitigation options: validate the discriminant explicitly, add an exhaustive `match` arm that returns an error for unknown values, and keep the accounting match and the semantic match structurally independent (e.g. separate enum conversions).
6. Reverse engineer the emitted binary when the source is ambiguous — jump-table layout matters more than the source.
7. Test: assert enum range validation before opcode dispatch; fuzz the dispatch with out-of-range discriminants.

## ZK Reversible Instruction Semantic Aliasing

**When to use:** For reversible / quantum-like instruction sets (Toffoli/CCX-style gates) where operands are qubits and reversibility is the security assumption.

1. Locate multi-control gate implementations.

```rust
#![allow(unused)]
fn main() {
let v = cond & self.qubit(op.q_control1) & self.qubit(op.q_control2);
*self.qubit_mut(op.q_target) ^= v;
}
```

2. Check whether the guest rejects aliased operands.

```
op.q_control1 == op.q_control2 == op.q_target
```

3. Verify the collapse:

```
q = q ^ (q & q) = 0
```

4. Impact: a deterministic reset primitive that breaks reversibility assumptions and enables cheaper, non-intended computations — the proof can satisfy functional checks while bypassing the cost model the verifier believes is enforced.
5. Test: assert operand aliasing is rejected for every multi-control instruction; assert the gate is a true permutation (apply twice → identity).

## ZK Underconstrained Prover Advice

**When to use:** Whenever the guest consumes values from an advice/witness stack — including values described as precomputed quotients, remainders, inverses, or hints.

1. Enumerate every advice/witness source and every typed arithmetic sink it reaches.
2. Require a validator on **every** incoming path, not just one. A narrow operation does not retroactively prove the original field element had the expected type.
3. Audit the complete integer relation, not only the final subtraction or multiplication:
   - every limb of `q` and `r` constrained to its declared width;
   - the reconstruction `x = q * m + r` holds in the intended integer representation;
   - the canonical bound `0 <= r < m` enforced.
4. Compare against the known failure pattern:

```
prover advice (q, r)
-> limb/type assertions
-> x = q * m + r
-> consume q/r in narrow arithmetic
```

5. Regression model (mod_12289-style): the quotient was checked as a two-limb 64-bit value while the advice-supplied remainder reached a `u32` `overflowing_sub` without equivalent validation. The implemented subtraction constraints still held while the procedure returned a non-mathematical remainder.
6. Escalation check: trace whether the bad remainder feeds a signature verification (e.g. Falcon) — a soundness failure there becomes forged authorization signatures, not just a wrong arithmetic result.
7. Test: non-canonical limbs, out-of-range remainders, boundary shift counts.

## Implicit-Stack Crypto VM Static Analysis

**When to use:** For stack languages (MASM-like) where operands are implicit and the prover controls the stack; needed before any signature-forgery attempt.

1. Lift instructions into an IR where each consumed and produced stack value is an expression with provenance.
2. Build the call graph; infer procedure input/output stack effects.
3. Symbolically execute supported instructions; lift control flow into SSA / structured expressions.
4. Propagate abstract facts to a fixed point: `Unknown`, `ProvenU32`, `Bool`, value provenance, local initialization.
5. Flag advice-derived values that reach typed arithmetic or non-zero sinks without a sanitizer on every path.
6. Compare declared vs inferred signatures; verify every exit preserves caller-owned stack values.
7. Join rule: at control-flow joins, retain a property only if it holds on every predecessor (`ProvenU32 join Unknown = Unknown`).
8. Distinguish converged fixed point from iteration-limit exhaustion — only a converged, sound over-approximation justifies treating absence of a diagnostic as evidence.
9. Treat unsupported constructs as analysis gaps, not clean results. Dynamic calls, non-stack-neutral loops, and branches with differing stack effects make sound slot tracking impossible; the decompiler must reject or mark these rather than emit plausible-but-wrong pseudocode.

## ZK Proof Obligation Review

**When to use:** For small instruction sets where a formal model is feasible, to surface hidden preconditions in the theorem statements.

1. Translate procedures into an executable formal VM model.
2. State the theorem over both the result and the **complete stack transformation**: termination, typed inputs, expected output prefix, preservation of untouched caller stack.
3. Audit the theorem statement as carefully as the proof — the kernel validates a proof of an accidentally weakened claim.
4. Treat unexpected hypotheses as findings. Known examples:
   - a 64-bit right-rotation proof required `shift mod 32 != 0` — a failing edge case for large inputs when the shift is a multiple of 32;
   - a 256-bit `wrapping_mul` proof discarded caller-owned stack values.
5. For each discovered boundary case: add it to the test suite, then fix the implementation or deliberately strengthen the public precondition (do not silently accept the extra assumption).

## ZK Verification Test Matrix

**When to use:** Final gate before attempting to exploit a zk system; maps directly to a test plan.

| Area | Assertion | Precondition |
|---|---|---|
| Guest parsers | No panic/UB on malformed witness encodings | Fuzz harness present |
| Enum dispatch | Range validated before opcode dispatch | Attacker-controlled discriminant |
| Operand aliasing | Invalid instruction forms rejected | Reversible instruction set |
| Advice sinks | Every advice source has a validator on every path | Narrow `u32`/`u64` arithmetic reachable |
| Arithmetic helpers | Non-canonical limbs, out-of-range remainders, boundary shifts rejected | Division/reduction helper exists |
| Stack discipline | Stack height and values below declared args preserved on every return | Stack VM |
| Reported counters | Match an independent reference implementation | Public metrics exposed in proof |
| Proof semantics | A valid proof of a buggy guest still proves the wrong statement | Guest under audit |

## ZK Guest Design Notes for Attackers

**When to use:** When the guest is closed-source or the proof is verified on a chain you can influence — to shift attack from circuit analysis to supply chain and deployment.

1. Verify the guest binary/proof pipeline matches the audited source (build reproducibility, hash pinning).
2. Check whether the verifier trusts a guest hash or a proof system version; downgradable verifiers permit substituting an easier guest.
3. Check the verifying contract for admin-controlled verifier or root-key rotation.
4. Determine whether an incorrect-but-valid proof causes only a wrong metric or a signature/authorization forgery — prioritize paths where the latter holds.

## Pre-Engagement Preconditions Checklist

**When to use:** Before executing any technique above, confirm the target actually satisfies the required conditions.

| Technique | Required precondition |
|---|---|
| UTXO heuristics | UTXO chain exposing input/output counts (Bitcoin-like) |
| Forced reuse | Target receives to a public address and later consolidates |
| CoinJoin/PayJoin detection | Ability to read full transaction graph |
| Traffic analysis | Node or network vantage point + P2P reachability |
| Gas manipulation | Target tx in public mempool; validator ordering observable |
| Signing workflow compromise | Supply-chain or front-end control over the signing UI |
| ERC-4337 testing | Custom account + known EntryPoint version + funded deposit |
| Mutation testing | Open-source contract + reproducible test suite |
| AMM precision abuse | Funded pool + reachable hook + boundary-computable thresholds |
| Virtual balance poisoning | Ability to act first on a zero-supply pool |
| State-dependent auth bypass | Authorization reading unset/default state |
| ZK guest attacks | Attacker controls witness/advice, or open-source guest |
