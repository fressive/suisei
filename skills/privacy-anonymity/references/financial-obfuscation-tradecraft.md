# Financial Obfuscation Tradecraft — Field Playbook

## Scope and rules of engagement

- Authorized testing only. This playbook covers **recognition, preservation, tracing and evidence joining**. It deliberately excludes laundering procedures, sanctions-evasion routes, false-identity acquisition and KYC-bypass tooling.
- Every collection action below must be logged with case ID, UTC timestamp, requester and source. Legal process (subpoena, SAR/STR referral, preservation letter) is a separate track from technical collection; do not imply the latter substitutes for the former.
- Attribution is an attribution problem, not a payment-brand problem: value is acquired, moved, converted, spent and delivered, and each boundary leaves a different observer's record.

## Map the end-to-end value graph

**When to use:** first pass on any crypto- or card-based fraud allegation; identifies which boundary to preserve next.

```
funding source -> acquisition -> transfer/layering -> conversion -> merchant/host -> delivery/use
|              |             |                    |             |
bank/account   P2P           blockchain          VASP/OTC    service + device
KYC
```

| Boundary | Typical artifact | Preserve from |
|---|---|---|
| Funding | account opening, KYC file, source-of-funds | bank/payment processor |
| Acquisition | P2P chat, escrow, wallet deposit | P2P platform, counterparties |
| Layering | tx ids, addresses, token contracts | chain nodes, own RPC/spokes |
| Conversion | off-ramp account, OTC chat, cash | VASP, OTC broker |
| Merchant/host | merchant account, order, SKU, device | PSP, merchant, gateway logs |
| Delivery | shipping, IP, camera, session | carrier, device, site logs |

Actions:
1. Draw the graph as nodes (person, device, address, account, merchant, facilitator) with edges labelled `value`/`non-value`.
2. Mark which edges are **observed** (documented) vs **inferred** (clustering).
3. Rank nodes by observer coverage — the reconvergence point (one device, one account, one merchant reused by separate personas) is the highest-value lead.

## Instrument-to-observer matrix

**When to use:** to decide which artifact actually proves identity for a given payment rail.

| Instrument | Hidden from merchant/public | Still visible to |
|---|---|---|
| Issuer virtual card / token | underlying card number | issuer, token provider, wallet, merchant account, delivery |
| Prepaid / gift value | sometimes legal name at ordinary purchase | retailer, activation/redemption service, cameras, device, delivery |
| Cash | public ledger, remote issuer | counterparties, cameras, withdrawal/serial controls, physical search |
| Bitcoin / new address | direct legal name | every chain observer, peers, acquisition and off-ramp services |
| CoinJoin / PayJoin | common-input heuristics | public tx, coordinator/peer metadata, later spending |
| Privacy coin | sender/receiver/amount (protocol-dependent) | acquisition/off-ramp, wallet endpoint, network observer, counterparty |
| Centralized mixer | deposit-to-withdraw link | mixer operator and logs, entry/exit sets, counterparties |
| Bridge / swap | continuity on one chain | both chains, bridge/swap service, timing/value, liquidity |
| OTC / P2P broker | exchange account (sometimes) | broker, comms, bank/cash movement, counterparties, devices |

## Preserve raw identifiers first

**When to use:** before any clustering, alerting, or reporting; rounded fiat values and screenshots are unusable in proceedings.

```bash
# Raw transaction payload, unmodified
mkdir -p evidence/tx
curl -s "https://blockstream.info/api/tx/$TXID" -o "evidence/tx/$TXID.json"
curl -s "https://blockstream.info/api/tx/$TXID/outspend" -o "evidence/tx/$TXID.outspend.json"

# EVM equivalent
curl -s "https://api.etherscan.io/api?module=proxy&action=eth_getTransactionByHash&txhash=$TXHASH&apikey=$ETHERSCAN_KEY" \
  -o "evidence/tx/$TXHASH.json"
```

Actions:
1. Store txid/txhash, block height, block time (UTC), full vin/vout set, and fee — not a screenshot.
2. Hash the file and record it in the evidence log:
   ```bash
   sha256sum evidence/tx/$TXID.json | tee -a evidence/chain-of-custody.log
   ```
3. Keep the funding source's raw deposit reference (card auth code, bank trace, VASP deposit id) alongside the chain id.

## Normalize assets, time and fees

**When to use:** before any value-based or time-window correlation across chains and services.

```bash
# Per-tx normalization into a flat table (BTC)
jq -r '
  .txid as $tx
  | (.status.block_time|todate) as $t
  | ([.vin[].prevout.value]|add) as $in
  | ([.vout[].value]|add) as $out
  | ($in - $out) as $fee
  | "\($t)\t\($tx)\t\($in)\t\($out)\t\($fee)\t\(.vout|length)"
' evidence/tx/*.json | tee -a evidence/normalized.tsv
```

