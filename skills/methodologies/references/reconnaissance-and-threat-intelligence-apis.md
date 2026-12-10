# Reconnaissance & Threat-Intelligence API Field Playbook

Operational guidance for an autonomous recon agent. Confirm current vendor quotas, pricing, and ToS before transmitting customer identifiers. Confirm engagement authorization before querying any target-derived identifier (IP, email, domain, username). Every service below may log the query; treat the target identifier itself as data you are disclosing.

## IP Reputation & Abuse Blocklists

**When to use:** Validate whether an inbound-facing IP is already known-bad before spending time on deeper enumeration; use to triage scan noise vs. deliberate adversary.

1. Pick one service per IP first; chain only when results are contradictory.
2. Query the reputation endpoint; record the raw verdict and the timestamp of the observation.
3. A positive hit on a blocklist is evidence of *reported* activity, not proof of compromise of the target.
4. Escalate to enrichment (below) only if the IP is in scope.

```bash
# Generic reputation probe pattern
curl -s -H "X-Api-Key: $IPREP_KEY" "https://api.example-rep.io/v1/ip/1.2.3.4" | jq .
```

| Service | Query target | Precondition | Notes |
|---|---|---|---|
| Project Honey Pot | IP | Account/API key | Flags suspicious/malicious association |
| FraudGuard | IP | API plan | Duplicate of Project Honey Pot coverage |
| SpamCop | IP | Access varies | Listed for reported spam |
| FortiGuard | Domain / URL / IP | Per-service availability | Categorization, not only reputation |
| EmailRep | Email | Key for bulk | Risk signals for an address |

## Internet Scanner & Exposure Search (Shodan, Censys)

**When to use:** Enumerate live services, banners, TLS certs, and known vulns on in-scope IPs. Use before or instead of broad port scanning to avoid noisy traffic.

1. Confirm the IP/host is in scope before querying the index.
2. Query by IP, then by organization/netblock to find adjacent assets.
3. Extract: open ports, service banners, product versions, certificate names, hostnames.
4. Pulled versions drive version-specific CVE checks; do not assume the banner is accurate.

```bash
# Shodan host lookup
curl -s "https://api.shodan.io/shodan/host/1.2.3.4?key=$SHODAN_KEY" | jq '{ports, hostnames, vulns, data: .data[0].product}'

# Shodan netblock search
curl -s "https://api.shodan.io/shodan/host/search?key=$SHODAN_KEY&query=net:1.2.3.0/24" | jq '.matches[].ip_str'

# Censys search (host index v2)
curl -s -u "$CENSYS_ID:$CENSYS_SECRET" \
  "https://search.censys.io/api/v2/hosts/1.2.3.4" | jq '.result.services[].service_name'

# Censys search by org
curl -s -u "$CENSYS_ID:$CENSYS_SECRET" -G \
  --data-urlencode 'q=services.tls.certificates.leaf_data.names: example.com' \
  "https://search.censys.io/api/v2/hosts/search" | jq '.result.hits[].ip'
```

Preconditions: API key (Shodan plan-dependent; `shodan.io` account), Censys v2 ID+secret. Censys data model and coverage differ from Shodan's — do not merge score/rank semantics.

## GreyNoise (Scanner vs. Background Noise)

**When to use:** Distinguish opportunistic internet-wide scanning from targeted interaction with your asset. High noise during scans; a hit on a monitored IP is a strong prioritization signal.

1. Query the IP; read the classification (`internet_background_noise`, `common_noise`, `suspicious`, `malicious`, `benign`).
2. Ignore `common_noise`/`benign` for prioritization.
3. Use `classification=noise` bulk context queries to size exposure to background scanning.
4. Check community-access terms for non-commercial use.

```bash
curl -s "https://api.greynoise.io/v3/community/$IP" -H "key: $GREYNOISE_KEY" | jq .
curl -s "https://api.greynoise.io/v3/noise/riot" -H "key: $GREYNOISE_KEY" | jq '.classifications[].classification'
```

## Threat-Intelligence Indicator Search

**When to use:** Pivot on an indicator (IP, domain) to find campaigns, malware families, or associated infrastructure.

1. Search the indicator; note confidence/severity fields and observation dates.
2. Extract related indicators (hostnames, URLs, hashes, CIDRs) as new seed list.
3. Feed seeds back into scanner and DNS steps.

