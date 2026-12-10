# Privacy-Preserving Payment Protocols — Operational Field Playbook

Operational scope: assessment of payment flows, wallet/node infrastructure, merchant integrations, and boundary observers. These protocols change *which party sees which field*; they do not remove acquisition, device, network, delivery, accounting, sanctions, or endpoint records.

**Preconditions / legal gate (applies to every technique below)**

- Assessment engagement is authorized; funds and counterparties are lawful.
- Privacy protocols must not be used to defeat required identification, sanctions screening, tax, source-of-funds, or transaction-reporting duties.
- Do not operate an exchange, mint, gateway, or transmission service without checking licensing, custody, AML, and consumer-protection obligations.
- All commands below are run read-only or against testnet/lab assets unless stated otherwise. Confirm the exact flag set with `<cmd> --help` against the installed version before executing.

## Technique Comparison Matrix

| Protocol | Field hidden | Field still visible | Observing party | Availability precondition | Maturity |
|---|---|---|---|---|---|
| Bitcoin Silent Payments (BIP 352) | Reusable receiver code → one-time outputs | Amount, timing, sender graph, later co-spend | Wallet/index server sees scan requests | Receiver wallet supports BIP 352 | Spec complete; wallet-dependent |
| Zcash fully shielded (Orchard) | Sender, receiver, amount | IP/timing to wallet servers, boundaries | Wallet backend, network, off-ramp | Wallet defaults to shielded | Deployed; wallet/exchange-dependent |
| GNU Taler | Payer identity from merchant | Withdrawal, order, delivery | Exchange/bank (funding), merchant (order) | Compatible regional exchange + merchant | Geographically limited deployments |
| Federated Chaumian e-cash | Note ↔ transfer link inside federation | Deposits, withdrawals, gateway events | Guardian quorum, gateways | Federation quorum + compatible wallet | Emerging community deployments |
| Lightning BOLT 12 / route blinding | Receiver clear identity in route | Endpoints, first/last hop, funding chain | Endpoints, hops, channel graph, wallet service | Both wallets share current BOLT 12 features | Wallet-dependent |
| Virtual card / token | Reusable PAN at merchant | Payer and transaction at issuer | Issuer, network | Issuer tokenization support | Mature, widely available |

## Technique: Bitcoin Silent Payments (BIP 352)

**When to use:** Target is a receiver who reuses one address across many senders, and you need to demonstrate that address reuse is the observable leak while the one-time outputs remain unlinkable to outsiders.

**Preconditions:** Sender and receiver wallets both implement BIP 352; receiver wallet supports BIP 352 labels; wallet seed and descriptor/key material backed up per vendor documentation; full node or trusted indexer available for discovery testing.

**Receiver actions**

1. Confirm wallet support and version before anything else.

```bash
bitcoin-cli -chain=mainnet getwalletinfo | jq '{name,descriptors,private_keys,hdseedid}'
bitcoin-cli -chain=mainnet listwallets
```

2. Back up seed and Silent Payment key material with the wallet's documented method. Test discovery on a small amount before publishing the code.

3. Create separate labels per campaign, invoice, or counterparty (labels are local metadata only, never published).

4. Publish the static payment code over an authenticated channel. Treat it as a reusable secret: an impostor can substitute their own code, so verify the fingerprint out of band.

5. Scan locally via full node when practical; a third-party indexer can leak request timing and filtering even without spending capability.

```bash
bitcoin-cli -chain=mainnet scanblocks 800000 <stopblockhash> 'rawtx' 'txid,vout,scriptPubKey,amount'
bitcoin-cli -chain=mainnet getreceivedbyaddress <sp_address> 0
```

6. Label discovered UTXOs and apply normal coin-control rules — spending or consolidating them can expose ownership relations.

7. Prove recovery: restore from backup and confirm payments are discovered without relying on an unbacked-up external index.

**Sender actions**

1. Verify the wallet supports the target address version, then authenticate the receiver's long static code.

2. Let the wallet construct the output — never truncate, re-encode, or hand-edit the code.

3. Review selected inputs; sender inputs remain on the public graph.

4. Use wallet-supported fee bumping / PSBT handling. BIP 352 requires output re-derivation when inputs change; some signing modes are unsafe.

5. Retain an encrypted receipt or proof for dispute and accounting use.

**Observables for detection**

| Signal | Why it matters |
|---|---|
| Repeated one-time Taproot outputs derived from one code | Leak only if the code is published on a public channel |
| Wallet RPC traffic to a single indexer for repeated scans | Timing/filter metadata leaks to the indexer |
| Coin control that consolidates SP outputs with others | Ownership link becomes visible |
| Missing wallet support for the address version | Transaction fails or degrades to a linked path |

## Technique: Zcash Fully Shielded Payments

**When to use:** Target hides amount or counterparty from the public chain, and you need to show which path (shielded vs transparent) the wallet actually took.

**Preconditions:** Wallet with current Orchard support and shielded-by-default behavior; verified download; seed backed up and tested; lawful acquisition of ZEC with basis recorded; recipient wallet/exchange shielded-capable.

