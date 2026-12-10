# Cryptocurrency Privacy — Operational Field Playbook

## Scope and Rules of Engagement

**When to use:** Any task touching cryptocurrency privacy, wallet custody, transaction-graph analysis, or third-party disclosure of on/off-chain activity.

| Permitted | Prohibited |
|---|---|
| Lawful self-custody, data minimization for one's own funds | Laundering proceeds, evading sanctions/tax/reporting, transacting with prohibited parties |
| Auditing/assessing a system the operator is authorized to test | Misleading a regulated provider (exchange, bank, VASP) |
| De-anonymizing/linking analysis on chains the operator is authorized to analyze | Operating an unlicensed transmission service or custodial mixer |
| Recording lawful source-of-funds and accounting evidence | Publishing seed phrases, view keys, or address↔identity mappings |

Privacy technology does not change legal origin or ownership of funds.

---

## Preconditions Matrix

Verify before executing any technique; a step that silently fails is worse than no step.

| Technique | Software / version precondition | Required access | Hard failure if unmet |
|---|---|---|---|
| Bitcoin self-custody | Bitcoin Core ≥ 0.21 (wallet labels, PSBT) or Bitcoin Wallet ≥ 2.2 | Local disk, seed backup | Seed loss = total loss |
| Bitcoin full node | Bitcoin Core ≥ 24 (`-txindex` optional) | ≥ 300 GB disk, outbound 8333 | Public/explorer fallback leaks queries |
| PayJoin v1 | BIP78-supporting wallet (PayJoin in both parties) | Interactive channel with receiver | Version mismatch → silent fallback to plain payment |
| PayJoin v2 (async) | Draft BIP 77 wallet support + OHTTP mailbox | Wallet-side mailbox endpoint | No receiver support → plain payment only |
| CoinJoin | Maintained non-custodial client (e.g. Wasabi Wallet ≥ 2.x, JoinMarket ≥ 0.9) | Coordinator reachable, UTXOs from ≥ 2 sources | Coordinator down → no mix, risk of fee loss |
| Lightning | LND ≥ 0.16 (`lncli`), Core Lightning ≥ 0.12, Eclair ≥ 0.7 | Node channel balance, static channel backup | Custodial wallet = counterparty sees all |
| BOLT 12 offers | Client with explicit BOLT 12 support (verify, do not assume) | — | Falls back to BOLT 11 invoice |
| Monero | Monero ≥ 0.18 (ring size 15+1 = 16) | Monero daemon/remote node | Remote node logs IP, requests, timing |
| Tor for wallets | Tor ≥ 0.4.7, local SOCKS5 9050 | Proxy reachable | Wallet-side only; graph unchanged |
| Sanctions screening | Current OFAC/EU/UK lists (refresh ≤ 24 h) | Listed-party data | Stale list = missed prohibition |
| Tax/reporting | Jurisdiction-specific thresholds and forms | Professional advice for cross-border | Non-compliance |

---

## Threat Model by Layer

| Layer | Observer | Typical disclosure |
|---|---|---|
| Acquisition / off-ramp | Exchange, bank, broker, P2P counterparty | Identity, funding account, destination wallet, device, IP, timestamp |
| Ledger | Anyone running analytics | Addresses, outputs, amounts, timing (transparent chains); metadata only on shielded chains |
| Wallet backend | RPC provider, explorer, Electrum server | Queried addresses, balances, IP, broadcast timing |
| Network | ISP, peers, anonymity-network entry node | IP, timing, volume, protocol fingerprint |
| Counterparty | Payer / payee | Invoice/address, delivery, conversation, account linkage, timing |
| Endpoint | Malware, cloud backup, physical seizure | Seed, keys, wallet labels, tx history, screenshots, clipboard |

Self-custody removes the custodian from the control path. It does not erase the ledger, the acquisition record, network metadata, or endpoint evidence.

---

## Protocol Comparison

| Method | Privacy property gained | Residual limits |
|---|---|---|
| Bitcoin on-chain | Self-custody; fresh addresses defeat simple reuse matching | Permanent public graph; amount/timing and common-input heuristics |
| Bitcoin PayJoin | Receiver input breaks sender-owns-all-inputs assumption | Both sides must support; tx still public; adoption uneven |
| Bitcoin CoinJoin | Ambiguity among coordinated participants | Recognizable patterns, pre/post links, consolidation, legal/provider risk |
| Lightning | Sphinx onion routing; payments not globally published as transfers | Channel open/close on-chain; peer/probe/custodian inference |
| Monero | Stealth addresses, RingCT, ring signatures (15 decoys + real) | Exchange/node/timing/endpoint/counterparty links remain |
| Ethereum / stablecoins | Availability, smart-contract interoperability | Public state; RPC metadata; issuer freeze/block/reporting |

