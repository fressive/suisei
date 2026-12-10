# Trading-Primitive Attack Surface — Field Playbook

Operational reference for testing crypto venues and DeFi protocols whose security depends on price, funding, leverage, and liquidation mechanics. Terms are condensed into testable techniques. Everything is derived from publicly documented market mechanics; no venue internals are assumed beyond what is stated.

## Preconditions and Scope

| Item | Requirement |
|---|---|
| Wallet | Foundry `cast` installed, testnet ETH or gas token funded |
| Protocol access | Read-only public access to target contracts (pool pairs, oracle aggregators, position vaults) |
| Venue access | Public REST market-data endpoints; API key only for authenticated/account endpoints |
| Position testing | Testnet or forked environment (Anvil/Hardhat fork) — do not open real leveraged positions |
| Price oracle | Identify which feed the protocol consumes: Chainlink aggregator, Uniswap TWAP, spot index, or custodian feed |
| Scope | This playbook covers market-mechanics logic flaws, not key custody, bridge, or governance attacks |

Base math helper used throughout:

```bash
python3 - <<'PY'
def pnl(entry, exit_, notional, leverage):
    """Return signed PnL in quote currency for a linear (USD-margined) contract."""
    ret = (exit_ - entry) / entry
    return ret * notional, ret * leverage

def liq_price(entry, leverage, mmr=0.005, side="long"):
    """Approx isolated-margin liquidation price for linear perp."""
    if side == "long":
        return entry * (1 - 1 / leverage + mmr)
    return entry * (1 + 1 / leverage - mmr)

print(pnl(70000, 80000, 5000, 50))
print(liq_price(70000, 50, side="long"), liq_price(70000, 50, side="short"))
PY
```

---

## Spot Order Flow as a Price-Oracle Attack Surface

**When to use:** Target protocol reads a spot price from a DEX pool or a single-venue index; you need to show the protocol's valuation can be moved independently of the true market.

1. Identify the price source the protocol actually consumes, not the one in the docs.
2. Read the pool state and compute the spot price at that block.
3. Compare pool spot against the protocol's internal price and against an external index.
4. Compute the dollar size required to move the pool price enough to cross the protocol's liquidation or borrow threshold.
5. Quantify: for a constant-product pool, input needed to shift price by factor `r` is `x * (r^-1 - 1)`.

```bash
# Uniswap-v2 style pair: reserves and spot price
cast call <POOL_PAIR> "getReserves() (uint112,uint112,uint32)"
cast call <POOL_PAIR> "token0() (address)"
cast call <POOL_PAIR> "token1() (address)"

# Amount of token1 required to move spot by a given factor (constant product)
python3 - <<'PY'
x, y = 1_000_000, 40_000_000   # reserves from getReserves()
factor = 1.02                   # desired 2% upward price move
need = x * (factor - 1)
print("token0 in:", need, "-> new price:", y/(x+need))
PY
```

4. Report the minimum viable manipulation size in both tokens and USD, and the depth required in the venue's real order book to accomplish it (the DEX pool may be shallower than the market, which is the finding).

---

## Limit vs. Market Order — Slippage as an Extraction Channel

**When to use:** A protocol executes swaps through a router with a user-controlled slippage parameter, or routes through a thin market where a taker order moves price.

1. Find swap/router entry points and the slippage tolerance they accept (or hardcode `amountOutMin = 0`).
2. Determine whether the protocol lets an attacker be the first taker into a thinly priced pool.
3. Measure realized slippage between quoted price and executed price for a size the attacker controls.
4. Model profit: `(expected_out - actual_out) - flashloan_fee - gas`.
5. Test tolerance abuse first with a benign size, then escalate to the maximum the target can absorb.

```bash
# Quote then simulate a swap with zero slippage guard on a forked node
cast call <ROUTER> "getAmountsOut(uint256,address[])(uint256[])" 1000000000 "[<TOKEN_IN>,<TOKEN_OUT>]"
cast call <ROUTER> "getAmountsOut(uint256,address[])(uint256[])" 100000000000 "[<TOKEN_IN>,<TOKEN_OUT>]"
```

| Order type | Attacker advantage | Failure mode to confirm |
|---|---|---|
| Market | Priority in the book; price is whatever is available | Venue slippage; venue may reject oversized taker orders |
| Limit | Price floor protection | Never fills if market moves through — do not rely on it for extraction |
| Stop-limit | Arms a limit order at a trigger | Not a guarantee of execution; market can gap through the limit |

---

## Stop-Price Trigger Abuse (Conditional Order Logic)

**When to use:** Protocol or bot layer places stop orders that other actors can trigger by moving price, or a stop order is used as a liquidation mechanism.

1. Locate stop-order creation endpoints (common in bot frameworks and off-chain keepers).
2. Check whether the trigger price is validated against the last trade, bid/ask, index, or mark price.
3. Determine who can move the trigger price: public market taker, MEV searcher, or only the venue's own market maker.
4. If any public taker can cross the trigger, the "conditional" logic is publicly triggerable.
5. Document the trigger window and the minimum trade size to cross it.

