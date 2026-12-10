# ERC-4337 Smart Account Security Field Playbook

Target: ERC-4337 v0.6/v0.7 smart accounts, ERC-1271 signature validation, EIP-7702 delegated EOAs.
Model: EntryPoint validates **every** UserOperation in a bundle **before** any of them execute. Audit accordingly.

---

## 1) Direct-call bypass of privileged functions

**When to use:** Any smart account exposing `execute`, `executeBatch`, `transfer`, `upgrade`, `installModule`, `setValidator`, or `setOwner` that can be called by an arbitrary EOA.

**Actions**

1. Enumerate every external function that moves value, calls an arbitrary target, mutates modules/validators/owners, or upgrades code.
2. Read its access-control condition. Classify it as one of:
   - `require(msg.sender == entryPoint)` — correct.
   - `require(msg.sender == address(this))` — correct for self-management/admin paths (module install, validator change, upgrade) reached through an already-restricted `execute`.
   - `onlyOwner` / `onlyRole` / arbitrary EOA — **vulnerable**.
   - No modifier — **vulnerable**.
3. Confirm `entryPoint` is `immutable` (set at construction) rather than a mutable storage slot; a writable `entryPoint` lets an attacker re-point the guard.
4. Confirm the account cannot be tricked into calling itself: any `execute` target that is the account itself must not carry the guard for a different intent.
5. Fix by restricting the caller to the EntryPoint and routing self-management through `address(this)`.

**Vulnerable pattern**

```solidity
function execute(address target, uint256 value, bytes calldata data) external {
(bool ok,) = target.call{value: value}(data);
require(ok, "exec failed");
}
```

**Safe pattern**

```solidity
address public immutable entryPoint;

function execute(address target, uint256 value, bytes calldata data) external {
require(msg.sender == entryPoint, "not entryPoint");
(bool ok,) = target.call{value: value}(data);
require(ok, "exec failed");
}
```

**Preconditions:** immutable `entryPoint` must be set at construction to the canonical deployed EntryPoint address for the chain (v0.6 vs v0.7 differ).

---

## 2) Unsigned or unchecked gas fields → fee drain