---

## Bitcoin: Privacy-Preserving Baseline

**When to use:** Default custody and transaction practice for any operator holding or transacting bitcoin.

### 1. Wallet selection and verification

1. Download from the official project only; verify the published signature or hash before running.
2. Apply all security updates before funding.
3. Create the wallet on a trusted endpoint. Enter a strong passphrase and enable the wallet encryption flag:

```bash
bitcoin-cli -datadir="$BTC_DIR" encryptwallet "<passphrase>"
```

### 2. Seed handling

1. Record the recovery seed offline (paper or metal), never in email, chat, screenshots, or ordinary cloud notes.
2. Store it in at least two physically separate locations; a single fragile location is a single point of failure.
3. Test recovery on a separate machine with a small amount before adding significant value.

### 3. Hot/cold split

1. Keep only operational value in the hot wallet.
2. Hold long-term value in offline or hardware custody with a recovery path that never exposes the seed to one location.

### 4. Address hygiene

1. Generate a fresh receive address or invoice for every transaction.
2. Prefer an invoice server or authenticated private delivery over a static published address.

### 5. Node and network

**Precondition:** Bitcoin Core ≥ 24 for full node; Tor ≥ 0.4.7 for SOCKS proxy.

1. Run a full node when feasible; a third-party explorer or Electrum server learns queried addresses plus IP metadata.
2. Enable only wallet-supported proxy behavior:

```ini
# bitcoin.conf
proxy=127.0.0.1:9050
listen=1
```

3. Start Tor before the wallet:

```bash
tor --SocksPort 9050 --DataDirectory "$TOR_DIR" &
```

4. Verify the wallet is actually using the node, not a public server:

```bash
bitcoin-cli -datadir="$BTC_DIR" getnetworkinfo | grep -i proxy
bitcoin-cli -datadir="$BTC_DIR" getblockchaininfo | grep -e blocks -e headers
```

> Tor hides a network edge. It does not change the blockchain graph.

### 6. UTXO labeling and coin control

1. Label every UTXO privately with source, owner, purpose, and compliance state.
2. Verify labels persist and are queryable:

```bash
bitcoin-cli -datadir="$BTC_DIR" setlabel "<txid>:<vout>" "exchange-withdrawal-2026-01"
bitcoin-cli -datadir="$BTC_DIR" listlabels
```

3. List spendable outputs with their labels so compartment co-spending is visible before signing:

```bash
bitcoin-cli -datadir="$BTC_DIR" listunspent 0 9999999 | \
  jq -r '.[] | [.txid[0:12], .vout, .amount, .label] | @tsv'
```

4. Select inputs explicitly rather than accepting the wallet default; never co-spend outputs from unrelated identity contexts.

### 7. Transaction preview

1. Before signing, inspect: selected inputs, change destination, amount, fee, counterparty, and whether the spend merges compartments.
2. Avoid consolidation; consolidation is what destroys prior separation.

### 8. Records

1. Keep lawful records separately and encrypted: acquisition basis, invoices, authorization, reporting data.
2. Never publish the mapping of records to addresses.

### 9. Post-spend compartmentalization

1. Treat every later spend as part of the same privacy decision.
2. A well-separated receipt is relinked when its output is co-spent with identified funds.

### Detection signals (what an analyst sees)

| Signal | Consequence |
|---|---|
| Repeated address reuse | Direct identity cluster |
| Inputs from multiple labeled contexts merged | Compartment collapse |
| Change output heuristic | Sender inference |
| Publicly labeled receive address | Immediate cluster anchor |

---

## PayJoin

**When to use:** Sender-to-receiver payments where the receiver controls a wallet supporting the same PayJoin version and both parties want to break the common-input heuristic.

**Preconditions:** Both wallets support the same PayJoin version; receiver obtains the PayJoin invoice over an authenticated channel.

1. Confirm version parity between sender and receiver wallets before starting.
2. Obtain the PayJoin-capable invoice over an authenticated channel; treat it as sensitive as any payment request.
3. Verify the original amount and destination address.
4. Let the wallet validate the proposal/PSBT, the fee contribution, and prohibited substitutions — do not hand-edit the PSBT.
5. Read the final wallet summary. Reject any unexpected output, changed amount, or disproportionate fee.
6. If negotiation fails, determine whether the wallet fell back to an ordinary payment or requires a fresh invoice; re-request an invoice rather than paying blind.
7. Retain the private receipt/records needed for ownership, accounting, and disputes.

