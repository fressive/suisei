# Anonymous Payment Field Playbook

Scope: lawful funds, truthful accounts, authorized procurement only. "Anonymous" is always relative to a named observer — merchant, issuer, mint, exchange, analyst, network, employer, and physical observer each see different facts. Abuse families (mixers, structuring, nominees, refund loops) appear only as synthetic detection exercises with no operational steps.

## Coverage and observer map

| Family | Observer that still sees you | Primary control |
|---|---|---|
| Cash, money order, COD | recipient, cameras, issuer, courier | lawful limits, reporting rules |
| Prepaid / gift / voucher | issuer, seller, device, redemption service | low balance, one compartment |
| Virtual / tokenized card | issuer, wallet platform, device/IP | merchant-scoped, revocable token |
| Payment app / bank rail | platform, bank, PISP | separate account, MFA, minimal memo |
| Bitcoin hygiene / Silent Payments | public graph, node, index server | coin control, own node, no merge |
| PayJoin / CoinJoin | coordinator, peers, network | legal review, no later consolidation |
| Lightning / BOLT 12 | endpoints, hops, channel graph | self-custody, private channels |
| Monero / Zcash / MWEB / Liquid | acquisition, endpoint, exchange | local node, fresh receive identities |
| ZK apps / stealth addresses | RPC, relayer, public inputs | audited app, small test, no personal gas edge |
| Cashu / Fedimint / Taler | mint, federation, exchange | small balance, trusted operator |
| Stablecoin / bridge / DEX | chain, issuer, bridge, liquidity | treat as identified payment |
| Reusable codes | code publisher, notifier, chain | verify both-end support, no consolidation |

## Cash, money orders and cash on delivery

**When to use:** Remote card/bank exposure is unacceptable but face-to-face settlement is possible.
**Requires:** Cash is legal tender and accepted; issuer KYC/ID and amount/reporting rules checked; payee accepts the instrument.

1. Confirm reporting thresholds and any restriction on the use case before withdrawing.
2. Acquire lawfully, keep private accounting (never falsify purpose), and request only the receipt required.
3. Do not attach loyalty/account identifiers to the purchase; skip shipping/account data the purchase does not need.
4. For a money order, complete payee and amount immediately, keep the serial and receipt, use tracked delivery scaled to value.
5. Reconcile redemption or refund against your own record.

**Detection (defender side):** till/receipt/inventory reconciliation, camera and access logs, duplicate instrument serials, redemption geography inconsistent with purchase, repeated just-below-threshold amounts.

## Prepaid, gift and voucher value

**When to use:** You need to separate redemption from a primary card and cap loss at a fixed balance.
**Requires:** Open-loop prepaid cards need issuer geography/KYC support; closed-loop gift cards need an authorized seller and a compatible redeemer.

1. Verify issuer identity, fees, KYC level, geography, online/recurring support, and refund path before purchase.
2. Buy through an authorized seller; register truthful data only where the issuer requires it.
3. Load a single compartment's worth; never structure loads or fabricate residency.
4. Redeem from a separate legitimate merchant account context; keep the receipt until acceptance.
5. Never buy codes in response to unsolicited "tax", "support", or "ransom" demands.
6. Close or dispose of the instrument per issuer terms once refunds and retention windows expire.

**Detection (defender side):** join seller/activation, funding, device/IP, merchant authorization and balance-check records; code issuance vs redemption timing; one device checking many balances; bulk or threshold-pattern purchases.

## Crypto-funded card and gift-code brokers

**When to use:** A legitimate merchant does not accept crypto but the treasury must settle on-chain.
**Requires:** A real legal entity, a regulated card issuer or gift-code program, KYC acceptance, and a documented refund policy. This is never anonymous to the broker.

1. Verify entity, issuer, supported jurisdiction, fees, refund terms; reject any broker advertising identity fraud, sanctions bypass, or "untraceable" cash-out.
2. Fund only with lawful, documented assets; keep the on-chain transaction ID as the basis record.
3. Test with the smallest denomination; check network/merchant restrictions before buying.
4. Preserve both the blockchain transaction and the broker receipt for accounting.
5. Expect the broker to link chain deposit to issued card and redemption — the merchant sees ordinary card value, not anonymity.

