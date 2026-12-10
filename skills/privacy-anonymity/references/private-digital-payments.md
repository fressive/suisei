# Field Playbook: Private Digital Payments for Authorized Engagements

Scope: controlled disclosure of transaction data during authorized security testing. Out of scope: legitimizing illegal funds, evading tax/sanctions/KYC, false identities, concealing unauthorized activity.

## Preconditions and Hard Exclusions

**When to use:** any engagement that must buy access, infrastructure, tooling, or data as part of an authorized test.

Verify before proceeding:

| Precondition | Check | Notes |
|---|---|---|
| Written authorization | Scope document lists merchants/assets, spend ceiling, approver | No written scope → no purchase |
| Payment instrument | Provider permits the merchant category, region, and use | Terms change; re-read before each engagement |
| Jurisdiction | Local cash/payment reporting rules identified | Limits and thresholds differ by country and by party type |
| Truthful identity | Real identity, residence, source-of-funds statements | Registration privacy ≠ license to lie |
| Storage | Encrypted ledger with retention date | Receipts, approvals, VCN-to-purpose map |

Excluded techniques — never used:

- Stolen or synthetic identities, money mules, fictitious residency or source-of-funds claims.
- Transaction splitting to stay under a reporting threshold.
- Opaque "no-KYC card" brokers, resale markets for "no-name" cards.
- Redirecting refunds or forwarding funds onward to third parties.
- Uninvolved third-party addresses, impersonated residents, or delegated identities at a merchant.

```bash
# Where money-laundering / structuring controls typically live — confirm locally
# (US example) Form 8300 filing threshold for cash receipts over $10,000,
# including related transactions. Splitting those transactions is itself unlawful.
# (ES example) Agencia Tributaria cash-payment reporting rules.
# (EU) Directive (EU) 2018/843 narrowed anonymous e-money exceptions.
# Regulation (EU) 2024/1624 applies generally from 2027-07-10 — not operative yet.
```

## Step 1 — Define the Privacy Property

**When to use:** before selecting any rail; the observer determines the control.

| Observer | Data typically visible | Control | Residual |
|---|---|---|---|
| Merchant | Name, email, address, card token, IP/device, basket | Guest checkout, minimal optional fields, merchant-specific virtual card | Delivery, account, fraud telemetry |
| Issuer / processor | Legal identity, funding source, merchant, amount, time, device | Regulated provider with strong privacy terms | Provider still processes and may retain/disclose |
| Employer / engagement owner | Expense, operator, purpose | Separate engagement budget, access-controlled ledger | Legitimate governance needs attribution |
| Public chain observer | Addresses, flows, amounts, time | Protocol-appropriate choice, wallet discipline | Acquisition and later spend relink |
| Network / RPC / node operator | IP, wallet queries, broadcasts | Local node or privacy network | Timing and endpoint correlation |
| Physical observer | Face, location, vehicle, CCTV, receipt | Situational privacy only | Cash ≠ invisibility |

Action 1. Write the target property and observer list into the engagement ledger.
Action 2. For each observer, select one control from the table and record the residual.
Action 3. Read the provider's actual privacy notice; never infer privacy from product branding.

```bash
# Pull the provider's live disclosure text before relying on it
curl -sSL "https://provider.example/legal/privacy-notice" -o ./evidence/provider-privacy.html
sha256sum ./evidence/provider-privacy.html | tee ./evidence/provider-privacy.sha256
```

## Step 2 — Select the Rail

**When to use:** after the observer list exists.