| Field | Requirement |
|---|---|
| Chain / token contract | chain id + contract address, never ticker alone |
| Units | base units, plus converted value with rate source and timestamp |
| Time | block time (UTC) **and** service time zone; keep both |
| Fees | separate network fee from service fee |
| Rate source | exchange/provider + snapshot id, re-derivable later |
| Service boundary | deposit/withdrawal timestamp reported by the service |

## Address rotation and coin control

**When to use:** suspect claims "one address per payment, so no link"; test whether reuse, change, or consolidation still joins them.

Actions:
1. Enumerate all addresses associated with a target address (incoming and outgoing) and diff the sets against a second persona's set.
2. Apply coin-control reasoning: if spend selection deliberately avoids joining two compartments, look for **negative** evidence — an address that never spends outputs from another cluster.
3. Check post-rotation behavior: the rotated address is a lead, not a break. Trace the *first* payment each new address received and where it was funded from.
4. Record hypothesis level in the case file: `rotation confirmed`, `coin control likely`, `common control unproven`.

## Peel chains

**When to use:** an address repeatedly forwards a smaller amount and returns a near-total remainder to a fresh address.

```
100 -> payment 3 + change 97
97 -> payment 4 + change 93
93 -> payment 2 + change 91 -> ...
```

```bash
# Classify output pattern for one tx: peel / fan-out / consolidation
curl -s "https://blockstream.info/api/tx/$TXID" | jq -r '
  ([.vin[].prevout.value]|add) as $in
  | ([.vout[].value]|max) as $max
  | (.vout|length) as $n
  | "in=\($in) max_out=\($max) outs=\($n) peel_ratio=\($max/$in)"
'
```

```bash
# Walk one hop: follow the largest change output of a tx
curl -s "https://blockstream.info/api/tx/$TXID" | jq -r '
  [.vout[]] | sort_by(-.value) | .[0]
  | "\(.scriptpubkey_address)\t\(.value)\t\(.scriptpubkey_type)"
'
```

Actions:
1. Classify each transaction as peel, fan-out, fan-in, consolidation or pass-through using the ratios above.
2. Follow the largest output recursively to build the chain; record depth, per-hop amount delta, and cadence between hops.
3. Compare cadence against a known exchange hot-wallet profile — legitimate custodians also produce peel-like behaviour; require service/context evidence before asserting intent.
4. Cite the peel-chain analysis method used in DPRK-linked forfeiture actions when the pattern repeats across operators.

## Structuring, fan-out, fan-in and commingling

**When to use:** graph shape suggests control or review-avoidance.

| Shape | Reading | Confirm by |
|---|---|---|
| Fan-out | one source → many addresses | later fan-in to a collector; shared device/IP; service withdrawal |
| Fan-in | many sources → one collector | common control, one facilitator, shared off-ramp |
| Structuring | repeated sub-threshold transfers | denominations just below provider review limits; same counterparty |
| Commingling | illicit and unrelated funds share a wallet/pool | proportional claims are unsafe; track by service records, not ratios |

```bash
# Bitcoin: fan-in check — count distinct inputs to each output
jq -r '.vout[] | "\(.scriptpubkey_address)\t\(.value)"' evidence/tx/*.json \
  | awk -F'\t' '{c[$1]++} END {for (a in c) print c[a], a}' | sort -rn
```

Actions:
1. Count distinct inputs per output; flag outputs fed by many unrelated senders.
2. Flag same-denomination bursts to different addresses (possible structuring) and record the amounts.
3. Compute inter-entity value flow; test for circular transfers and immediate onward movement.
4. Test the benign explanation: exchanges, custodians, payroll and privacy protocols legitimately create fan-in/fan-out and co-spends.
5. For EVM, use token-transfer logs rather than native value only:
   ```bash
   cast call $TOKEN "balanceOf(address)(uint256)" $ADDR --rpc-url $RPC
   cast logs --from-block $FROM --to-block $TO --address $TOKEN "$TRANSFER_TOPIC" --rpc-url $RPC
   ```

## CoinJoin detection

**When to use:** a transaction has multiple inputs and multiple equal-value outputs, or inputs do not share ownership.

Actions:
1. Check for multiple equal-denomination outputs (denominator clustering) and for inputs with widely differing values.
2. Test the common-input assumption per output — do **not** declare all inputs co-owned; express uncertainty instead of forcing a cluster.
3. Assess the anonymity set: participant count, presence of unequal change, "toxic change", immediate consolidation, or crossing a known VASP address.
4. Check the post-mix behavior of each output — the spent output set is usually more identifying than the mix transaction itself.