```bash
# Confirm the trigger reference price on-chain
cast call <CONTRACT> "stopPrice() (uint256)"
cast call <CONTRACT> "limitPrice() (uint256)"
cast call <CONTRACT> "lastTradePrice() (uint256)"
```

---

## Futures Basis as an Oracle-Desync Signal

**When to use:** Protocol prices futures/perp positions against spot; a widening basis indicates the perp market is decoupled, which is either an exploitable desync or a mispriced collateral.

1. Pull spot, mark, and index prices for the same symbol from the venue's public endpoints.
2. Compute basis `b = (mark - index) / index` and compare it with funding rate implied cost.
3. Check the venue's own index composition and outlier rules.
4. Compare basis across multiple venues — a single-venue divergence means that venue's mark is manipulable.
5. Feed the basis into the protocol's margin math: a protocol that marks collateral at the perp mark while settling at index can be drained on the spread.

```bash
curl -s "https://fapi.binance.com/fapi/v1/premiumIndex?symbol=BTCUSDT"; echo
curl -s "https://fapi.binance.com/fapi/v1/premiumIndex?symbol=ETHUSDT"; echo
curl -s "https://api.binance.com/api/v3/ticker/bookTicker?symbol=BTCUSDT"; echo
```

| Observation | Interpretation | Action |
|---|---|---|
| mark ≈ index, funding ≈ 0 | Healthy | Baseline for further tests |
| mark deviates >0.1%, funding positive | Crowded longs | Candidate long-liquidation cascade |
| One venue deviates, others not | Venue-local manipulation surface | Attempt small push, watch mark vs index |
| Index excludes thin venue | Single venue sets price | Best manipulation target |

---

## Funding-Rate Abuse on Perpetual Protocols

**When to use:** Target is a perp DEX (or a venue with periodic funding) and you want to test whether funding is manipulable or exploitable for profit — either by skewing the funding payment schedule or by harvesting skewed funding.

1. Determine funding mechanics: interval (8h typical), formula (premium index + clamp), and who sets the rate.
2. Read the on-chain rate and the components the contract uses (premium index, interest rate, clamp bounds).
3. Check whether the rate is computed from a manipulable spot pool rather than an index basket.
4. Compute the cost/benefit of skewing: funding paid per interval = `position_notional * rate`, and whether one attacker can move the rate enough to matter.
5. Test the harvest path: if funding is skewed, long/short the perp against the spot leg on a venue with opposite skew, and capture the differential.
6. Verify the protocol's own position sizing limits the exposure an attacker can build before the rate moves.

```bash
# Venue funding history (public)
curl -s "https://fapi.binance.com/fapi/v1/fundingRate?symbol=BTCUSDT&limit=50"; echo

# On-chain perp funding rate and clamp
cast call <PERP_CONTRACT> "fundingRate() (int256)"
cast call <PERP_CONTRACT> "fundingInterval() (uint256)"
cast call <PERP_CONTRACT> "clampInterestRate(int256) (int256)"
cast call <PERP_CONTRACT> "insuranceFund() (uint256)"
```

```python
# Harvest differential across venues with skewed funding
venue_a_rate, venue_b_rate = 0.00075, -0.00025   # per 8h, from fundingRate endpoints
notional = 50_000
interval_hours = 8
per_day = (venue_a_rate - venue_b_rate) * notional * (24 / interval_hours)
print("daily differential capture:", per_day)
```

5. Confirm the funding timestamp boundary — a position opened just before the settlement collects the rate; this is the execution window.
6. Report: rate source manipulability, clamp limits, min-cost manipulation size, and harvest profitability net of fees and gas.

---

## Leverage and Liquidation as an Attack Objective

**When to use:** Target protocol uses leverage, margin, or liquidations; you want to demonstrate forced liquidation of other users, or test the protocol's own liquidation routine.

1. Read margin parameters: max leverage, maintenance-margin requirement (MMR), liquidation fee, liquidation bonus.
2. Derive the liquidation price for representative positions with the helper above.
3. Determine the market move required to reach that price from the current mark — this is the attacker's cost.
4. Compute the liquidation bonus as the attacker's revenue: `bonus * liquidated_notional - manipulation_cost`.
5. Check liquidation eligibility in the contract (health factor, timestamp, staleness) and whether the protocol allows a liquidator to be the manipulator.
6. Execute the liquidation on a fork or testnet with a minimal-size position first, then with a target position.

```bash
cast call <LENDING_OR_PERP> "getHealthFactor(address,address) (uint256)"
cast call <LENDING_OR_PERP> "liquidationBonus() (uint256)"
cast call <LENDING_OR_PERP> "liquidationThreshold() (uint256)"
cast call <LENDING_OR_PERP> "getReserveFactor() (uint256)"
```

| Scenario | Attack cost | Attacker gain |
|---|---|---|
| 1% adverse move at 50x | ~$50 per $5,000 notional | −50% of margin; venue liquidates first |
| Move from $70,000 to $60,000 | liquidation well before that | full margin lost |
| Force another user's liquidation | manipulation cost | liquidation bonus |

