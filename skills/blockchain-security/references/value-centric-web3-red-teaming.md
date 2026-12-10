# Value-Centric Web3 Red Teaming Field Playbook (MITRE AADAPT)

Operational playbook for red-teaming digital-asset systems using the MITRE AADAPT taxonomy as the threat-model backbone. Every scenario is scoped, executed, measured, and converted into detection content.

---

## 0. Preconditions & Scope Gate

**When to use:** Before any scenario runs, confirm the environment, tooling, and authorization below. An unpatched, unkeyed, or unauthorized environment invalidates every result.

| Requirement | Detail |
|---|---|
| Chain access | Fork RPC endpoint (e.g. `https://<provider>/<apiKey>`), archival node for trace reconstruction, chain ID + block height pinned at scenario start |
| Tooling | Foundry (`anvil`, `cast`) ≥ 0.2; `jq` ≥ 1.6; `curl`; `kubectl` (automation-plane enumeration); AWS/GCP CLI for KMS-analogue policy review |
| Keys | Lab-only funded key on the fork; burner automation service principals; **no** production signing material in scope |
| Fork realism | Protocol bytecode, proxy implementations, storage slots, and seeded liquidity present at pinned block; oracle aggregator state replicated or replaced with testnet twin |
| Stakeholders | Custodian, oracle operator, bridge partner, compliance, and detection owners notified; each has an on-call contact for the test window |
| Legal | Written scope: chain IDs, contract addresses, bridge endpoints, spend ceiling, and explicit stop conditions (e.g. no mainnet txs, no real bridge messages, chain halted if alerts fire) |
| Detonation controls | Circuit breaker: an address or multisig that can pause affected contracts, freeze the bridge, and revoke test IAM/KMS roles |
| Detection baseline | 14 days of chain, app, KMS/HSM, oracle, and bridge telemetry archived for comparison |

---

## 1. Inventory Value-Bearing Components

**When to use:** Start of every engagement and after any material architecture change. Produces the value-flow map that all later scenarios are derived from.

1. Enumerate signing services (HSM/KMS clusters, managed key vaults, signing APIs used by bots or back-office jobs). Record key IDs, policies, automation identities, and approval workflows.
   ```bash
   aws kms list-keys --region <region>
   aws kms get-key-policy --key-id <keyId> --output text | jq -r '.Policy'
   aws iam list-roles --query 'Roles[].{Role:RoleName,Arn:Arn}' --output table
   ```
2. Enumerate contract admin and upgrade paths: proxy admins, governance timelocks, emergency pause keys, parameter registries. For each, record the callable identity, quorum, and delay.
   ```bash
   cast call <proxy> "admin()(address)" --rpc-url $RPC
   cast call <proxy> "upgradeTo(address)" --rpc-url $RPC --from $ADMIN
   cast call <timelock> "delay()(uint256)" --rpc-url $RPC
   ```
3. Document on-chain protocol logic: lending, AMMs, vaults, staking, bridges, settlement rails. Record the invariants each relies on (oracle price, collateral ratio, rebalance cadence, slippage bound).
4. Enumerate off-chain automation that builds transactions: market-making bots, CI/CD pipelines, cron jobs, serverless functions. Capture any API keys or service principals that can request signatures.
   ```bash
   kubectl get secrets -A -o json | jq -r '.items[] | select(.type=="Opaque") | "\(.metadata.namespace)/\(.metadata.name)"'
   grep -rInE "(PRIVATE_KEY|PRIVATE_KEY=|SIGNER|signing|mnemonic)" --include="*.yml" --include="*.yaml" --include="*.tf" --include="*.sh" .
   ```
5. Enumerate oracles and data feeds: aggregator composition, quorum, deviation threshold, update cadence, and every upstream that automated risk logic consumes.
   ```bash
   cast call <aggregator> "latestRoundData()(uint80,int256,uint256,uint256,uint80,int192)" --rpc-url $RPC
   cast call <aggregator> "getSources()(address[])" --rpc-url $RPC
   ```
6. Enumerate bridges and cross-chain routers: lock/mint contracts, relayers, settlement jobs, and the custodians/roles that can pause each side.
7. Emit the deliverable: a value-flow diagram showing asset movement, authorizing parties, and external signals influencing business logic (one edge per state-changing call, one dashed edge per oracle/feed dependency).