## PayJoin detection

**When to use:** an ordinary payment where the payee's inputs appear in the same transaction (invalidates the common-input heuristic for that tx).

Actions:
1. Verify the payer's output count vs. the payee's contributed inputs; confirm the payee contribution is real (non-dust, wallet-signed).
2. Note that PayJoin is a **payment privacy protocol**, not bulk laundering: expect one payee per transaction, not pooled services.
3. Keep the payee identity as an anchor even though input-ownership heuristics fail; the transaction is not anonymous to the payee or provider.

## Centralized mixers and tumblers

**When to use:** value enters a service deposit address and leaves from a pooled reserve, often with fees and delays.

```bash
# Enumerate deposits to a known mixer deposit address set (BTC example)
for ADDR in $MIXER_DEPOSIT_ADDRS; do
  curl -s "https://blockstream.info/api/address/$ADDR/txs" \
    | jq -r --arg a "$ADDR" '.[] | "\(.status.block_time|todate)\t\($a)\t\(.txid)\t\(.vin[0].prevout.value // 0)"'
done | tee evidence/mixer-deposits.tsv
```

Actions:
1. Build the entry set (deposits) and exit set (withdrawals) with timestamps and values; compute the temporal and value window.
2. Pull the service's operator-side records where legally obtainable (server logs, admin accounts, deposit-to-withdraw mapping).
3. Cluster the service's own wallet set; operator wallets often consolidate fees and skim.
4. Report the operational facts (custody, control, money transmission, protocol access), not the label "decentralized" — legal exposure is jurisdiction-specific and fact-dependent (see ChipMixer, Samourai Wallet, Tornado Cash actions).

## Cross-chain hopping, swaps and bridges

**When to use:** value leaves chain A and reappears on chain B with no continuity visible in either ledger alone.

```
chain A deposit -> bridge/swap event -> chain B issuance/withdrawal
t0, amount A                                          t1, amount B - fees
```

Actions:
1. Record the chain A deposit tx and the chain B issuance tx; correlate by time window, unique amount, fee size and exchange rate.
2. Retrieve bridge/swap service deposit addresses and contract events for the pair in play:
   ```bash
   cast logs --from-block $FROM --to-block $TO --address $BRIDGE "$DEPOSIT_TOPIC" --rpc-url $RPC
   ```
3. Check the provider's own API/telemetry trail (wallet endpoints, IP, account) — every swap adds provider-side observability even as chain continuity breaks.
4. Watch liquidity and withdrawal-queue constraints: they narrow the plausible issuance set.
5. Log the pattern in the case file as a FATF-aligned virtual-asset red-flag indicator (chain hopping / mixer / P2P / anonymity-enhanced currency) **combined** with the surrounding suspicious context, not standalone.

## NFTs, gambling and merchant purchases

**When to use:** a sale narrative is asserted for a transfer whose value is laundered.

Actions:
1. Pull marketplace account data and detect wash trading: recurring buyer/seller pairs, price symmetry, instant resale, gas paid from unrelated wallets.
2. Trace creator royalty and mint-fee flows — they often reveal the controlling account even when the sale looks unrelated.
3. For gambling: request deposits/withdrawals, bet history, odds/play logs, and account KYC; treat deposit→withdraw as a conversion pair.
4. For goods: obtain order, device, shipping and resale records; a fee or loss is **not** proof that provenance disappeared.

## Privacy-preserving cryptocurrencies

**When to use:** ledger shows little; shift effort to endpoints, services, network metadata and counterparties.

| Protocol | On-chain visibility | Off-chain focus |
|---|---|---|
| Monero | one-time addresses, ring signatures, confidential amounts | wallet endpoint, RPC node, exchange deposit records |
| Zcash | shielded pools hide sender/receiver/amount; transparent and pool transitions stay public | wallet files, pool usage pattern, exchange intake |
| Bitcoin | transparent by default | CoinJoin/PayJoin/Lightning participation, change behaviour |

```bash
# Monero wallet RPC: enumerate inbound transfers (wallet-side evidence)
curl -s -u "$RPC_USER:$RPC_PASS" http://127.0.0.1:18082/get_transfers \
  -d '{"in":true,"out":true,"pool":"all"}' | jq '.transfer[] | {amount,address,txid,time,type}'

# Zcash shielded pool history (light wallet)
zcash-cli -lightwallet -sapling-height 1 listreceivedbyaddress
```

