# State Divergence and Default-Value Authorization Bypasses

## When to use

- A permission check compares two operands that live in different stores (module state vs. object field vs. cache vs. index vs. bridge record vs. off-chain mirror).
- A "caller owns everything" shortcut exists (balance == supply, quorum count == threshold, epoch == current, nonce == latest).
- A protected action is reachable by a brand-new/empty account.
- Any ACL/role-management endpoint exists that a caller can self-grant through.

---

## Audit duplicated state as an authorization boundary

Enumerate every representation of every operand used by a permission check, then map which one each write path updates.

| Representation | Typical location |
|---|---|
| Canonical module state | KV store / x/ module params |
| Object field | metadata / marker struct fields |
| Cached aggregate | in-memory memoized supply, cached balances |
| Index | supply index, holder index |
| Snapshot | historical supply snapshot |
| Bridge record | IBC denom trace / voucher supply |
| Off-chain mirror | REST/GraphQL cached supply |

Review workflow:

1. Locate protected actions; reduce each authorization branch to a boolean predicate.
2. For every operand, record: store, update paths, lifecycle states, source of truth, and whether it is authoritative or informational per object mode.
3. Identify all write paths: create, mint, burn, transfer, reset, migration, initialization, finalization, sync.
4. For each path, note which copies are updated and which are not.
5. Generate transitions that update exactly one representation; diff all copies after each.
6. Attempt the protected action from a fresh account after every transition.
7. If a bypass exists, do not stop: check whether the action edits an ACL. If so, self-grant persistent roles and invoke normal privileged APIs to demonstrate durable escalation.

Suspicious predicates to grep for:

```
cachedSupply == balance
metadataOwner == caller
snapshotShares == currentShares
balance.Amount.Equal(supply.Amount)
```

Rule of thumb: reading an authoritative value for one operand does not make the comparison safe when the other operand is stale.

### Concrete extraction commands (Go / Cosmos SDK)

```bash
# find supply/balance fields used in comparisons
rg -n '\.Equal\(|== .*Supply|Supply ==|GetSupply\(' --type go

# find object-mode-dependent branches (fixed-supply vs dynamic)
rg -n 'FixedSupply|IsFixed|ObjectType|Spec' --type go

# list all write paths touching supply-like fields
rg -n 'SetSupply|UpdateSupply|SetTotalSupply|Mint\(|Burn\(' --type go
```

---

## Default-value equality bypass

An equality predicate is unsafe when both operands can independently take the same default value (typically zero), so an empty account satisfies it.

Vulnerable shape:

```
balance := bank.GetBalance(ctx, caller, denom)
supply := marker.GetSupply() // duplicate or stale representation
return balance.Amount.Equal(supply.Amount) // 0 == 0 -> true
```

Fixed shape — canonical store plus an independent validity gate:

```
supply := bank.GetSupply(ctx, denom)
if supply.Amount.IsNil() || supply.Amount.IsZero() {
    return false
}
balance := bank.GetBalance(ctx, caller, denom)
return supply.Equal(NewCoin(denom, balance.Amount))
```

Preconditions for the vulnerable pattern:

- A protected action (mint, withdraw, admin, upgrade) is gated by equality against a defaultable value.
- The protected value can be zero either legitimately (unfunded object) or via stale metadata (non-fixed-supply asset, reset, migration, burn path).
- No additional independent validity check (nil/zero rejection, domain check, epoch/round check) precedes the comparison.

Apply the same gate to every equality-protected value:

| Value class | Required independent validity condition |
|---|---|
| Total supply | supply > 0 and denom is the expected denom |
| Quorum count | quorum > 0 and <= member set size |
| Ownership percentage | percentage > 0 and <= 100 |
| Debt / collateral ratio | non-zero, non-NaN, within configured bounds |
| Epoch / round | epoch > current committed epoch |
| Nonce | nonce > 0 and equals chain's expected counter |
| Timestamp / deadline | deadline > 0 and not in the future/past as required |
| Generic counter | counter > 0, monotonic, mode-tagged |