| Method | Privacy benefit | Main linkages | Appropriate use |
|---|---|---|---|
| Cash | No network ledger | Recipient, cameras, witnesses, cash-reporting rules | Lawful local purchases where accepted |
| Open-loop prepaid / gift card | Separates card number from main card | Seller, issuer/program manager, funding source, merchant | Budgeting, limited compartmentalization |
| Virtual / one-time card number | Hides reusable PAN from merchant | Issuer knows identity and transaction | Online merchant compartmentalization |
| Mobile-wallet token | Token substitutes for PAN | Wallet provider, issuer, network, merchant | Credential security, not anonymity |
| Bank transfer / app | Convenient audit trail | Bank, counterparty, linked identity | Accountable organizational payments |
| Cryptocurrency | Protocol-dependent; self-custody reduces custodian exposure | Public ledger or privacy protocol, exchange, endpoint, counterparty | Lawful transfers after protocol-specific analysis |

## Step 3 — Cash Purchases

**When to use:** merchant accepts cash locally and the purchase fits ordinary lawful behavior.

Preconditions: acceptance confirmed; local cash ceiling checked; currency-transaction reporting thresholds known; receipts legally required for tax/warranty.

1. Confirm the merchant accepts cash and note the local limit; re-check before each purchase because limits change by country and party type.
2. Make one honest transaction. Never split it to dodge a threshold or a report.
3. Decline optional loyalty and marketing enrollment.
4. Provide truthful data only where required for warranty, safety, delivery, tax, or law.
5. Store proof of purchase and accounting records encrypted, with a retention date.
6. For organization spending, reimburse via the approved process and record operator, authorization, purpose, amount, date, receipt.

```bash
# Encrypted store for receipts and approvals
umask 077
mkdir -p ./secure/receipts && chmod 0700 ./secure/receipts
openssl enc -aes-256-cbc -pbkdf2 -iter 600000 \
  -in ./receipt-2026-03-11.pdf -out ./secure/receipts/receipt-2026-03-11.pdf.enc
# Required for US cash receipts over $10,000 incl. related transactions (Form 8300).
# ES: Agencia Tributaria cash-payment reporting. Other jurisdictions: check local rules.
```

## Step 4 — Prepaid and Gift Cards

**When to use:** value is lawfully obtained from an identifiable issuer whose terms permit the intended use, and the goal is budgeting or separation from a primary credential.

Preconditions: issuer/program manager identified; terms reviewed; registration requirements accepted; no reliance on unverifiable resale supply.

1. Confirm "prepaid" is not anonymous for the specific program: shop, issuer, program manager, funding bank, and merchant may correlate purchase, activation, device, IP, location, and spend.
2. Check which features trigger registration — reloads, ATM access, international use, higher limits, loss protection.
3. Register accurately when required. US consumer guidance: issuers may request identity for legal verification and may decline a registered card when verification fails. FinCEN's prepaid access rule defines which programs and participants carry AML duties.
4. Buy only from an authorized issuer; avoid resale markets and "no-name" brokers (value may be stolen, already redeemed, geo-restricted, or seizable).
5. Keep activation/ownership records with the ledger.

```bash
# Record prepaid instrument provenance alongside the receipt
cat >> ./secure/ledger.csv <<'EOF'
2026-03-11,prepaid-card,merchant.example,49.00,USD,card-****4417,issuer-b.example,operator=alice,approval=eng-2026-03
EOF
chmod 0600 ./secure/ledger.csv
```

## Step 5 — Virtual Cards and Wallet Tokens

**When to use:** a merchant-side compartmentalization boundary is needed; the issuer relationship stays intact.

Preconditions: real account at a regulated issuer; accurate identity/residence/funding data; phishing-resistant MFA available; separate engagement/account browser compartment and approved network path.

1. Open the account with truthful identity, residence, and funding data.
2. Harden it: unique password, MFA, login alerts, recovery codes stored offline.
3. Generate a merchant-locked or single-use VCN; set amount/time limits if supported.
4. Use guest checkout and omit only optional profile, loyalty, and marketing fields. Supply accurate billing, delivery, and tax data when required.
5. Avoid signing into unrelated identity providers from the same compartment.
6. Log the VCN-to-purpose mapping and receipt in the encrypted ledger.
7. Freeze or revoke the number after the refund/chargeback window; monitor the parent account for unexpected authorizations.