PayJoin defeats one chain-analysis heuristic. It does not hide the payment from the parties, the acquisition platform, the endpoints, or the public ledger.

---

## CoinJoin: Benefits and Limits

**When to use:** A user with lawful funds from multiple sources who has checked local law, sanctions status, provider policy, and tax duties, and who accepts that coordinator-based mixing carries pattern-recognition risk.

**Preconditions:** Maintained non-custodial software from its official project; coordinator reachable; UTXOs from at least two independent sources.

1. Check current local law, sanctions status, exchange/custodian policy, and tax/reporting duties before funding the client.
2. Install maintained non-custodial software obtained from the official project; verify the release.
3. Identify the coordinator model, fee schedule, denial-of-service controls, and whether the service still operates. zkSNACKs ended its coordinator in 2024; verify Wasabi coordinator availability from the project's own status page before relying on it.
4. Select inputs from separate contexts only; never mix outputs that were already identified.
5. Run the mix, then keep outputs separated by source/context.
6. Avoid any later consolidation of mixed outputs — consolidation collapses the ambiguity the mix created.
7. Preserve source-of-funds and transaction records privately.
8. Never accept unknown funds on another party's behalf, and never use a custodial "mixer" promising untraceable withdrawals.

Anonymity-set figures are not guarantees. Research on historical Wasabi and Samourai designs found highly recognizable transaction patterns and showed that pre/post-mix behavior substantially narrows anonymity.

---

## Lightning Network

**When to use:** Payment where the parties want to avoid a globally published on-chain transfer, and where the operator can tolerate channel-liquidity management and backup responsibility.

**Precondition:** Non-custodial node client (LND ≥ 0.16, Core Lightning ≥ 0.12, Eclair ≥ 0.7); static channel backup configured.

1. Prefer a maintained non-custodial wallet when intermediary privacy matters; a custodial wallet exposes the full account history to the provider.
2. Plan channel backup and recovery before accepting inbound payments:

```bash
lncli exportchanbackup --outfile=/secure/path/channel.backup
```

3. Use a fresh invoice or offer for every payment; verify the client actually supports BOLT 12 or route blinding rather than assuming:

```bash
lncli listinvoices
lncli getinfo | grep -e version -e alias
```

4. Avoid publishing node aliases, contact details, and stable public endpoints.
5. Connect through a supported privacy network where appropriate:

```bash
lncli connect <pubkey>@127.0.0.1:9735
```

6. Recognize that uptime and timing patterns can still correlate a node to its operator.
7. Assume records exist: sender, receiver, peers, watchtowers, liquidity providers, and wallet services may retain observations.

**Analyst-side inference checks**

| Technique | Signal recovered |
|---|---|
| Public channel graph + flow analysis | Sender/recipient inference, channel balances |
| Active probing (send/HTLC timing) | Channel state and liquidity, party inference |

Published research has demonstrated both sender/recipient and channel-balance inference from public data and active probing. Attacks and mitigations evolve; re-check current literature before assuming a mitigation holds.

---

## Monero

**When to use:** A user requiring on-chain confidentiality of receiver, amount, and sender set for lawful funds, and who can operate or trust a node and protect the endpoint.

**Precondition:** Monero ≥ 0.18 (ring size 15 + 1 real = 16); Tor ≥ 0.4.7; local daemon or trusted remote node.

### 1. Acquisition

1. Acquire lawfully. A regulated exchange records the purchase and the withdrawal even when later on-chain details are confidential.
2. Keep source, basis, and reporting records privately.

### 2. Wallet setup

1. Install the official maintained wallet; verify the download per project instructions.
2. Back up the seed offline and test restoration with a small amount before larger use.

### 3. Node

1. Prefer a local node for maximum wallet-query privacy.
2. If local is impractical, use a trusted remote node reached over the officially supported onion/I2P configuration — a remote node can log IP, requests, timing, and transaction IDs, and some lightweight designs disclose a view key.

```bash
monerod --non-priviledge \
  --p2p-bind-ip=127.0.0.1 --p2p-bind-port=18080 \
  --rpc-bind-ip=127.0.0.1 --rpc-bind-port=18081 \
  --tx-proxy=127.0.0.1:9050 --bootstrap-daemon-address=... &
```

```bash
monero-wallet-cli --daemon-address 127.0.0.1:18081 \
  --proxy 127.0.0.1:9050 --proxy-for-monero 127.0.0.1:9050
```

### 4. Subaddresses

1. Create a new subaddress per payer, campaign, or invoice; a payer can correlate repeated use of the same subaddress.

```bash
monero-wallet-cli --daemon-address 127.0.0.1:18081 \
  --proxy 127.0.0.1:9050 create_subaddress "payer-2026-01"
```