7. The finding is the *manipulation cost vs. bonus* ratio; report it as "cost to liquidate $X = $Y, reward = $Z".

---

## Long/Short Squeeze Construction

**When to use:** Open interest is one-sided (crowded longs or shorts) and you need a directional price push to trigger a cascade.

1. Measure open interest skew and positioning ratio from venue public endpoints.
2. Identify the price level where concentrated liquidations sit (public liquidation heatmaps; or cluster `liquidationThreshold` reads across top holders).
3. Compute the size of a taker order needed to push the mark through that level, including market impact.
4. Confirm the venue's taker limits, slippage, and whether it throttles or bans large taker orders.
5. Execute a controlled push on a fork/testnet; escalate on mainnet only with written authorization.

```bash
curl -s "https://fapi.binance.com/futures/data/openInterestHist?symbol=BTCUSDT&period=5m&limit=30"; echo
curl -s "https://fapi.binance.com/fapi/v1/ticker/bookTicker?symbol=BTCUSDT"; echo
```

---

## Cross-Market Hedge Mismatch (Basis Risk as a Desync)

**When to use:** Protocol claims to hedge one exposure with an instrument tracking a different asset; the mismatch leaves residual exposure you can price.

1. Map the protocol's stated hedge target versus the instrument actually used (e.g., "stock portfolio hedged with a bitcoin future" hedges nothing).
2. Compute correlation and the offset ratio the protocol assumes.
3. Quantify residual loss in a stress move: `portfolio_loss - hedge_pnl`.
4. Look for a settlement path where the hedge pays out while the loss crystallizes elsewhere (vesting, claim, redemption window).
5. Report the exact hedge-ratio and correlation assumptions used by the protocol and the residual under a specified stress scenario.

---

## Options: Premium Extraction and Naked-Write Exposure

**When to use:** Protocol holds written options, sells "covered" options that are not actually covered, or mints options whose premium is mispriced relative to the underlying's volatility.

1. Confirm each option's writer collateral: is the writer's obligation fully collateralized at strike?
2. Compare the premium received against the worst-case payout for the writer (naked call: unbounded).
3. If the protocol sells a call and holds less than the underlying's forward notional, the write is effectively naked — model the loss at the price levels the protocol can reach.
4. Check exercise timing (European vs. American) and the settlement source; a settlement source that can be manipulated at expiry is a settlement-risk finding.
5. Look for early-exercise and fee/netting interactions that let a holder exit at a premium the writer must honor.

| Attribute | Futures | Options |
|---|---|---|
| Obligation | Binding on both sides | Right for buyer; obligation for writer |
| Upfront cost | Margin only | Premium paid by buyer |
| Buyer downside | Full notional (long) / unbounded (short) | Premium only (unless written against) |
| Writer downside | Full notional | Premium received, unless naked write |
| PnL driver | `expiry_price - contract_price` | Move beyond strike minus premium |

---

## Venue Rules, Fees, and Funding as Attack Budget

**When to use:** Before finalizing any economics, ensure the attack is profitable after the venue's real cost structure — many otherwise valid attacks are unprofitable after fees and funding.

1. Pull the venue's fee schedule and the protocol's own fee parameters.
2. Add funding for the holding period of the attack (position held across a funding boundary pays or receives the rate).
3. Add flashloan fees and gas at prevailing prices.
4. Produce a break-even table across price-move sizes.

```bash
curl -s "https://fapi.binance.com/fapi/v1/exchangeInfo"; echo
curl -s "https://fapi.binance.com/fapi/v1/fundingRate?symbol=BTCUSDT&limit=5"; echo
```

| Move size | Gross extraction | Fees + funding + gas | Net |
|---|---|---|---|
| 0.5% | X | Y | X − Y |
| 1.0% | X | Y | X − Y |
| 2.0% | X | Y | X − Y |

5. Reject any technique whose best-case net is negative; report it as uneconomic rather than as a vulnerability.

---

## Verification Checklist

- [ ] Price source used by the protocol confirmed on-chain (not from docs).
- [ ] Manipulation size expressed in token units, USD, and % of pool depth.
- [ ] Attack executed on fork/testnet before any mainnet attempt.
- [ ] Liquidation parameter reads (leverage, MMR, bonus) captured as block-pinned output.
- [ ] Funding rate and interval read from the contract, not only from the venue API.
- [ ] Every economics claim net of fees, funding, flashloan fee, and gas.
- [ ] Final report states preconditions: fork vs. mainnet, required capital, required role, and known limits.

---

## Defensive Findings to Report Alongside

| Observation | Why it matters |
|---|---|
| Price read from a single thin pool | One taker moves protocol valuation |
| Index built from few venues | Single-venue failure = protocol failure |
| Funding rate derived from manipulable spot | Rate can be weaponised for harvest or griefing |
| No minimum-collateral check on option writes | Writer can be liquidated by design |
| Liquidation uses spot, marking uses index | Self-inflicted liquidation rounds |
| Leverage limits enforced only off-chain | Client-side guardrail, bypassable |