**Detection (defender side):** correlate broker deposit addresses with unique amount/time, broker account/device, then issued-card authorization or gift-code redemption.

## Tokenized, virtual and merchant-locked cards

**When to use:** You must stop a reusable PAN from reaching the merchant, and you need revocable, merchant-scoped spend.
**Requires:** Issuer must support merchant-locked cards; wallet must support device-bound network tokens.

1. Use the issuer's official feature only; create one card/token per merchant or engagement.
2. Set the smallest useful limit and shortest sensible expiry; use accurate billing address where required.
3. Verify the statement descriptor and refund/recurring behaviour before relying on the card.
4. Enrol a legitimate card in the official wallet; verify device token and last digits at purchase.
5. Disable unnecessary location/analytics where supported; remove lost devices or tokens immediately.
6. Freeze or delete after final settlement, retaining audit evidence.

**Detection (defender side):** issuer token-to-account mapping, merchant authorization, device and delivery; defender alerts on merchant-specific reuse, velocity, account takeover.

## Payment apps, marketplace wallets and bank rails

**When to use:** You need convenience and dispute handling, accepting that the platform knows both parties.
**Requires:** Terms permitting a separate account; bank/PSP rails only where accountability is acceptable.

1. Read identity, privacy, retention and buyer-protection terms; minimize optional profile/contact sync.
2. Use a separate truthful account only where terms allow; enable MFA and transaction alerts.
3. Verify the recipient and the visibility of memos/profiles before sending.
4. For bank/ACH/wire: verify beneficiary independently, minimize optional memo data, use a bank virtual account/reference where offered, retain the invoice.
5. Export records and close unused links after settlement.

```bash
# independent beneficiary verification (out-of-band, per vendor policy)
curl -s https://vendor.example/api/beneficiary/verify \
  -H "Authorization: Bearer $ORG_API_TOKEN" | jq '.verified, .account_suffix'
```

**Detection (defender side):** provider account, device/IP, contact graph, funding/withdrawal, memo and merchant records. An alias is pseudonymity from a counterparty, not anonymity from the platform.

## Compartment architecture, delegated and red-team procurement

**When to use:** Unrelated merchants must not trivially join activity; or a purchase must be invisible to the SOC while remaining attributable internally.
**Requires:** Provider must permit multiple accounts/subaccounts; recovery identifiers must not be reused across compartments.

1. Define one compartment purpose; create only terms-compliant aliases/subaccounts.
2. Issue a merchant-specific token/card; disable cross-account contact and personalization.
3. Keep the controller ledger encrypted, access-controlled, and separate from the field node.
4. For delegated or red-team procurement: allocate an engagement card/wallet/budget, separate purchaser from operator, record asset/amount/service/purpose/kill-date.
5. Never use a false identity, a mule, or stolen funds; retire identifiers after refund and retention windows close.

```bash
# controller-only mapping (1Password CLI; keep off field devices)
op read "op://suisei/engagement-2025-Q3/payment-method" --fields=label,pan
```

**Detection (defender side):** providers join recovery, device, funding and IP; merchants join delivery, browser and account behaviour. Distinguish legitimate compartmentation from synthetic identity fraud.

## Bitcoin address hygiene and coin control

**When to use:** You need a public ledger without address reuse or accidental merging of unrelated engagements.
**Requires:** A maintained full node or wallet; a seed backup you have tested; legal source of funds.

1. Use a new address per invoice; label source and purpose locally.
2. Use coin control to avoid merging contexts; never consolidate unrelated UTXOs.
3. Prefer a local node or a privacy-aware connection; disable public address lookups where supported.
4. Preview change and fees before signing; retain lawful accounting records.
5. Back up and test seed recovery before the first funded transaction.

```bash
bitcoin-cli -named getnewaddress "engagement/invoice-01" bech32
bitcoin-cli -named listunspent 1 9999999 '["engagement/*"]'
bitcoin-cli -named walletcreatefundedpsbt '[]' \
  '{"add_input":{"txid":"<txid>","vout":0},"fee_rate":2}'
```