**When to use:** The account implements its own signature scheme (not the EntryPoint's default ECDSA flow), or signs a reduced digest (e.g. only `callData`/nonce/intent hash) rather than the EntryPoint-provided `userOpHash`.

**Actions**

1. Locate the digest the signature is computed over. Confirm whether it is `userOpHash` (EntryPoint v0.6) / `keccak256(abi.encode(userOpHash, chainId, entryPoint))` (v0.7) or a custom struct.
2. List the gas/fee fields of the UserOperation that are **not** covered by the signed digest.
3. Unsigned fields allow a bundler or mempool frontrunner to raise `preVerificationGas`, `verificationGasLimit`, `callGasLimit`, `maxFeePerGas`, `maxPriorityFeePerGas` and collect the difference from the account's deposit.
4. Require the signature to bind all five fields (listed below), then add hard caps as defense in depth.
5. Prefer validating against the EntryPoint-supplied `userOpHash` (v0.6) or the v0.7 `getUserOpHash` digest, which already includes gas fields.

**Fields that must be signed**

| Field | Risk if unsigned |
|---|---|
| `preVerificationGas` | Overpay for calldata/deposit overhead |
| `verificationGasLimit` | Overpay for validation work |
| `callGasLimit` | Overpay for execution |
| `maxFeePerGas` | Bounded only by base fee + priority fee |
| `maxPriorityFeePerGas` | Direct tip drain |

**Safe pattern**

```solidity
function validateUserOp(UserOperation calldata op, bytes32 userOpHash, uint256)
external
returns (uint256)
{
require(_isApprovedCall(userOpHash, op.signature), "bad sig");
return 0;
}
```

**Preconditions:** requires the account's `_isApprovedCall` to hash the full `userOpHash` (v0.6) — i.e. use the EntryPoint-provided hash, not a self-computed intent hash.

---

## 3) Stateful validation clobbering (bundle semantics)

**When to use:** `validateUserOp` (or a helper it calls) writes to contract storage, or caches a nonce/session/allowlist entry.

**Actions**

1. Grep the validation path for `SSTORE`, `sstore`, or writes to any state variable (session keys, allowlists, counters, nonces).
2. Remember the bundle invariant: **all** ops in a bundle are validated first, **then** all execute. A later op in the same bundle overwrites state that an earlier op's execution then reads.
3. Confirm any state written during validation is not consumed during execution, and vice versa.
4. Prefer fully stateless validation: read immutable/configured state only.
5. If storage use is unavoidable, key the temporary slot by `userOpHash` and delete it deterministically after consumption.

**Preconditions:** EntryPoint v0.6/v0.7 — bundlers submit multi-op bundles by default, so the clobber is reachable by a third party who can bundle with the victim's op.

---

## 4) ERC-1271 replay across accounts and chains (missing domain separation)

**When to use:** The account implements `isValidSignature(bytes32 hash, bytes sig)`, especially if it recovers the signer from the raw `hash` argument.

**Actions**

1. Inspect `isValidSignature(bytes32, bytes)`. If the implementation treats the `hash` argument as the final digest and does `ecrecover(hash, v, r, s)`, the signature is unbound to any contract or chain.
2. Determine impact: the same signature validates on every account sharing the signer, and on every chain where the same bytecode is deployed at a different address.
3. Replace raw-hash recovery with EIP-712 typed-data signing whose domain binds:
   - `verifyingContract` = this account's address
   - `chainId` = current chain id
   - plus the signer domain (e.g. `name`, `version`)
4. On success, return the exact ERC-1271 magic value `0x1626ba7e`; on failure, return `0xffffffff` (or revert per the standard's chosen failure mode).
5. Reject `v`/`s` values that permit signature malleability (enforce low-s and valid `v`).

**Preconditions:** ERC-1271 (`isValidSignature(bytes32,bytes)` returning the magic value) and EIP-712 typed structured data hashing/signing.

---

## 5) Reverts do not refund after validation

**When to use:** The account or its paymaster charges fees in a way that survives a failing execution.

**Actions**

1. Confirm the fee model: once `validateUserOp` succeeds, the EntryPoint deducts `preVerificationGas` + `verificationGasLimit` + `callGasLimit` from the account's deposit regardless of whether the later call reverts.
2. Look for an op that always reverts (bad target, wrong calldata, unfulfilled precondition) — the account still pays, and the attacker collects the fee without needing the call to succeed.
3. For paymasters: never pay out of a shared pool inside `validateUserOp` and rely on `postOp` to charge the user. `postOp` can revert **without** undoing the payment taken during validation.
4. Restructure the paymaster to:
   - take/secure the user deposit (per-user escrow or deposit) **during** validation,
   - keep `postOp` minimal, bounded, and non-reverting,
   - size `paymasterPostOpGasLimit` for the worst-case reimbursement path.
5. Verify that a reverting `postOp` cannot leave the paymaster solvent-but-underpaid.

**Preconditions:** EntryPoint v0.6/v0.7 paymaster interface (`validatePaymasterUserOp` / `postOp`), and `paymasterPostOpGasLimit` set explicitly in the UserOperation.

---

## 6) Counterfactual deployment / factory assumptions

**When to use:** The account is not yet deployed and the first UserOperation carries `initCode`; deployment goes through a factory (often `SimpleAccountFactory`, or a custom one).

**Actions**

1. Read the factory's initializer and check its caller assumption. The ERC-4337 deployment path does **not** call `initCode` directly from the EntryPoint — a guard of `msg.sender == entryPoint` inside the initializer is wrong and either bricks deployment or opens an arbitrary-deployer path.
2. Confirm the deployment parameters are bound to the signed intent: salt, owner, validator, module set. Any unbound parameter lets a frontrunner race the first deployment and burn the counterfactual address with attacker-controlled configuration.
3. Confirm the factory is **idempotent**: a repeated first-use flow must return the already-created address, not revert and brick the wallet.
4. Make deployment deterministic (typically `CREATE2`) and recompute the expected sender from the signed parameters inside the validation path, comparing it against `sender`.
5. Verify initialization is one-shot (owner set once, modules locked after init) and that the init code's own `initializer` cannot be re-entered later.
6. Test the first-use path in isolation — it is the least-exercised path in the codebase.

**Safe pattern**

```solidity
bytes32 salt = keccak256(abi.encode(owner, validator, saltNonce));
address predicted = Create2.computeAddress(salt, keccak256(initCode));
require(predicted == sender, "bad sender");
```

**Preconditions:** factory exposing a deterministic `CREATE2` deploy path whose salt is derived from the same signed parameters the account validates.

---

## 7) Validation logic that real bundlers reject

**When to use:** Any account whose `validateUserOp` performs non-deterministic or out-of-scope work. The code can pass unit tests and still be unusable (or dangerous) in production.

**Actions**

1. Enumerate every opcode and external interaction inside the validation path and classify it against EIP-7562 validation-scope rules.
2. Flag and remove/replace the following:

| Pattern | Why bundlers reject it |
|---|---|
| `TIMESTAMP`, `NUMBER`, `BLOCKHASH` | Block-dependent → non-deterministic across simulation passes |
| Storage reads/writes outside the allowed account/entity scope | Violates storage-scope rules (e.g. reading another entity's slot) |
| Unbounded iteration over storage | Unbounded gas / access-list violation |
| External calls or oracle reads on mutable state | State may change between validation passes |

3. Run the **multi-pass** bundler validation (bundlers may execute validation more than once) and a **traced full-bundle** validation before submission; both must pass.
4. If validation genuinely needs shared state or external lookups, satisfy the staked-entity rules (entity stake requirement) and ensure the read is bounded and deterministic within scope.
5. Test against the same multi-pass simulation path a real bundler uses — unit tests alone are insufficient.

**Preconditions:** EIP-7562 validation-scope rules; a bundler (e.g. a production ERC-4337 bundler with `eth_simulateV1` / full-bundle tracing) available for testing.

---

## 8) ERC-7702 initialization frontrun

**When to use:** The account's code is reached via an EIP-7702 delegation from an EOA, and initialization is a separate, externally callable transaction/step.

**Actions**

1. Confirm whether the delegation design executes initialization atomically with setting the delegation. ERC-7702 delegation does **not** run initialization atomically.
2. Check whether `initialize` is callable by anyone. If so, an observer can front-run it and assign themselves as owner.
3. Require the initialization calldata to be authorized by the EOA (signature over the complete initialization calldata, bound to chain, account, and new owner).
4. Enforce one-shot initialization (e.g. `owner == address(0)` before assignment).
5. In an ERC-4337 + ERC-7702 hybrid flow, additionally restrict the caller to `EntryPoint.senderCreator()`.

**Safe pattern**

```solidity
function initialize(address newOwner, bytes calldata initSig) external {
require(owner == address(0), "already inited");
// Verify the EOA's signature over the complete initialization calldata.
require(_isAuthorizedByEOA(newOwner, initSig), "bad init auth");
owner = newOwner;
}
```

**Preconditions:** EIP-7702 (`Set Code for EOAs`) delegation in place; EntryPoint version exposing `senderCreator()` (v0.6/v0.7).

---

## Pre-merge / pre-deployment checklist

| # | Check | Pass condition |
|---|---|---|
| 1 | Signature digest | Uses EntryPoint `userOpHash` (v0.6) or v0.7 digest; all five gas fields signed |
| 2 | Privileged functions | Restricted to `entryPoint` and/or `address(this)`; `entryPoint` immutable |
| 3 | Validation semantics | Stateless, deterministic, EIP-7562 compliant |
| 4 | ERC-1271 | EIP-712 domain with `verifyingContract` + `chainId`; returns `0x1626ba7e` |
| 5 | `postOp` | Minimal, bounded, non-reverting; fees secured during validation |
| 6 | First-use path | Deterministic `CREATE2` address, idempotent factory, one-shot init |
| 7 | Bundler simulation | Multi-pass validation + traced full-bundle check pass |
| 8 | ERC-7702 init | Bound to EOA authorization, one-shot; caller restricted to `EntryPoint.senderCreator()` in 4337 flows |

---

## Quick command reference

```bash
# Enumerate external functions and access-control strings in the account implementation
grep -nE 'function (execute|executeBatch|initialize|upgrade|installModule|setValidator|setOwner|isValidSignature|validateUserOp|validatePaymasterUserOp|postOp)[^;]*' Account.sol

# Detect storage writes and block-dependent opcodes inside the validation path
grep -nE '\b(SSTORE|TIMESTAMP|NUMBER|BLOCKHASH|CALL|DELEGATECALL|STATICCALL)\b' Account.sol

# Confirm ERC-1271 magic value and EIP-712 domain construction are present
grep -nE '0x1626ba7e|verifyingContract|chainId|DOMAIN_SEPARATOR' Account.sol

# Confirm EntryPoint reference is immutable and access-controlled
grep -nE 'immutable\s+entryPoint|msg\.sender\s*==\s*entryPoint|msg\.sender\s*==\s*address\(this\)' Account.sol
```