---

## 2. Map Components to AADAPT Behaviors

**When to use:** Immediately after inventory, before scenario design. Ensures identity and automation planes are tested alongside contracts.

| Component | Primary AADAPT focus | Concrete attack candidates |
|---|---|---|
| Signing / KMS estates | Credential theft, policy bypass, signing abuse, governance takeover | Over-permissive key policy, single-signer admin, no destination allow-list, key usable by CI identity |
| Oracles / feeds | Input poisoning, aggregation manipulation, deviation-threshold evasion | Weight manipulation, quorum capture, stale price acceptance, failover path abuse |
| On-chain protocols | Flash-loan economic manipulation, invariant breaking, parameter reconfiguration | Price-bound borrowing, liquidation threshold race, share-price inflation, reentrancy-like call loops |
| Automation pipelines | Compromised bot/CI identity, batch replay, unauthorized deployment | Leaked deploy key, replayable signed payload, unsigned artifact upload, prod deploy from PR |
| Bridges / routers | Cross-chain evasion, rapid hop laundering, settlement desynchronization | Message forgery, relayer compromise, nonce replay, lock/mint desync |

---

## 3. Prioritize by Feasibility vs. Impact

**When to use:** Build the engagement queue; sequence lowest-effort/higher-impact work first.

1. Rank operational weaknesses (fast to exploit, often already exposed): CI credentials in repos, over-privileged IAM roles, misconfigured KMS policies, automation accounts that can request arbitrary signatures, public buckets holding bridge configs.
   ```bash
   git log --all -p | grep -nE "(PRIVATE_KEY|aws_secret_access_key|mnemonic|BEGIN [A-Z ]*PRIVATE KEY)"
   gitleaks detect --source . --redact --no-banner
   ```
2. Rank value-specific weaknesses (deeper, protocol-level): fragile oracle parameters, upgradeable contracts without multi-party approval, flash-loan-sensitive liquidity, governance actions that bypass timelocks.
3. Score each candidate: feasibility (1–5), impact (1–5), blast radius (1–5), and detection gap (1–5). Work order = descending (feasibility × impact) with detection gap used to break ties.
4. Produce the queue with an explicit "exploitable today" column; execute those first, then progress into protocol/economic manipulation paths.

---

## 4. Execute in Controlled, Production-Realistic Environments

**When to use:** Every scenario that touches economic manipulation, signing, or bridge flow.

1. Fork the target chain and pin state.
   ```bash
   anvil --fork-url "$RPC" --fork-block-number <block> --mnemonic "test test test test test test test test test test test junk" \
     --port 8545 --silent &
   export RPC=http://127.0.0.1:8545
   cast block-number --rpc-url $RPC
   ```
2. Seed production-like liquidity and debt positions so borrow/liquidate/mint paths execute with real thresholds.
3. Define blast-radius controls before detonation: pausable modules, circuit-breaker addresses, rollback runbook, test-only admin keys.
4. Notify custodians, oracle operators, bridge partners, and compliance with the scenario ID and expected traffic signature so their monitoring sees the activity as authorized.
5. Record legal sign-off artifacts: scope, authorization, spend ceiling, stop conditions, and the abort command for each scenario.
6. Never execute against mainnet with real value. If a scenario would cross regulated rails, stop and re-scope to the fork or an isolated testnet.

---

## 5. Telemetry Aligned to AADAPT

**When to use:** Instrument before the first scenario fires; retrofitting detection after the fact yields no measurable MTTD.

| Plane | Capture | Notes |
|---|---|---|
| Chain | Full call graph, gas usage, nonces, block timestamps | Reconstruct flash-loan bundles, reentrancy-like structures, cross-contract hops |
| Application / API | Session ID, OAuth client, API key, CI job ID, IP, auth method | Bind every on-chain tx to a human or automation identity |
| KMS / HSM | Key ID, caller principal, policy result, destination address, reason code | Baseline key-use windows and high-risk operations |
| Oracle / feed | Source composition per update, reported value, deviation from rolling average, thresholds triggered, failover path exercised | Include the raw source list, not just the median |
| Bridge / swap | Correlated lock/mint/unlock events, correlation ID, chain ID, relayer identity, hop timing | Cross-chain correlation IDs must survive every hop |
| Anomaly markers | Slippage spikes, abnormal collateralization ratios, unusual gas density, cross-chain velocity | Derived metrics published as named series |