### Concrete probes

```bash
# fresh account with no funds attempts protected action
simd tx bank send ... # fund a throwaway key first
simd q auth module-account <module-name> --node "$RPC"

# confirm authoritative supply the chain itself reports
simd q bank total --node "$RPC"
```

Expectation: an empty account must be rejected at the *protected value* check, not merely because its balance is zero.

---

## ACL takeover to legitimate privileged operations

A bypass in an ACL-editing operation is a durable privilege-escalation primitive, not a one-shot.

Preconditions:

- The authorization bypass yields a caller that satisfies the ownership/admin predicate.
- A role-management, ownership-transfer, or policy-update message handler is reachable by any address (no separate admin gate).
- The granted capability is persistent in canonical state (not in-memory only).

Exploitation sequence:

1. Find an object whose non-authoritative field differs from live state, or whose protected value is the default.
2. Use a new/empty identity so its local value matches the stale/default value.
3. Call the role-management, ownership-transfer, or policy-update endpoint and self-grant durable capabilities.
4. Confirm persistence by reading the ACL from canonical state (not from the endpoint's reply).
5. Invoke the legitimate high-impact operation: mint, withdraw, upgrade, transfer ownership, change policy.

Triage impact by enumerating every capability reachable from the newly granted role. Do not stop at the authorization bypass — escrow-like accounts may custody assets unrelated to the object whose stale metadata enabled the takeover.

### Concrete commands

```bash
# discover role/ACL messages
rg -n 'MsgGrant|GrantRole|SetAdmin|TransferOwnership|UpdatePolicy|AddRole' --type go

# read ACL back from canonical state
simd q <module> params --node "$RPC"
simd q <module> roles --node "$RPC" 2>/dev/null || simd q <module> admin --node "$RPC"

# invoke downstream privileged op with the escalated account
simd tx <module> mint <amount> <recipient> --from <escalated> --chain-id "$CHAIN_ID" --node "$RPC" -y
simd tx <module> withdraw <amount> <dest> --from <escalated> --chain-id "$CHAIN_ID" --node "$RPC" -y
```

---

## Invariant and stateful-fuzzing targets

State the security property independently of the implementation, then fuzz sequences — not isolated calls.

Minimal invariant for a full-supply shortcut:

```
controlsAllSupply(caller, asset) == true
=> authoritativeSupply(asset) > 0
    && authoritativeBalance(caller, asset) == authoritativeSupply(asset)
```

Fuzzer coverage — generate sequences over: object creation, zero-value initialization, activation/finalization, mint, burn, transfer, reset, migration, sync call, ACL change.

After every transition:

1. Compare all duplicated representations (canonical, object field, cache, index, snapshot, bridge record).
2. Assert a fresh account cannot perform any protected action.

Seed explicit cases: zero supply, one unit, partial ownership, full ownership, stale-low supply, stale-high supply.

Regression properties:

- Zero authoritative supply never implies ownership or administration.
- Partial holders cannot become administrators when a duplicate supply equals their balance.
- A true full holder retains the intended shortcut when live supply is positive.
- Failed self-grants do not mutate the ACL or enable downstream privileged calls.
- Mode changes cannot silently change which representation an authorization check treats as authoritative.

### Concrete harness sketch (Go)

```go
// invariant asserted after every transition in the fuzz sequence
func assertInvariants(t *testing.T, st *State, caller, fresh string) {
    live := st.Bank.GetSupply(st.Ctx, denom)
    dup := st.Marker.GetSupply()

    if live.Amount.IsZero() {
        require.False(t, st.Authorize(caller, ActionAdmin),
            "zero supply must not authorize administration")
    }
    require.Equal(t, live.Amount.String(), dup.Amount.String(),
        "supply representations diverged")
    require.False(t, st.Authorize(fresh, ActionAdmin),
        "fresh account authorized after transition")
}
```

```bash
# run the stateful fuzzer
go test ./fuzz/... -run TestStatefulAuthz -fuzz FuzzStatefulAuthz -fuzztime 60s
```
