## Passive breach-database search by selector

**When to use:** You hold a single identifier (email, username, phone, IP, hash, domain) from a target and need to know whether it appears in any known dump before spending effort on live exploitation.

**Preconditions:** Authorization to test the target identity; for programmatic access, a registered account on each service (most require an API key; bulk/export and monitoring features are paid tiers).

**Actions:**

1. Choose the service by selector type, then by whether you need the raw value or only a yes/no verdict.
2. Query the web UI first to confirm the selector resolves to the intended person, not a homonym.
3. Escalate to the API only after the manual query, so you do not burn quota on mis-targeted identifiers.
4. Record for each hit: source name, date of exposure, exposed field types, and whether the record still resolves to a live account.
5. Treat every retrieved credential as expired until proven otherwise — validate only against assets inside your authorized scope.

| Selector | Service | Notes |
|---|---|---|
| Email, username, IP, other identifiers | DeHashed | Broadest selector set; monitoring + API available |
| Email | Have I Been Pwned | Breach + paste records; notifications + API |
| IP, CIDR | Intelligence X | Also searches domains, URLs, CIDRs |
| Domain, name, email, phone, URL, IP, hash | WeLeakInfo | |
| Email, username, phone, hash, domain | LeakCheck | New-entry monitoring |
| Email, domain, raw string | LeakRadar | Credential-oriented; monitoring |
| Raw string / cross-breach | Leak-Lookup | Credential exposure monitoring |
| Domain, email, username, password, IP, other | Leaked.domains | Universal search across record types |
| Business email or domain | SpyCloud | Exposed credentials + infostealer identities + stolen session cookies |
| Infostealer logs | InfoStealers | Infected-device logs; new-data monitoring |
| Business email / domain | WhiteIntel | Dark-web monitoring, credential leaks, brand mentions |
| Public docs, companies, people, leak datasets | Library of Leaks | Document/dataset oriented |
| Pastebin dumps | PSBDMP | Paste + dump search, monitoring |

## Corporate identity exposure triage

**When to use:** You need to map a company's employee emails or business identities to build a target list, or you have one corporate email and want to see whether that person is compromised specifically through corporate channels.

**Actions:**

1. Enumerate domain-bound mail identities with a dedicated finder rather than a breach engine.
   - Findemail.io — resolves an email address pattern for a given company name/domain.
2. Check the business email against exposure-intelligence platforms:
   - SpyCloud — credential exposure, infostealer-infected identities, stolen session cookies.
   - WhiteIntel — dark-web and infostealer visibility plus brand mentions.
3. Search the domain (not just the mailbox) to catch sibling accounts.
   - Intelligence X, WeLeakInfo, LeakCheck, Leaked.domains.
4. Triage session cookies separately from passwords: cookie theft implies account takeover without password reuse.
5. Feed confirmed corporate exposures into your target inventory, marking each account as "credential exposed — password reuse unverified".

## Internet scanner and host reputation triage

**When to use:** You have an IP or CIDR that shows scanner activity and need to decide whether it is background noise, a known research scanner, or a target-controlled host.

**Actions:**

1. Look up the IP or CIDR in the GreyNoise Visualizer.
2. Filter by tags, CVEs, and metadata to pull scanner activity correlated with your stack.
3. Classify: benign/research scanner (ignore), unrelated third-party scanner (ignore), or your own/authorized infrastructure (expected).
4. Query by CVE to find hosts exposing the same service version as your target, then compare against your scope list.
5. Do not treat GreyNoise "seen" status as authorization — it is reputation data, not permission.

## Scammer and threat-actor record lookup

**When to use:** A phishing page, disposable mailbox, or crypto wallet appears in a phishing email and you need prior reports or a pivot list of the operator's other identifiers.

**Actions:**

1. Query ScamSearch with the strongest available selector, in this order: crypto address, phone number, email, username, website, profile picture.
2. Collect the operator's other-reported identifiers (alternate emails, usernames, domains, wallet addresses) from the record.
3. Pivot each new identifier back through ScamSearch and through DeHashed / Leak-Lookup for linkable identities.
4. Correlate the cluster with intelligence platforms: Intelligence X for domain/URL pivots, WhiteIntel for dark-web mention.
5. If the cluster intersects your authorized target's brand, escalate to internal fraud/abuse reporting.

## Paste, document, and dataset leak search

**When to use:** You suspect credentials or configuration values were pasted publicly (pastebins, public repos, document dumps) rather than stolen from a breach corpus.

**Actions:**

1. Search PSBDMP for paste content and dump indexes; enable monitoring for new paste matches.
2. Search Library of Leaks for public documents, company material, and packaged leak datasets.
3. Search Leak-Lookup and Intelligence X for the same identifier to confirm whether a paste hit is a mirror of a known breach.
4. Extract any hostnames, usernames, API keys, or internal IPs found in the document; re-test only in-scope targets.
5. Treat a plaintext key found in a public paste as compromised regardless of age — rotate/report per authorization.

## Bulk automation with Leaker

**When to use:** You need to sweep many identifiers (a list of emails, usernames, domains, keywords, or phone numbers) against multiple leak sources at once instead of running each engine by hand.

**Preconditions:** Local install of the Leaker CLI; outbound internet access; awareness that it queries third-party services and may require credentials or tokens for the sources it covers.

**Actions:**

1. Confirm the tool's current selector flags before building a sweep:
   ```bash
   leaker --help
   ```
2. Run a single-identifier probe first to validate output and source selection.
3. Scale to the batch only after the probe returns expected fields and no account bans or rate limits.
4. Rate-limit yourself; sustained parallel queries to the upstream services can get your IP blocked.
5. Normalize output into your tracking sheet: identifier, source, exposure date, exposed fields.

## Handling and safety rules for retrieved leak data

**When to use:** Whenever raw dump records have been collected.

**Actions:**

1. Store raw records in an encrypted, access-controlled location with an expiry date; delete them when the engagement closes.
2. Never paste third-party personal data into third-party tools — no uploading retrieved credentials to online password crackers or validators.
3. Validate credentials only against in-scope assets, using the minimum number of attempts (no spraying outside scope).
4. Do not reuse a retrieved password hash in an offline cracking service; it propagates data and rarely adds value over targeted validation.
5. Report exposed data to the affected vendor rather than exploiting it for access.