```bash
# Detect PAN reuse / compartment bleed in browser and mail artifacts
grep -RIlE '\b(4[0-9]{12}(?:[0-9]{3})?|5[1-5][0-9]{14})\b' ./secure/profiles 2>/dev/null
# Segment engagement identity: separate browser profile dir + isolated DNS/proxy config
mkdir -p ./secure/profiles/eng-2026-03 && chmod 0700 ./secure/profiles/eng-2026-03
```

## Step 6 — Contain Linkage Beyond the Payment Edge

**When to use:** always; a unique card is defeated by reused identifiers.

| Linkage vector | Countermeasure |
|---|---|
| Email / phone reused | Dedicated engagement mailbox and number |
| Browser profile / cookies | Dedicated profile, cleared between engagements |
| IP address | Approved network path, no residential VPN mixing with work egress |
| Loyalty account | Guest checkout, decline enrollment |
| Delivery address | Approved business receiving services; never a uninvolved person's address |
| Digital-goods account | Engagement-scoped account, no personal device fingerprint reuse |
| Refund rail | Refund only to original instrument; treat "refund me, forward elsewhere" as fraud/mule warning |
| Descriptor / invoice / shipping notice | Access-controlled mailbox; deliberate alerts so delegates do not see sensitive purchases |

```bash
# Watch for unexpected authorizations on the parent card account
# (use the issuer's export/notification endpoint)
curl -sS -H "Authorization: Bearer $ISSUER_TOKEN" \
  "https://api.issuer.example/v1/accounts/$ACCT_ID/authorizations?state=pending" \
  | jq -r '.data[] | "\(.created_at) \(.merchant_descriptor) \(.amount) \(.status)"'
```

## Step 7 — Authorized Red-Team Purchase Procedure

**When to use:** every engagement purchase that touches engagement infrastructure.

1. Obtain written scope, purpose, spending ceiling, approver, permitted merchants/assets, and reimbursement rule.
2. Use an organization-controlled payment account; issue a separate VCN or sub-account per engagement or merchant.
3. Keep accurate billing and registrant details with providers — public-registration privacy minimizes exposure, it does not authorize false statements.
4. Maintain an encrypted ledger: operator, approval, purpose, date, amount, counterparty, asset identifier, receipt.
5. Screen counterparties as required; follow provider, sanctions, tax, and reporting obligations.
6. Least-privilege finance access; operators get limited spending capability only.
7. Teardown: close or freeze credentials, reconcile pending charges and refunds, retain records per policy.

```bash
# Encrypted ledger entry template
cat >> ./secure/ledger.csv <<'EOF'
2026-03-11,vcn,target-vendor.example,120.00,USD,vcn-****9012,issuer-a.example,operator=bob,approval=RA-2026-014,purpose=engagement-infra,receipt=secure/receipts/r-2026-03-11.enc
EOF
sha256sum ./secure/ledger.csv >> ./secure/ledger.sha256
```

## Step 8 — Verification Checklist

**When to use:** before closing a purchase or teardown.

| # | Check | Pass condition |
|---|---|---|
| 1 | Privacy property and observers written | Ledger entry exists naming observer and control |
| 2 | Provider, merchant, jurisdiction rules checked recently | Dated notes on file with source text hash |
| 3 | Identity and source-of-funds statements truthful | No fabricated fields anywhere in the chain |
| 4 | Optional merchant data minimized, required verification intact | No optional fields sent; required fields accurate |
| 5 | Funding, device, network, account, delivery, refund linkages understood | No shared identifiers across engagements |
| 6 | No threshold avoidance, prohibited counterparty, mule, stolen credential, third-party identity | Single honest transaction per purchase |
| 7 | Receipts, approvals, tax records, recovery info encrypted and access-controlled | 0600/0700 modes, encrypted at rest |

```bash
# Final gate: verify ledger integrity and permission hygiene before teardown
sha256sum -c ./secure/ledger.sha256
stat -c '%a %n' ./secure ./secure/ledger.csv
```