1. Tag every observable with the scenario ID and a synthetic user/identity ID so analysts can align telemetry to the AADAPT technique under test.
   ```bash
   jq '. + {scenario_id:"A-2025-01", synthetic_principal:"lab-bot-01"}' event.json
   ```
2. Ship derived anomaly series on the same clock as the scenario timeline.
3. Confirm each critical value path (signing, oracle read, privileged call, bridge hop) has at least one signal in every applicable plane — this is the visibility metric.

---

## 6. Purple-Team Loop & Maturity Metrics

**When to use:** After every scenario execution, and quarterly thereafter.

1. Execute the scenario in the controlled environment and capture detections: alerts fired, dashboards updated, responders paged, with timestamps.
2. Map each step to the AADAPT technique plus the observables produced in the chain/app/KMS/oracle/bridge planes.
3. Formulate and deploy detection hypotheses: threshold rules, correlation searches, invariant checks.
4. Re-run the scenario; iterate until MTTD and MTTC meet business tolerances and the playbook halts value loss without manual improvisation.
5. Track maturity on three axes and report per quarter.

| Axis | Metric | Target direction |
|---|---|---|
| Visibility | Critical value paths with telemetry in every applicable plane (count / total) | ↑ to 100% |
| Coverage | Prioritized AADAPT techniques exercised end-to-end (count / total) | ↑ |
| Response | Ability to pause contracts, revoke keys, or freeze flows before irreversible loss (drill pass rate) | ↑ |

6. Milestones: (1) value inventory plus AADAPT mapping complete; (2) first end-to-end scenario with detections deployed; (3) recurring purple-team cycles expanding coverage and reducing MTTD/MTTC.

---

## 7. Scenario A — Flash-Loan Economic Manipulation

**When to use:** Target holds AMMs, lending markets, vaults, or derivatives whose thresholds depend on spot prices obtainable within a single transaction.

**Preconditions:** forked chain with production liquidity and debt state; known borrower/lender contract addresses; known price thresholds and oracle update windows; unbounded flash-loan source available on the fork.

1. Fork the chain and seed pools with production-like liquidity.
2. Locate the transient-capital source and the target pool, and record pool reserves before manipulation.
   ```bash
   cast call <pool> "getReserves()(uint112,uint112,uint32)" --rpc-url $RPC
   cast call <pool> "slot0()(uint160,int24,int24,uint16,uint16,uint16,uint32,uint8)" --rpc-url $RPC
   ```
3. Encode the bundle: borrow large notional, perform calibrated swaps across the price/threshold boundary, invoke the victim contract (borrow, liquidate, or mint) inside the same transaction, repay the flash loan.
   ```bash
   cast send <attacker> --rpc-url $RPC --private-key $LAB_KEY \
     "manipulate(uint256 notional,uint8 hops)" --abi ./out/Manipulate.abi.json
   cast receipt <txHash> --rpc-url $RPC --json
   ```
4. Capture the full call graph and gas profile of the bundle.
   ```bash
   cast run <txHash> --rpc-url $RPC
   ```
5. Measure and record: whether the invariant violation succeeded; whether slippage/price-deviation monitors, circuit breakers, or governance pause hooks fired; the elapsed time before analytics flagged the abnormal gas/call-graph pattern.

---

## 8. Scenario B — Oracle / Data-Feed Poisoning

**When to use:** Dependent contracts consume automated pricing (lending, liquidations, vaults, settlement, stablecoin minting) and you need to know whether a manipulated feed triggers destructive automated actions.

**Preconditions:** fork or isolated testnet with a replaceable feed twin; aggregator contract address and its weight/quorum configuration known; dependent consumer contracts enumerated; oracle operator and fallback path documented.

1. Deploy a malicious feed or alter aggregator weights, quorum, deviation threshold, or update cadence beyond tolerated bounds.
   ```bash
   cast send <aggregator> "setSources(address[],int256[],uint8[],bool)" \
     "<sources-json>" --abi ./out/Aggregator.abi.json --rpc-url $RPC --private-key $LAB_KEY
   ```