**Detection (defender side):** address graph, common-input and change heuristics with uncertainty, exact amount/time, consolidation, service deposits, node/RPC broadcast timing.

## Bitcoin Silent Payments (BIP 352)

**When to use:** You need a reusable public payment code with receiver unlinkability and no interactive address request.
**Requires:** Sender and receiver wallets must both support BIP 352; receiver must scan (own node preferred).

1. Select a current BIP 352 wallet; back up and test the descriptor and scanning recovery.
2. Generate a labelled static code and authenticate it out of band.
3. Send a small test; have the receiver scan through their own node.
4. Keep received outputs in separate coin-control groups; do not merge.

```bash
# implementation-specific CLI surface (BIP 352 has no standardised tool)
<silent-payments-wallet> pay --code <bip352-code> --amount 0.001
<silent-payments-wallet> scan --offline
```

**Detection (defender side):** not identifiable from output alone by design; analysts use sender inputs, amount/time, later spending, wallet, network and index-server records.

## PayJoin and CoinJoin

**When to use:** You need to weaken common-ownership heuristics on a payment (PayJoin) or create a larger ambiguity set (CoinJoin).
**Requires:** PayJoin — both wallets support the same BIP 78 version and the receiver runs an endpoint. CoinJoin — a maintained coordinator/wallet is legally available in your jurisdiction and holds only lawful UTXOs.

1. PayJoin: start from the wallet's PayJoin-enabled payment URI, inspect final amount and fee, sign only the inputs you expect.
2. PayJoin: verify broadcast and receipt; record the fallback path if negotiation fails.
3. CoinJoin: understand denomination, fee and coordinator model before sending.
4. CoinJoin: label change and mixed outputs separately and never consolidate them.
5. Route network traffic as the software officially supports; preserve accounting.

```bash
payjoin --bip21 <payjoin-uri> --send
# CoinJoin (JoinMarket user-dir style)
joinmarket.py --wallet=wallet.jmdat --auth=JM_GUI_AUTH
jmwallet.bitcoincore mixdepth 0 0.01
```

**Detection (defender side):** do not force common-input clustering on PayJoin transactions; use wallet/network and later-spend evidence. For CoinJoin, compute the possible mapping set, then watch change, consolidation, service boundaries and coordinator logs.

## Lightning Network and BOLT 12

**When to use:** You need fast off-chain settlement and want the receiver's node/path hidden from the payer.
**Requires:** Self-custodial node (LND/CLN/Core Lightning) or a custodial wallet — decide explicitly; BOLT 12 needs matching wallet and offer support.

1. Verify seed, channel and node recovery before accepting funds.
2. Pay an invoice for the exact amount; never reuse a published invoice.
3. For BOLT 12, authenticate the offer, request a fresh invoice, and review amount, issuer and recurrence.
4. Prefer private channels or blinded routes only after reading the tradeoffs; protect node IP with supported Tor where needed.
5. Keep channel and payment accounting; back up channel state separately from the seed.

```bash
lncli addinvoice --amt 1000 --memo "engagement-2025-Q3"
lncli payinvoice <bolt11-invoice>
lncli fetchinvoice <bolt12-offer>
lncli listchannels
```

**Detection (defender side):** node/LSP/custodian logs, channel graph, probes, payment timing and failure patterns, on-chain funding and closure. No public transaction does not mean no records.

## Monero

**When to use:** You need protocol-level sender, receiver and amount confidentiality by default.
**Requires:** Official maintained wallet and daemon; lawful acquisition with documented basis; Tor/I2P or local node for remote queries.

1. Install and verify the wallet; back up and test the seed.
2. Use a local node, or a documented remote node reached over Tor/I2P.
3. Use a fresh subaddress per payer or invoice; label contexts locally.
4. Disclose transaction proof or view access only deliberately, to a named auditor.
5. Expect acquisition, off-ramp, endpoint and network records to remain.

```bash
monero-cli --daemon --detach --data-dir /srv/monero --non-interactive
monero-wallet-cli --wallet-file /srv/monero/wallet --password-file /root/.monero_pw
```

**Detection (defender side):** focus on exchange, merchant, device, network and seized-wallet evidence. Protocol use alone is not suspicious; the chain deliberately exposes less.