```bash
# AlienVault OTX - pulse lookup
curl -s "https://otx.alienvault.com/api/v1/indicators/IPv4/1.2.3.4/general" | jq '{pulse_info, reputation}'
curl -s "https://otx.alienvault.com/api/v1/indicators/domain/example.com/general" | jq '.pulse_info.count'

# IBM X-Force Exchange
curl -s -u "$XFORCE_USER:$XFORCE_KEY" -G \
  --data-urlencode 'ioc=1.2.3.4' \
  "https://api.xforce.ibmcloud.com/ipr/xff" | jq '{score, cats, reason}'

# Intelligence X - search
curl -s -H "x-api-key: $IX_KEY" -G \
  --data-urlencode 'term=example.com' \
  --data-urlencode 'maxResults=10' \
  "https://2.intelx.io/2/search" | jq '.selectors[].selectorvalue'
```

Preconditions: OTX free tier or account; X-Force Exchange account with API credentials (trial tiers vary); Intelligence X access-controlled (tiered). Microsoft Defender Threat Intelligence replaced RiskIQ/PassiveTotal — use Microsoft's current documentation, not legacy PassiveTotal endpoints.

## IP Geolocation & Network Ownership

**When to use:** Decide whether an IP is third-party/CDN/cloud-provider infrastructure before treating it as a valid attack surface or attributing activity to the target.

1. Retrieve ASN, org, country, hosting/datacenter flags.
2. Mark proxy/VPN/Tor as attribution-unreliable.
3. If the IP belongs to a CDN (Cloudflare, Akamai, Fastly), resolve the origin instead — geolocation on a CDN edge IP is meaningless for scoping.
4. Compare two providers when the decision to test affects scope.

```bash
# IPinfo
curl -s "https://ipinfo.io/1.2.3.4/json" | jq '{org, hostname, city, country, anycast}'

# IP2Location.io
curl -s "https://api.ip2location.io/?key=$IP2LOC_KEY&ip=1.2.3.4" | jq '{asn, isp, geolocation, is_proxy, is_datacenter}'

# IPQuery.io
curl -s "https://api.ipquery.io/1.2.3.4" | jq '{isp, location, risk}'
```

Preconditions: IPinfo free tier is rate-limited, `ipinfo.io/{ip}/json` needs no key for basic fields; IP2Location.io quotas are plan-bound; IPQuery.io requires key for full fields and restricts commercial use.

## Domain Infrastructure & Historical DNS

**When to use:** Find origin IPs, related domains, and shared-hosting neighbours when only a domain is known.

1. Pull current A/AAAA/CNAME/MX/NS records.
2. Pull historical resolutions to catch an origin that moved behind a CDN.
3. Historical DNS does **not** reliably defeat CDN/WAF — validate any candidate origin with an HTTP request before treating it as in scope.
4. Reverse-lookup the hosting IP to enumerate co-hosted domains, then filter to relevant brands.

```bash
# SecurityTrails - history + associated domains
curl -s "https://api.securitytrails.com/v1/history/1.2.3.4" -H "APIKEY: $SECURITYTRAILS_KEY" | jq '.records.a'
curl -s "https://api.securitytrails.com/v1/domains/list?ip=1.2.3.4" -H "APIKEY: $SECURITYTRAILS_KEY" | jq '.domains[]'

# NetAPI - domain lookup and compromised checks (no account needed for web/API check)
curl -s "https://netapi.org/api/v1/domain/example.com" | jq .
curl -s "https://netapi.org/api/v1/ip/1.2.3.4/domains" | jq '.domains[]'
curl -s "https://netapi.org/api/v1/compcheck/domain/example.com" | jq .
curl -s "https://netapi.org/api/v1/compcheck/ip/1.2.3.4" | jq .
```

Preconditions: SecurityTrails API key (plan-gated history depth); NetAPI lookups and compromised-check API work without an account, full API access to lookups requires a paid plan. NetAPI's compromised lists cover phishing/sinkholed malware domains and IPs that attacked its honeypot sensors in the last 48 hours — the IP window is short, so re-run rather than cache.

## Subdomain Discovery

**When to use:** Expand a single confirmed domain into a host list for port scanning and certificate analysis.

1. Choose a passive source first (no traffic to the target), then validate.
2. Collect the union of CT-log names, passive DNS, and brute-force results.
3. De-duplicate, resolve, and drop names that do not resolve.
4. Wildcard DNS destroys naive brute force — test a random label first; if it resolves, use a dictionary with an equal-length wildcard check.