2. Push an out-of-band value through the feed and record the first on-chain consumption timestamp.
   ```bash
   cast call <aggregator> "latestRoundData()(uint80,int256,uint256,uint256,uint80,int192)" --rpc-url $RPC
   ```
3. Let dependent contracts consume the poisoned value and execute their standard logic (liquidations, settlements, mints) unmodified.
4. Attempt the documented failover path and record whether fallback oracles activate.
5. Measure and record: feed-level out-of-band alerting, fallback oracle activation, min/max bound enforcement at the consumer, and latency from anomaly onset to operator response.

---

## 9. Scenario C — Credential / Signing Abuse

**When to use:** You need to determine whether one signer or automation identity is sufficient to move value, upgrade code, or change risk parameters.

**Preconditions:** lab-scoped signing backend; identities enumerated with signing rights; documented policy set (destinations, time windows, quorum, rate limits); multisig threshold known; a reversible revoke procedure validated in the lab.

1. Enumerate every identity holding sensitive signing rights: operators, CI tokens, service accounts invoking KMS/HSM, multisig participants.
   ```bash
   aws iam list-access-keys
   aws iam simulate-principal-policy --policy-source-arn <roleArn> --action-names kms:Sign --resource-arns <keyArn>
   kubectl get serviceaccounts -A -o json | jq -r '.items[] | "\(.metadata.namespace)/\(.metadata.name)"'
   ```
2. Simulate compromise by reusing each identity's credentials or keys strictly inside lab scope; document which identity yielded the widest action set first.
3. Attempt privileged actions: upgrade the proxy, change risk parameters, mint or pause assets, or trigger a governance proposal.
   ```bash
   cast send <proxy> "upgradeTo(address)" <newImpl> --rpc-url $RPC --private-key $COMPROMISED_LAB_KEY
   aws kms sign --key-id <keyId> --message-type DIGEST \
     --signing-algorithm RSASSA_PKCS1_V1_5_SHA_256 --digest-base64 $DIGEST
   ```
4. Attempt the same actions via batch, automated, and low-frequency channels to test throttling and out-of-band detection.
5. Measure and record: whether KMS/HSM logs raise anomaly alerts (time-of-day deviation, destination drift, burst of high-risk operations); whether policy or multisig thresholds block unilateral abuse; whether rate limits or additional approvals are enforced; time-to-revoke after detection.

---

## 10. Scenario D — Cross-Chain Evasion & Traceability Gaps

**When to use:** Funds can move across bridges, DEX routers, and privacy hops, and defenders claim they can trace and freeze. Test the claim.

**Preconditions:** bridge endpoints and relayer identities in scope; a per-hop correlation ID scheme agreed with the bridge partner; a freeze/choke-point contact identified for each chain; telemetry correlation IDs already deployed on every hop.

1. Chain lock/mint operations across the selected bridges, interleaving swaps or mixers on each hop while preserving per-hop correlation IDs.
   ```bash
   cast send <router> "swap(address[] path,uint256 amountIn,uint256 minOut,address to)" \
     "<path-json>" --abi ./out/Router.abi.json --rpc-url $RPC --private-key $LAB_KEY
   ```
2. Accelerate transfers to stress monitoring latency: complete multiple hops within minutes or a small number of blocks.
3. Reconstruct the path from telemetry alone, without the operator's notes.
   ```bash
   jq -s 'map(select(.correlation_id=="<corr-id>")) | sort_by(.timestamp)' *.log.jsonl
   ```
4. Measure and record: time to correlate events across telemetry plus commercial chain analytics; completeness of the reconstructed path (hops recovered / hops executed); which choke points could realistically be frozen during a real incident; alert fidelity for abnormal cross-chain velocity and value.

---

## 11. Evidence & Reporting Pack

**When to use:** At the end of each scenario and at engagement close.

1. Package the scenario folder: scope, authorization, fork block, seed state, transaction hashes, call graphs, telemetry extracts, detection screenshots, MTTD/MTTC timestamps.
2. Write each finding as: AADAPT technique → affected component → exploit path (numbered steps with commands) → measured impact → available telemetry → recommended detection content.
3. Produce the coverage matrix of prioritized techniques versus end-to-end exercise status.
4. Produce the remediation queue split into identity/policy fixes (immediate) and protocol design changes (structural).
5. Restate stop conditions and confirm all test artifacts (keys, forked state, correlation IDs) are retired.