## Zcash Orchard and Litecoin MWEB

**When to use:** You need shielded on-chain transfer (Zcash) or confidential amounts with a different address model (MWEB).
**Requires:** Zcash — a maintained shielded-by-default Orchard wallet. MWEB — wallet with explicit MWEB support and a compatible counterparty.

1. Verify and back up the wallet; test with a small amount.
2. Zcash: receive to a Unified Address and confirm the pool is shielded; prefer shielded-to-shielded.
3. MWEB: peg in and confirm the balance domain; transact only with a compatible receiver.
4. Avoid an immediate distinctive peg-out or transparent-pool spend.
5. Exercise a scoped viewing-key disclosure on a small wallet before any audit.

```bash
zcash-cli listaddresses
zcash-cli getwalletinfo
# MWEB wallet (no stable CLI; verify pool via wallet UI/API)
```

**Detection (defender side):** transparent boundary timing/value, exchange and wallet records, network metadata, lawful viewing keys. Do not assume a Unified Address payment was shielded.

## Liquid confidential transactions

**When to use:** You need confidential amounts and asset types by default on a fast sidechain.
**Requires:** A maintained Liquid wallet; a peg-in source you control; testnet or a small lawful amount.

1. Verify the wallet's backup model; separate spend seed from blinding/view data.
2. Receive to a confidential address and confirm the wallet marks the output blinded.
3. Send a test confidential transaction; inspect which explorer fields stay public.
4. Export only the scoped blinding proof needed for audit.
5. Document peg and exchange boundaries; reconcile funds.

```bash
elements-cli getwalletinfo
elements-cli getnewaddress p2sh-segwit
elements-cli confidentialbalance
```

**Detection (defender side):** visible graph, fee and time; peg/exchange records; network metadata; later unblinding evidence. Never infer hidden amount or asset type.

## Ethereum ZK applications and ERC-5564 stealth addresses

**When to use:** You need selective disclosure of a statement (ZK app) or a fresh receiver address per payment (stealth address).
**Requires:** Audited, maintained application or stealth implementation; RPC path you trust; small test value; gas sponsorship handled without a personal funding edge where the protocol allows.

1. Define exactly which field the proof hides; inspect public inputs, events, deposit/withdraw rules.
2. For stealth addresses: generate separate viewing and spending material; authenticate the meta-address.
3. Send a low-value test; scan and derive the stealth account with the viewing key.
4. Check which explorer/RPC fields remain visible; keep gas sponsorship separate.
5. Preserve compliance records; never claim a ZK proof hides a field declared public.

```bash
cast logs --address <announcement-registry> --from-block latest
curl -s -X POST "$RPC" -H 'content-type: application/json' \
  --data '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}'
```

**Detection (defender side):** contract events, announcement caller, token/amount/timing, gas sponsor, RPC/bundler/session telemetry, frontend analytics, eventual exchange or merchant boundary.

## Bitcoin reusable payment codes (BIP 47 / BIP 351)

**When to use:** You want one published identifier that yields a distinct deposit address per payment.
**Requires:** Both wallets must support the exact same specification and version; low-value test wallet for recovery testing.

1. Back up and test recovery on a low-value wallet.
2. Authenticate the recipient's payment code out of band.
3. Send a small test and confirm a fresh derived address was used.
4. Label the relationship locally; apply coin control and refuse to consolidate derived outputs.
5. Test recovery and refund behaviour before operational use.

```bash
# no standardised CLI; use the wallet's implementation
<bip47-wallet> receive --paymentcode <payment-code>
<bip47-wallet> decode <payment-code>
```

**Detection (defender side):** notification transactions, funding/change, later consolidation, service boundaries; publishing a code identifies the recipient context even when deposit addresses differ.

## Stablecoins, bridges, swaps and DEX

**When to use:** You need fast digital settlement or interoperability — treat it as an identified payment, not an anonymity technique.
**Requires:** Verified official contract/service; legal availability; small test; approved RPC or local node.

1. Verify the token contract and network; test a small amount.
2. Inspect custody, audit, fees and slippage; protect token approvals.
3. Record both transaction IDs and the executed rate for accounting.
4. Revoke unnecessary allowances and confirm the destination asset landed.
5. Never use swaps to disguise the source of funds.