```bash
# Certificate Transparency
curl -s "https://crt.sh/?q=%25.example.com&output=json" | jq -r '.[].name_value' | tr '\r' '\n' | sort -u

# subfinder (passive + brute)
subfinder -d example.com -all -silent -o subs.txt

# dnsx resolve + filter
dnsx -l subs.txt -a -resp -silent -o alive.txt

# wildcard check
for i in 1 2 3; do dig +short "a$i$RANDOM.example.com"; done
```

| Tool | Mode | Precondition |
|---|---|---|
| CT logs (crt.sh) | Passive, free | Rate-limited; `?output=json` |
| SecurityTrails | Passive DNS | API key |
| DNSDumpster | Passive + web UI | Web UI; confirm ToS for automation |
| Netcraft | Passive site/hosting intel | Web/paid tiers |
| NMMapper | Online subdomain finder | Web UI |
| subfinder / dnsx | Local passive + resolve | Local tooling, resolvers configured |

## Email & Identity Enrichment

**When to use:** Turn a domain or username into contactable identities and organisational context (mail provider, hosted mail, org size) before assessing phishing exposure or credential reuse.

1. Enumerate likely role addresses (info, support, admin, sales) and validate with an SMTP-level check.
2. Record the mail provider (Google Workspace, Microsoft 365) — it changes the takeover and OAuth-abuse surface.
3. Retrieve org attributes for context only; do not include personal attributes in deliverables.

```bash
# Hunter - domain search + verify
curl -s "https://api.hunter.io/v2/domain-search?domain=example.com&api_key=$HUNTER_KEY" | jq '.data.emails'
curl -s "https://api.hunter.io/v2/email-verifier?email=a@example.com&api_key=$HUNTER_KEY" | jq '.data'

# Clearbit
curl -s "https://person.clearbit.com/v2/combined/find?email=a@example.com" -H "Authorization: Bearer $CLEARBIT_KEY" | jq .
curl -s "https://company.clearbit.com/v2/domains/find/billing@example.com" -H "Authorization: Bearer $CLEARBIT_KEY" | jq .

# FullContact
curl -s "https://api.fullcontact.com/v3/company.enrich" -H "Authorization: Bearer $FULLCONTACT_KEY" \
  -d '{"domain":"example.com"}' | jq '.companyName'
```

Preconditions: Hunter API key with plan request limits; Clearbit access and coverage vary by current product/plan; FullContact requires token and raises privacy obligations for personal data. Handle personal data strictly per authorization and privacy rules.

## Breach & Credential Exposure

**When to use:** Determine whether a known account or domain appears in a breach; scope credential-stuffing risk. Requires explicit written authorization for the target domain.

1. Query the specific email address; record breach names and dates.
2. Query the verified domain to enumerate affected employee addresses.
3. For password presence, use the k-anonymity prefix API — never request plaintext or full-hash.
4. Keep results inside the engagement; do not paste leaked credentials into shared logs or tickets.

```bash
# Have I Been Pwned - domain breach view (verified domain required)
curl -s -H "hibp-api-key: $HIBP_KEY" "https://haveibeenpwned.com/api/v3/breachedaccount/example.com?truncateResponse=false" | jq '.[] | {Name, BreachDate}'

# Have I Been Pwned - Pwned Passwords, prefix only (no key required)
curl -s "https://api.pwnedpasswords.com/range/5BAA6" | grep -i '^5BAA61' | cut -d: -f1

# DeHashed
curl -s "https://api.dehashed.com/search?domain=example.com" -H "Accept: application/json" -H "Authorization: Basic $DEHASHED_KEY" | jq .
```

Preconditions: HIBP API key (paid tier required for verified domain and breach-data access; email queries are rate-limited); DeHashed requires an account, and its data includes plaintext secrets — minimize exposure, rotate anything touched, delete local copies. Pwned Passwords returns hash prefixes only and cannot reveal plaintext.

## Paste & Public Data-Leak Search

**When to use:** Find credentials or internal identifiers that were pasted publicly and indexed.

1. Search the exact term; expect hits for common/noisy values.
2. Treat every hit as unverified — content may be fabricated or outdated.
3. Do not authenticate with discovered credentials; verify only through an approved, logged validation path.
4. psbdmp availability has historically been unstable — verify the service responds before integrating.

```bash
curl -s "https://psbdmp.ws/api/v3/search/email?q=example.com" | jq '.[].data'
```