Wallet RPC equivalents:

```bash
curl -s -X POST http://127.0.0.1:18081/get_new_subaddress \
  -H 'Content-Type: application/json' -d '{"label":"payer-2026-01"}'

curl -s -X POST http://127.0.0.1:18081/transfer \
  -H 'Content-Type: application/json' \
  -d '{"amount":100000000,"recipient_address":"<addr>","ring_size":16,"get_tx_keys":true}'
```

### 5. Context separation

1. Label incoming contexts locally and avoid operationally merging separated receipts where a knowledgeable payer could recognize subsequent behavior.

### 6. Network metadata

1. Follow the official anonymity-network configuration.
2. Recognize documented leak channels: timestamps, intermittent synchronization intervals, bandwidth shape, and stream reuse.

### 7. Selective disclosure

1. Keep compliance/audit data private. Disclose a view key or transaction proof only deliberately, to the intended auditor or party, after determining exactly what it reveals.

### 8. Evidence handling

Historical traceability studies include bugs and decoy-selection eras that have since changed; do not reuse old success percentages against current transactions. FCMP++ remains roadmap work, not a deployed protection — do not treat it as an active mitigation.

---

## Ethereum and Stablecoins

**When to use:** Transactions where availability and smart-contract interoperability matter more than on-chain anonymity.

**Precondition:** RPC provider with own-node option; awareness of issuer terms.

1. Assume on-chain actions, token transfers, approvals, smart-contract interactions, name-service registrations, and gas funding all connect identities.
2. Prefer a self-hosted node over a third-party RPC provider where the provider would otherwise learn address queries and IP:

```bash
eth_node --http --http.addr 127.0.0.1 --http.port 8545
```

3. Evaluate centralized stablecoin issuer terms before use: USDC and Tether reserve powers to block or freeze addresses or assets and comply with legal process. They are weak choices when censorship resistance or on-chain anonymity is the requirement.
4. Treat stablecoin movements as fully traceable; no anonymity property applies.

---

## Compliance Gates

**When to use:** Before any acquisition, cross-border transfer, exchange-like business activity, or privacy-enhancing coordination.

1. Refresh the sanctions list (do this at execution time, not from memory):

```bash
curl -s "https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/SDN.CSV" -o sdn.csv
grep -i "<counterparty-name>" sdn.csv
```

2. Apply FATF-derived national rules — the current FATF update emphasizes VASP licensing/registration and Travel Rule implementation. Requirements are implemented through national law and change over time.
3. In the US, distinguish personal use of convertible virtual currency for one's own goods/services from operating a business that accepts and transmits or exchanges it; facts and later rules decide.
4. Under the EU Transfer of Funds Regulation (2023/1113), originator/beneficiary information is required where a crypto-asset service provider is involved, with added verification rules for certain transfers to or from self-hosted addresses.
5. Screen every counterparty, refuse prohibited parties, and retain records; lists and legal status change quickly, so re-screen before material value.
6. Keep sanctions and tax duties in force through the whole workflow, not just at onboarding.
7. Obtain current professional advice for the relevant jurisdictions before material value, cross-border activity, privacy-enhancing coordination, or business-like exchange/transmission.

---

## Compartmentalization and Do-Not-Do List

| Do | Do not |
|---|---|
| One receive address/invoice per transaction | Reuse a receive address across payers |
| Co-spend only within one context | Consolidate outputs from unrelated contexts |
| Keep compliance data offline and encrypted | Publish address↔identity mappings |
| Test seed recovery on a small amount | Store the seed in email, chat, or cloud notes |
| Re-verify coordinator/clients before use | Trust an "untraceable" custodial mixer |
| Disclose view keys deliberately to a named auditor | Hand a view key to a counterparty "just in case" |

---

## Pre-Flight Checklist

| # | Check | Pass condition |
|---|---|---|
| 1 | Software provenance | Official project download, signature/hash verified |
| 2 | Version parity | Both sides of PayJoin / BOLT 12 on compatible versions |
| 3 | Node ownership | Own full node or trusted remote over anonymity network |
| 4 | Proxy active | Wallet shows proxy in use, not a public server |
| 5 | Seed redundancy | ≥ 2 offline locations, restore tested with dust |
| 6 | Labels populated | Every UTXO labeled with source and compliance state |
| 7 | Coin control | Inputs chosen explicitly; no cross-context merge |
| 8 | Preview read | Amount, fee, change, counterparty verified before signing |
| 9 | Sanctions screening | Lists refreshed ≤ 24 h, counterparty clear |
| 10 | Legal review | Professional advice obtained for material/cross-border/business activity |