```bash
cast call <token> "balanceOf(address)(uint256)" <recipient>
cast send <router> "swapExactTokensForTokens(uint256,uint256,address[],address,uint256)" \
  1000000 0 "[<path>]" <recipient> <deadline> --rpc-url "$RPC" --private-key "$ORG_KEY"
```

**Detection (defender side):** full token event graph, issuer freeze lists, bridge deposit/withdraw events, unique amount minus fees, time ordering, liquidity, relayer/RPC/frontend logs.

## Blind-signature e-cash: Cashu, Fedimint and GNU Taler

**When to use:** You need payer privacy that the issuer cannot directly link to redemption.
**Requires:** Cashu — a trusted mint (test mint or tiny value first). Fedimint — an invite, guardian set and quorum you trust. Taler — a live exchange and merchant for your jurisdiction and currency.

1. Cashu: mint a small amount, transfer the token over an authenticated channel, have the receiver swap before treating it as final.
2. Cashu: never park meaningful value in an untrusted mint; understand bearer-token loss.
3. Fedimint: deposit a small lawful amount, use fresh internal payment requests, treat the Lightning gateway as an observer, test redemption.
4. Taler: withdraw lawfully from a supported bank/exchange, review the merchant contract, pay and preserve receipt and refund data.
5. Keep tax/source records outside the blinded payment data.

```bash
cashu mint https://mint.example
cashu send 21 https://relay.example/payment.cashu
fedimint-cli deposit --amount 1000
fedimint-cli pay --invoice <fedimint-invoice>
taler exchange withdraw --amount 5.00 EUR   # command names vary by version
```

**Detection (defender side):** mint sees network, issue/redeem and Lightning boundaries plus the spent-token set, but blinding removes the direct token link; distinctive amount/timing and endpoints can restore links.

## Payment and state channels

**When to use:** You need repeated low-cost private updates that are not globally broadcast.
**Requires:** A maintained audited implementation; you must monitor the challenge/dispute window; peers must retain the latest enforceable state.

1. Open a low-value test channel between parties you control.
2. Exchange signed state updates with unique nonces.
3. Back up the latest enforceable state to an encrypted recoverable store separate from field nodes.
4. Close cooperatively; rehearse stale-state rejection on testnet.
5. Cap hot balance; watch for stale-state publication and approaching dispute deadlines.

```bash
# implementation-specific channel client
<channel-client> open --counterparty <peer> --amount 0.01
<channel-client> update --channel <id> --nonce <n>
<channel-client> close --channel <id>
```

**Detection (defender side):** public chain exposes lifecycle and disputes; peers, watch services and transport expose off-chain timing and parties.

## Account-abstraction paymaster or sponsored gas

**When to use:** You need to remove the direct gas-funding edge between the user wallet and the transaction.
**Requires:** Audited smart account and paymaster on the correct network; sponsorship policy that logs what you are told it logs.

1. Inspect which fields are public and what the sponsor records.
2. Limit sponsorship by contract, function, amount, nonce and expiry.
3. Test with low value through the application's intended privacy-aware path.
4. Verify on chain who paid the fee and what the operation contained.
5. Revoke allowances and session keys; retain compliance records.

```bash
curl -s -X POST "$RPC" -H 'content-type: application/json' \
  --data '{"jsonrpc":"2.0","id":1,"method":"eth_sendUserOperation","params":[<userOp>,<entryPoint>]}' \
  | jq -r '.result'
```

**Detection (defender side):** join UserOperation, EntryPoint, paymaster, bundler/RPC and application logs; cluster identical sponsorship policy cautiously.

## Multisig or threshold payment authorization

**When to use:** Payment authority must not sit on any single field device, laptop, or operator.
**Requires:** Defined signers, threshold and recovery before funding; independent hardware per signer.

1. Initialise on separate supported hardware/accounts; verify addresses and backups independently.
2. Give field workloads only unsigned requisition capability.
3. Require out-of-band review of recipient, amount and purpose before signing.
4. Test recovery and one-signer loss with a small value.
5. Rotate a signer after any compromise; never cache quorum material together.