## Cloud Storage Exposure

**When to use:** Find publicly listed buckets/objects (configs, backups, keys) owned by the target.

1. Search by brand keyword, then by known provider prefixes.
2. Confirm the object/bucket is owned by the target, not merely mentioning it.
3. Only attempt a read of a single object to confirm openness — no bulk listing, no downloads, no writes.

```bash
curl -s -G --data-urlencode 'keywords=example.com' "https://buckets.grayhatwarfare.com/api/v1/buckets" | jq '.buckets[] | {provider, name, size}'
```

Preconditions: GrayHatWarfare bucket search requires provider access/registration; ensure the provider's ToS permits your engagement use.

## Host, Certificate & Brand Portfolio Intelligence

**When to use:** Map which products/sites the brand operates, its CDN/WAF footprint, and where its certificates point.

1. Pull historical stack observations to date technology adoption.
2. Pull current and historical hosting/CDN relationships.
3. Note where a certificate CNAME/SAN reveals a hostname not returned by passive DNS.

```bash
# BuiltWith
curl -s "https://api.builtwith.com/v21/api.json?KEY=$BUILTWITH_KEY&LOOKUP=example.com" | jq '.results'
curl -s "https://api.builtwith.com/v21/api.json?KEY=$BUILTWITH_KEY&LOOKUP=example.com&HISTORICAL=true" | jq '.results'
```

Preconditions: BuiltWith API key; historical data and relationship lookups depend on plan tier. Netcraft provides site/hosting/infrastructure intelligence via web and paid feeds.

## Service Availability & Discontinued Providers

**When to use:** Before building a pipeline step on a vendor, confirm the API still answers.

1. Probe the endpoint with a benign request and check HTTP status plus response shape.
2. Treat HTTP 3xx to a transition notice as unavailable.
3. Remove or gate the step rather than silently returning empty results — an empty result and a dead API look identical downstream.

| Provider | State | Handling |
|---|---|---|
| BinaryEdge | Discontinued | Site redirects to a transition notice; API refuses requests. Treat as unavailable, do not integrate |
| GhostProject | Historical / high risk | Third-party handling of leaked email/password data. Verify availability, legality, authorization; prefer approved breach APIs |
| RiskIQ / PassiveTotal | Legacy | Superseded by Microsoft Defender Threat Intelligence; use current Microsoft docs |
| psbdmp | Unstable | Verify liveness each use |

## Query Sequence for an Autonomous Agent

**When to use:** Fixed ordering so each step consumes the previous step's output and no step leaks traffic before authorization is confirmed.

1. Confirm scope list and authorization; load it into the agent as the sole allowlist.
2. Seed acquisition: domain → subdomain discovery (CT, passive DNS, brute force) → resolve → IP list.
3. IP attribution: geolocation/ASN per IP → classify CDN, cloud, datacenter, third-party → drop out-of-scope third-party IPs from the active-scan set; keep them for attribution only.
4. Passive exposure: Shodan/Censys on retained IPs → ports, banners, versions.
5. Reputation: reputation/OTX/X-Force/GreyNoise per IP → score, prioritize.
6. Identity: email enumeration and enrichment on confirmed domains → mail provider, org context.
7. Breach: domain-scoped breach query, authorization confirmed.
8. Cloud exposure: bucket search by brand keyword → confirm ownership → single-object open check.
9. Active validation: only now, and only against the retained in-scope set — direct requests to origin IPs discovered via historical DNS or certificate SANs, verified as target-owned.
10. Emit findings with the source API, query timestamp, and the raw verdict attached.

## Operational Preconditions Checklist

**When to use:** Before any API call, to avoid wasting an engagement on quota errors or on data you were not authorized to send.

1. Account/key exists for each selected service; key stored in the agent's secret store, never in prompts or logs.
2. Plan tier confirmed for the required feature (history, verified-domain breach, full enrichment, relationship lookups).
3. Rate limits known; cache responses per indicator with a TTL and never re-query the same indicator twice in one run.
4. Query identifiers are limited to in-scope assets; identifiers from out-of-scope third parties (co-hosted domains, other tenants) are not queried.
5. Personal data minimized: no bulk personal-attribute retrieval, no storing of leaked plaintext credentials beyond the report's evidence requirement.
6. Every query logged with provider, indicator, timestamp, and HTTP status; log the fact of disclosure, not the sensitive content where avoidable.