**Actions**

1. Verify wallet and network behavior.

```bash
zcash-cli getinfo | jq '{version,chain}'
zcash-cli listaccounts
```

2. Obtain ZEC lawfully and record basis/source; the exchange still sees acquisition and withdrawal.

3. Receive to a Unified Address supported by the wallet, then confirm the transaction actually landed in a shielded pool — do not infer shielding from the address's first character.

```bash
zcash-cli z_listreceivedbyaddress "<ua_address>" 0
zcash-cli z_getbalance
zcash-cli z_getoperationstatus "<opid>"
```

4. Prefer shielded→shielded transfers. Transparent→shielded and shielded→transparent crossings expose public values/timing and permit amount correlation; spending to a non-Orchard address reveals the transaction value.

5. Avoid distinctive exact-amount round trips and immediate boundary crossings (privacy hygiene only — do not use it to obscure ownership or reporting).

6. Use the wallet's supported network-privacy path; shielded cryptography does not hide IP/timing from wallet servers or peers.

7. Use viewing keys only for deliberate audit/disclosure after understanding their exact scope; keep internal compliance records separately.

8. Confirm recipient support before sending — a forced transparent receiver changes the privacy property entirely.

**Observables for detection**

| Signal | Why it matters |
|---|---|
| Transparent address output appearing in wallet UX | Effective privacy = none |
| Shielded→transparent withdrawal followed by exchange deposit | Boundary correlation of amount and timing |
| Wallet RPC to a hosted backend | IP/timing visible to backend, not to the chain |
| View key shared as general-purpose key | Over-broad disclosure surface |

## Technique: GNU Taler — Anonymous Payer, Accountable Merchant

**When to use:** Target wants the merchant to be unable to learn the payer identity while the merchant remains accountable; use where a compatible regional exchange and merchant exist.

**Preconditions:** Operating Taler exchange and merchant in the same currency/jurisdiction; official wallet installed and source verified; bank/exchange funding path with truthful KYC data; wallet backup treated as bearer cash.

**Actions**

1. Identify the exchange and merchant; read current terms, fees, KYC, and privacy notices before transacting.

2. Install the official wallet and verify the source hash.

```bash
taler-wallet --version
taler-exchange --help
taler-exchange withdraw --help
```

3. Withdraw value via the supported bank/exchange flow using truthful information; the funding institution may know the withdrawal even though the blind signature breaks the direct coin↔withdrawal link.

4. Review the merchant contract inside the wallet: merchant identity, item/summary, amount, fees, refund and delivery terms.

5. Pay and preserve receipt data needed for refund, warranty, accounting, and tax.

6. Do not reuse optional merchant session/account identifiers when merchant unlinkability is required.

7. Keep wallet, network, and delivery metadata in the threat model — Taler's payment cryptography does not hide a shipping address or a compromised endpoint.

**Observables for detection**

| Signal | Why it matters |
|---|---|
| Merchant-bound payment plus account login identifier | Payer linkability restored |
| Exchange withdrawal immediately followed by merchant payment | Timing correlation defeats blindness |
| Wallet backup stored unencrypted on shared storage | Bearer-asset loss |
| Merchant operator running its own exchange | Regulated payment-service exposure |

## Technique: Federated Chaumian e-cash (Fedimint-style)

**When to use:** Target needs payer↔payee separation inside a group of participants, and you need to map trust in the guardian quorum. Treat as custodial bearer value.

**Preconditions:** Federation quorum reachable and healthy; guardians identified with jurisdiction and accounting; compatible wallet installed; backup scheme understood; small loss-tolerant amount only.

**Actions**

1. Treat as custodial bearer value — a sufficient quorum controls reserves; federation failure, dishonest guardians, software bugs, or lost client state cause loss.

2. Verify the federation invite over an authenticated channel; record guardian identities, quorum size, jurisdiction, fees, recovery, and shutdown policy.

3. Install a maintained compatible wallet and verify it before depositing.

```bash
fedimint-cli version
fedimint-cli --url ws://<gateway> list-msets
fedimint-cli --url ws://<gateway> mint-info
```

4. Deposit lawfully acquired Bitcoin through the documented path; record the peg-in and assume its timing/amount is known at the boundary.

5. Inside the federation, use fresh payment requests and avoid attaching account, chat, or delivery identifiers that recreate the link the blind signature removed.

6. For Lightning payments, treat the gateway as an additional observer of invoices and boundary timing.

```bash
fedimint-cli --url ws://<gateway> receive
fedimint-cli --url ws://<gateway> pay --invoice <invoice>
```

7. Redeem/withdraw per policy, expecting a distinctive amount plus immediate timing to correlate with a deposit or external payment.

8. Keep tax/source/authorization records privately; do not ask guardians or gateways to misstate activity.

**Observables for detection**