Actions:
1. Never infer criminality from protocol choice alone; record it as a risk factor requiring corroboration.
2. Request wallet-side material (sync logs, node addresses, keys) where authorised — the ring/CT hides on-chain, not on the device.
3. Prioritise the off-ramp: the first conversion to a transparent asset or fiat is where the acquisition trail appears.

## Cards, prepaid value, nominees and mules

**When to use:** payment attribution is claimed to be broken by card issuance or an intermediary account.

Actions:
1. Virtual / disposable cards: issuer retains the mapping to customer, funding account, device, IP and transaction; billing descriptor, merchant account, shipping address and browser fingerprint stay linkable. No-name marketing ≠ anonymous settlement.
2. Prepaid/gift value: treat the code as a numbered object — build the event chain of purchase, activation, balance query and redemption. Flag bulk purchases, repeated denominations just below controls, distant-but-rapid redemption, one device querying many balances, many cards converging on one merchant account.
3. Nominees/mules: the account holder is a **node requiring role determination**, not the presumed controller. Investigate shared devices/IPs, beneficiary reuse, geolocation contradictions, velocity inconsistent with account history, circular transfers, unrelated senders converging, immediate onward movement.
4. Shell merchants: pull incorporation, tax, banking, director, invoice, hosting and shipment records.

```bash
# Correlate beneficiary reuse across mule accounts (case-exported CSV)
awk -F',' 'NR>1 {print $4"\t"$6}' mule_accounts.csv | sort | uniq -c | sort -rn | head -50
```

## DPRK multi-layer case model

**When to use:** structuring matches a state-linked operational pattern; expect a composed process rather than one trick.

- Workers use fictitious or stolen identity material and VPNs to obtain remote employment; employers pay crypto, including stablecoins.
- Funds move in smaller amounts, cross chains or tokens, buy NFTs, or are commingled; other stolen funds enter mixers.
- OTC traders and front companies convert value into fiat payments or goods.
- Repeated facilitators, accounts and blockchain paths allow investigators to reconnect layers.

Actions:
1. Treat Blender.io (Blender) processing of Axie Infinity/Ronin proceeds and the FBI's published address list for the TraderTraitor/Bybit thefts as leads, not as a closed case.
2. Screen candidate addresses against published designation lists and screen service deposit addresses for known-mixer or known-theft overlap:
   ```bash
   curl -s "$SANCTIONS_LIST_URL" | grep -iF "$ADDR" && echo "candidate-hit $ADDR"
   ```
3. Trace repeated facilitators across personas — the same broker, VASP account, merchant or device is the reconvergence point.

## Detection workflow

**When to use:** standard order of operations for a crypto-linked fraud investigation.

1. **Preserve** raw transaction ids, vin/vout, service records, KYC files, device logs. Never rely on screenshots or rounded fiat.
2. **Normalize** assets and time: chain, token contract, units, block time, service time zone, fees, exchange-rate source.
3. **Label confidence** per assertion: service-published address > deterministic contract event > clustering heuristic > external intelligence.
4. **Trace both directions**: funding origin and immediate dispersal; reconvergence; bridge exits; service deposits; spend and delivery.
5. **Join off-chain**: account KYC, device, IP, support tickets, API keys, bank/payment, shipping, communications.
6. **Test alternative explanations**: custodians, payroll, exchanges and privacy protocols produce fan-in/fan-out and co-spends without common beneficial ownership.
7. **Monitor, do not prematurely close**: a dormant output may become attributable when it later reaches a service.
8. **Legal track**: apply current sanctions/AML obligations with counsel; rules and designations change, and historical association is not a substitute for current analysis.

## Safe red-team procurement model

**When to use:** the exercise requires the target SOC not to recognize the hosting payment while the engagement controller retains accountability.

- Use an engagement-specific organization card or a documented corporate wallet; keep billing, tax and provider records accurate.
- Separate the operator from procurement duties and limit access to the attribution map.
- Never use a mule, false identity, stolen card, sanctions workaround or unlicensed exchanger.
- Record asset, amount, owner, service, date, refund path and teardown evidence.
- Disclose relevant payment/provider indicators to the controller after the exercise.

This produces blindness to the exercise participant, not blindness to law, provider or governance.

## Prohibited techniques

**When to use:** to keep the engagement inside legal and ethical bounds.

- No laundering, structuring-threshold targeting, sanctions-evasion or KYC-bypass procedures.
- No acquisition of false identity, stolen payment instruments, or mule recruitment.
- No unlicensed exchange or OTC services for engagement funding.
- Obfuscation techniques in this playbook are for **detection and evidence strengthening**; if an exercise requires simulating an evasive actor, the controller must authorise the specific technique, the funding source and the teardown in writing before execution.