```bash
# Safe-style multisig transaction service
curl -s -X POST "$SAFE_TX_SERVICE/api/v1/safes/<safe>/multisig-transactions/" \
  -H 'Content-Type: application/json' \
  -d '{"to":"<recipient>","value":"0","data":"0x","operation":0}'
```

**Detection (defender side):** approval system, signer devices and public script provide evidence; alert on policy or signer-set changes.

## Merchant invoices, payment requests and prepaid service credit

**When to use:** You want one-time, exact-amount requests or a bounded capability instead of exposing a reusable credential.
**Requires:** Merchant must support single-use requests; service credit must be purchasable on an organization account and stored in an approved secret manager.

1. Authenticate the merchant independently; request a fresh invoice with exact amount, asset/network and expiry.
2. Inspect the destination and refund rules before paying; pay from the approved engagement compartment.
3. Verify the merchant acknowledges the same invoice; preserve receipt and transaction reference.
4. For service credit: create one project and budget, issue a narrow token scoped to service, amount and expiry.
5. Test rejection outside scope and after expiry; monitor consumption; revoke unused value.

```bash
curl -s -X POST https://api.service.example/v1/projects/<project>/tokens \
  -H "Authorization: Bearer $ORG_TOKEN" -H 'content-type: application/json' \
  -d '{"service":"scanner","amount_cents":5000,"expires_at":"<iso8601>"}'
```

**Detection (defender side):** provider joins funding account, project, token issuance and usage; unique amount/time and delivery identify the payer.

## Privacy Pass or blinded authorization token

**When to use:** You need redemption that a supported origin cannot link back to issuance.
**Requires:** An implementation conforming to RFC 9576/9577; issuer, attester and origin roles separated as the threat model requires.

1. Define exactly what entitlement the token proves.
2. Minimize challenge metadata and split issuer/origin administration.
3. Issue several test tokens and redeem each exactly once at origins you own.
4. Compare the logs for forbidden stable identifiers; test replay, expiry and revocation.
5. Remember IP, browser and timing metadata remain; do not cache the funding credential with cached tokens.

**Detection (defender side):** origins see redemption IP/time; issuers see issuance context; test timing and metadata partitions rather than assuming a cryptographic break.

## Carrier billing, open banking and platform credit

**When to use:** The merchant must not receive a card number, and you need a rail that works on a dedicated organizational account.
**Requires:** Carrier — a corporate line with billing enabled and spend caps. Open banking — a regulated PISP and an authentic merchant callback domain. Platform — a managed organization account.

1. Carrier: confirm availability, limit, fee and refund terms; enable on a dedicated organization line only; set the lowest useful cap; disable recurring authorization after the test purchase.
2. Open banking: start from the merchant request, review payee, amount, reference and consent at the bank, authorize a single payment, verify final status, revoke residual consent.
3. Platform: review funding, region, refund and transferable-value rules; add only the approved budget; disable recurring purchase; keep the account off operational hardware.
4. Reconcile receipts across carrier, bank, platform and merchant in all three cases.

**Detection (defender side):** carrier/aggregator/merchant records join line, subscriber, IP/device and charge; bank/PISP/merchant logs give strong attribution; platform receipts reconstruct the purchase.

## Escrow, pooled settlement and mutual credit

**When to use:** You need to remove direct disclosure between payer and payee, or settle many obligations with fewer external records.
**Requires:** Escrow — a verified legal entity, custody terms and dispute forum. Pooling/mutual credit — identified consenting organizations, defined credit limits, and separate finance approval roles.

1. Write exact milestones and refund paths before funding; verify release authorization independently; release only on evidence.
2. For pooling: define participants and lawful obligations, use a business-justified batch window (never a threshold-avoidance window), require dual approval of the aggregate.
3. For mutual credit: record every obligation with immutable approval, compute net positions in a separate finance role, settle through an ordinary lawful rail.
4. Reconcile every internal line to the batch or settlement; handle refunds as linked corrections.
5. Keep the ledger in the finance system, not on field nodes; close unused permissions and approvals.