| Signal | Why it matters |
|---|---|
| Guardians co-located / single-jurisdiction quorum | Centralized custody despite "federated" label |
| Deposit→withdraw with identical amount | Direct boundary correlation |
| Client state lost without federation recovery path | Total value loss |
| Chat/account ID appended to payment request | Unlinkability defeated by metadata |

## Technique: Lightning BOLT 12 Offers and Route Blinding

**When to use:** Target wants a reusable payment request without publishing a stable on-chain address, and receiver node identity to stay off the route.

**Preconditions:** Sender and receiver wallets support the *same* current BOLT 12 feature set; offer authenticated out of band; no inference from generic "Lightning" branding.

**Actions**

1. Confirm feature parity, not just protocol family.

```bash
lncli --network=bitcoin getinfo | jq '{version,features}'
lncli --network=bitcoin listinvoices
lncli --network=bitcoin listpeers
```

2. Authenticate the offer out of band; verify amount, issuer/description, and recurrence rules.

3. Use a fresh invoice/payment context generated from the offer.

4. Keep node aliases, public contact info, and stable endpoints minimal.

5. Assume sender/receiver, first/last hop, wallet service, channel graph, and on-chain funding/closure still disclose parts of the relationship.

**Observables for detection**

| Signal | Why it matters |
|---|---|
| Stable alias reused across offers | Receiver linkability |
| First/last hop equals payer or receiver | Blinding defeated at the edge |
| Wallet service proxying all payments | Central observer |
| On-chain funding/closure linked to channel | Channel graph linkage |

## Technique: Virtual Card / Tokenized Credential

**When to use:** Target is a merchant that must not hold a reusable PAN; you need to verify the merchant receives only a constrained credential and that the issuer still retains payer identity.

**Preconditions:** Issuer supports network tokenization or single-use virtual credentials; merchant integration accepts token form factors; merchant-side storage inspected for PAN fallback.

**Actions**

1. Confirm tokenization is issuer-side, not merchant-side card-number substitution.

```bash
curl -sS -X POST "https://api.issuer.example/tokenize" \
  -H 'Content-Type: application/json' \
  -d '{"pan":"<test-pan>","cvv":"<test-cvv>","exp":"<mm/yy>"}' | jq
```

2. Verify the returned credential is bound to a device/wallet and non-reusable across merchants.

3. Inspect merchant storage and logs for PAN leakage after tokenization.

```bash
rg -n --no-heading -i '\b[0-9]{13,19}\b' ./merchant-logs ./merchant-db-dump 2>/dev/null
```

4. Establish that the issuer/network retain payer and transaction data — this is by design, not a defect.
5. Test decline, replay, and refund paths for merchant-side token handling errors.

**Observables for detection**

| Signal | Why it matters |
|---|---|
| PAN present in merchant logs/DB | Tokenization failed or bypassed |
| Token accepted at a second merchant | Credential not merchant-bound |
| Issuer API call lacking a merchant-bound token | PAN transmitted directly |
| Replayable token | No effective constraint on reuse |

## Technique: Auditability Without Public Disclosure

**When to use:** Every engagement where the client must prove ownership, basis, or authorization without publishing an identity graph on-chain.

**Actions**

1. Keep labels, invoices, authorizations, cost basis, and ownership mapping encrypted outside the protocol.

2. Separate a view/audit key from a spending key where the protocol provides one; test the exact disclosure scope on a sample wallet before distributing.

3. Give auditors the minimum scoped proof, never a seed or unrestricted spending credential.

4. Record at transaction time: software version, protocol/pool, transaction ID or proof, counterparty purpose, and exchange-rate source.

5. Define retention and deletion; do not accumulate a permanent unencrypted identity graph.

**Record schema**

| Field | Example source |
|---|---|
| Client software version | Wallet build string / `getinfo` output |
| Protocol & pool | `shielded`/`transparent`, `orchard`, `sp` |
| Tx reference | Txid or protocol proof (BIP 352 proof / viewing key) |
| Counterparty purpose | Engagement case note ID |
| Rate & basis | Acquisition invoice + rate at transaction time |

## Pre-Flight Selection Checklist

| Check | Pass condition |
|---|---|
| Hidden field named precisely | Observer + field pair written down before testing |
| Support verified as of transaction date | Version/feature evidence captured |
| Link inventory complete | Acquisition, network, node/RPC, counterparty, delivery, later-spend |
| Custody/recovery risk accepted | Seed, quorum, issuer, refund paths tested |
| Liquidity/exit path known | On/off-ramp for the asset identified and legal |
| Mandatory records intact | Identity, tax, sanctions, source records accurate |
| End-to-end test passed | Small-amount test including recovery and audit proof |

## Deployment Ordering

1. Establish the observability baseline on the target before adopting any privacy protocol — otherwise there is nothing to measure.
2. Run the smallest-value end-to-end test, including recovery, before scaling.
3. Capture boundary events (deposit, withdrawal, off-ramp, gateway hop) separately from shielded/on-chain observables; boundary events are where correlation succeeds.
4. Re-run the link inventory after the first real transaction; effective privacy is bounded by the weakest boundary, not by the protocol's headline property.