**Detection (defender side):** escrow events, funding/release timing, beneficiary and dispute records; coordinator ledger and approvals give ground truth for pooled and mutual settlement.

## Community or event currency

**When to use:** You need a bounded experimental economic domain that does not touch global payment networks.
**Requires:** Legal and compliance review, published issuer terms, consenting enrolled participants, capped issuance.

1. Enrol participants with consent; cap issuance and prohibit cash-like misuse.
2. Use fresh payment requests; minimize public participant identifiers.
3. Record aggregate reserves privately and individual receipts for redemption/refund.
4. Test loss, refund and redemption paths; close the ledger and return residual value as promised.
5. Support issuer-side freeze and reissue with an auditable record.

**Detection (defender side):** issuer ledger, enrollment, merchant and redemption records reconstruct flows; unusual circular transfers or rapid cash-out warrant review.

## Physical bearer instruments and offline token transfer

**When to use:** The handover must produce no live network event.
**Requires:** A reviewed instrument or protocol; private initialization and authenticity check.

1. Initialize and verify authenticity privately; load only a small lawful value.
2. Transfer in a documented authorized context; the receiver verifies or sweeps promptly as the protocol requires.
3. Never assume the sender retained no copy; treat copy/clone risk as real.
4. Record ownership and tax evidence privately; report loss promptly.

**Detection (defender side):** purchase/funding and eventual sweep or redemption, serial and tamper evidence, delivery/meeting records.

## Synthetic forensic emulation (no live use)

**When to use:** You must validate detection logic for abuse patterns that are never executed against real funds, people or accounts.
**Requires:** Testnet or synthetic CSV/JSON data only. Stop immediately if any real account, person or value enters the exercise.

| Abuse family | Synthetic build | Signal to detect |
|---|---|---|
| Centralized mixer/tumbler | pooled deposits, fee, delayed outputs, incomplete mapping given to analysts | service wallet identification, entry/exit candidate sets, amount-fee-timing, address reuse |
| Peel chain / fan-out-fan-in | one large source, repeated payment-change edges, parallel branches, one collector | graph continuity, repeated change pattern, cadence, common service endpoint |
| Structuring | many amounts just below control thresholds | just-below-threshold clustering; exchange hot wallets produce false positives |
| Nominee / mule / OTC / front | controller, recruiter, mule, OTC, shell merchant, beneficiary; seed device/IP/message/bank edges | shared device/IP/recovery, many unrelated senders, immediate onward movement, company/invoice inconsistency |
| NFT / gambling / refund loop | related-wallet self-trades, implausible pricing, minimal play, mismatched refund instrument, shared shipping | circular or self-funded trades, price outliers, immediate resale/refund, proceeds reconvergence |

Ground truth is revealed only after analysts report; label probabilistic attribution explicitly.

## Monitoring and freeze conditions

Monitor only accounts, ledgers and infrastructure the organization owns. A payment denial, compliance review or wallet going offline does not prove an investigation exists; never probe providers or counterparties.

| Family | Signals to watch | Freeze / stop trigger |
|---|---|---|
| Cash, money order, COD, prepaid, gift, physical bearer | inventory/receipt mismatch, duplicate serial, unexpected redemption or refund | missing instrument, redemption outside approved order, custody break |
| Tokenized/virtual card, payment app, bank, open banking, carrier, platform | issuer/bank/platform alerts, new device, consent, payee, token reuse, SIM change | unknown authorization, payee change, new recovery factor, SIM swap, recurring charge |
| Compartments, delegated/red-team procurement, service credit | IdP/vendor project, role, token, budget changes, invoice and consumption | cross-project token, unknown admin, limit breach, invoice mismatch |
| Invoice, escrow, pooled settlement, mutual credit | request expiry, approval/release, ledger integrity, reconciliation, beneficiary change | altered amount or payee, backdated entry, unilateral release, unreconciled batch |
| Bitcoin hygiene, Silent Payments, BIP 47/351 | watch-only transactions, notification/scan state, address reuse, UTXO labels, consolidation | unknown spend, reused recipient output, gap-limit or recovery failure, unapproved merge |
| PayJoin/CoinJoin | proposal inputs/outputs/fees, coordinator availability, final tx equality | substituted output, excessive fee, unexpected input disclosure |
| Lightning, BOLT 12, state channels | channel backup, invoice/offer use, liquidity, peer/LSP, chain disputes | unknown invoice payment, peer-key change, stale close, approaching dispute deadline |
| Monero, Zcash, MWEB, Liquid | view/watch events, pool or address type, descriptor and boundary transactions | spend without approval, transparent downgrade, key export, unknown boundary |
| ZK apps, stealth addresses, paymaster, stablecoin | contract and announcement events, RPC/bundler, gas sponsor, allowances, issuer action | wrong contract or public field, unknown approval or spend, paymaster change, issuer freeze |
| Cashu, Fedimint, Taler, Privacy Pass | mint/federation/exchange health, double-spend or replay, gateway and bearer balance | unknown redemption, mint key or terms change, restore failure, balance inconsistency |
| Swaps, bridges, DEX | verified contract, allowances, both-chain confirmations, rate and destination | contract or route mismatch, unlimited approval, missing destination, bridge incident |
| Multisig | signer-set and policy changes, pending proposal, quorum, recovery audit | unknown proposal or signer, threshold reduction, recovery activation |
| Synthetic emulations | lab ground truth and detection output only | any real account, person or value entering the emulation: stop immediately |

## Capture and compromise exposure

| Family | A captured wallet, device or account reveals | Minimum authorized control |
|---|---|---|
| Cash, money order, COD, physical bearer | receipts, serials, remaining value, physical contacts | carry only approved amount, prompt loss report, no false records |
| Prepaid, gift, voucher, service credit | balance, issuer, activation, redemption, session tokens | low balance, one purpose, truthful registration, issuer freeze where available |
| Tokenized/virtual card, wallet token, payment app | issuer account, device token, transactions, recovery, merchant history | device lock, alerts, merchant scope, remote suspension, no shared recovery account |
| Bank compartment, delegated/red-team procurement | organization, approvers, vendor, invoices, project | role separation, least-privilege subaccount, no finance credentials on field nodes |
| Invoice, escrow, pooled settlement | counterparty, purpose, pending approval, dispute trail | single-use request, separate approver, central authoritative ledger |
| Bitcoin, Silent Payments, PayJoin/CoinJoin | seeds, labels, addresses, graph, network config | hardware/offline signing, encrypted wallet, watch-only field view, documented recovery |
| Lightning, BOLT 12 | seed, channels, invoices, peers, payment DB | minimal hot balance, encrypted backup, separate node identity |
| Monero, Zcash, MWEB, Liquid, ZK apps | spend/view keys, local history, RPC and boundary transactions | separate spend/view roles, no exchange session on field node |
| Stablecoins, swaps, bridges, DEX | transparent graph, approvals, RPC state, destination assets | revoke allowances, verified contracts, low-value test, full reconciliation |
| Cashu, Fedimint, Taler, Privacy Pass | bearer tokens, mint/federation/exchange, issuance cache | small balance, encrypted backup, redeem/reissue, never colocate funding credential |
| Paymaster, multisig | session key, one signer, pending operations, sponsor policy | narrow session key, independent quorum, signer rotation, field device cannot reach threshold |
| Stealth addresses, reusable codes | payment/view/spend keys, relationship metadata, announcements | watch/view-only network role, offline spend role, no personal funding session |
| Carrier, open banking, platform, mutual credit | phone/bank/store account, consent, receipts, member ledger | organization account, external MFA, operational requisition only, dual finance approval |

## Selection and verification workflow

1. Name which party must not learn which field (payer identity, recipient, amount, instrument, IP).
2. Identify every observer: issuer or mint, public ledger, network or RPC, merchant, physical handler.
3. Verify current support, legality, limits, custody, recovery and refund behaviour for the specific version you will use.
4. Run a small lawful end-to-end test.
5. Inspect the merchant receipt, provider statement, public chain and wallet/node logs for unexpected exposure.
6. Test backup/restore and a deliberate scoped audit disclosure.
7. Keep source, ownership, tax, sanctions and engagement records accurate but access-controlled; remove operator-side identifiers from field nodes before the engagement ends.
