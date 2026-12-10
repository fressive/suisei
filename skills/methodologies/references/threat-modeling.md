# Threat Modeling — Field Playbook

## Scope note

This playbook converts threat modeling from a design-time exercise into a pre-engagement and mid-engagement procedure for an autonomous assessment agent. The output of every phase is a structured artifact (JSON/YAML) that other agent phases consume: it defines *what to attack, in what order, and under what preconditions*.

Prerequisites across all phases:

- Scope definition signed off (CIDRs, domains, out-of-scope list, rate limits, test windows).
- Working directory with per-target evidence store; all raw tool output kept under `evidence/<target>/`.
- Write access to the client report repository.
- For version-conditioned steps: authenticated access to the admin panel or a leaked API key, because version fingerprinting alone is never sufficient to trigger a payload.

---

## Phase 1 — Scope, assets, and constraints

**When to use:** Always, at engagement start and again after any scope change or newly discovered host.

1. Record the authorized target set as machine-readable input. Create `scope.yaml`:

```yaml
target: example.com
in_scope:
  - 93.184.216.34
  - api.example.com
out_of_scope:
  - "*.cdn.example.net"
  - "10.0.0.0/8"
test_window: "2025-01-14 22:00Z/2025-01-15 04:00Z"
rate_limit_rps: 20
allowed_techniques:
  - no_dos
  - no_social_engineering
  - password_spray_max_attempts: 3
```

2. Derive the initial asset inventory from passive sources before touching the target:

```bash
subfinder -d example.com -silent -o evidence/example.com/subs.txt
assetfinder --subs-only example.com | sort -u >> evidence/example.com/subs.txt
sort -u evidence/example.com/subs.txt | grep -E '\.example\.com$' > evidence/example.com/subs_in_scope.txt
```

3. Resolve every in-scope name to addresses and confirm ownership before active probing:

```bash
dnsx -l evidence/example.com/subs_in_scope.txt -a -resp -o evidence/example.com/resolved.txt
whois 93.184.216.34 | grep -Ei 'orgname|netname|country'
```

4. Flag **out-of-scope neighbors** immediately: any resolved IP whose whois netname does not match the client. Exclude it and record the exclusion reason — this prevents both scope violation and wasted effort.

5. Detect scope expansion signals (CNAME to third-party hosts, cloud provider targets, exposed dev environments) and add them to `scope.yaml` only after human confirmation. Do not probe them speculatively.

6. Build the **business asset register** — the assets whose loss actually hurts the client. This is the ranking key for every later phase:

| Field | Example | Source of truth |
|---|---|---|
| asset | customer billing DB | client questionnaire |
| data_class | PII, payment tokens | client questionnaire |
| business_process | checkout, login, refund | app observation |
| value | high / medium / low | client questionnaire |
| asset_id | AST-003 | generated |

---

## Phase 2 — Attack-surface enumeration to seed the model

**When to use:** After scope is fixed, before drawing any diagram. Every element in the DFD must correspond to an observed or evidenced artifact.

1. Liveness and technology fingerprinting across all common service ports:

```bash
httpx -l evidence/example.com/subs_in_scope.txt -ports 80,443,8080,8443,8000,3000,5000,9090 -status-code -title -tech-detect -web-server -follow-redirects -o evidence/example.com/live.txt
```

2. Full port sweep on hosts confirmed in scope (single sweep, then no repeat scans):

```bash
nmap -sV -sC -p- --open --min-rate 1000 -T4 -oN evidence/example.com/nmap-full.txt 93.184.216.34
```

3. Service enumeration on discovered open ports:

```bash
nmap --script http-enum,http-title,ssl-cert,smb2-security-mode -p 80,443,445,3306,5432,27017,6379 93.184.216.34
```

4. Endpoint and parameter discovery (this produces the "process" inventory and the route map):

```bash
katana -u https://example.com -d 4 -jc -kf all -o evidence/example.com/katana.txt
ffuf -u "https://example.com/FUZZ" -w /usr/share/seclists/Discovery/Web-Content/common.txt -mc all -fc 404 -o evidence/example.com/ffuf-root.json -of json
ffuf -u "https://example.com/FUZZ" -w /usr/share/seclists/Discovery/Web-Content/raft-medium-directories.txt -recursion -recursion-depth 2 -o evidence/example.com/ffuf-deep.json -of json
```

5. Harvest parameters, headers, and technology hints for later abuse cases:

```bash
nuclei -l evidence/example.com/live.txt -tags tech,exposure,config -json -o evidence/example.com/nuclei-tech.json
curl -skI https://example.com/ | tee evidence/example.com/headers.txt
```

6. Read the API surface (if present) — OpenAPI/Swagger is the highest-yield single artifact for attack modeling:

```bash
curl -sk https://example.com/swagger.json -o evidence/example.com/swagger.json
jq -r '.paths | keys[]' evidence/example.com/swagger.json
jq -r '.paths | to_entries[] | .key as $p | .value | to_entries[] | "\(.key|ascii_upcase) \($p) \(.value|keys|join(","))"' evidence/example.com/swagger.json
```

7. Authenticated enumeration, if credentials exist. Unauthenticated views understate the model by an order of magnitude:

```bash
curl -sk -H "Authorization: Bearer $TOKEN" https://example.com/api/v2/me -o evidence/example.com/me.json
```

8. Classify each discovered element into the model vocabulary now (see Phase 3), so enumeration and modeling stay coupled:

| Class | Observation examples |
|---|---|
| Actor | anonymous internet user, partner API key, employee SSO, CI runner |
| Process | login form, checkout API, admin panel, background worker, webhook consumer |
| Store | Postgres, Redis, S3 bucket, local disk, third-party SaaS |
| External dependency | payment gateway, OAuth provider, email/SMS relay |

---

## Phase 3 — Constructing the data-flow diagram

**When to use:** Immediately after Phase 2, and again whenever a new process or store is discovered.

1. Draw the diagram with strict notation. Use these fixed semantics in every deliverable:

| Symbol | Meaning | Draw it when |
|---|---|---|
| Rectangle | Process (web server, API, function, worker) | a service handles input |
| Dashed vertical line | Trust boundary (network segment, auth realm, tenant) | privilege/segment changes |
| Solid arrow | Data flow (with protocol + method + data class) | data crosses a process |
| Cylinder | Store (database, cache, object store) | data is persisted |
| Human figure | Actor (person or non-human client) | an entity initiates flows |
| Open padlock / red dashed line | Public exposure point | reachable without credentials |

2. Annotate every arrow with four fields — a flow without them cannot be threat-modeled:

```
source → destination | protocol/method | data class | auth required?
```

Example rows to produce:

| Source | Destination | Protocol | Data class | Auth |
|---|---|---|---|---|
| Actor | login form | HTTPS POST | credentials | no |
| login form | auth service | HTTPS POST | credentials | no |
| auth service | sessions store | TCP | session token | service creds |
| checkout API | payment gateway | HTTPS | PAN token | API key |
| webhook consumer | partner endpoint | HTTPS | order payload | HMAC |
| admin panel | billing DB | SQL | PII | service creds |

3. Bound the diagram to the scope. Elements outside `scope.yaml` are drawn as external dependencies and are **not** attacked, even if they are the weakest link.

4. Identify trust boundaries explicitly by enumeration, not by assumption. Each boundary is a candidate privilege-transition point:

```bash
# coarse segment map
nmap -sn -PR 93.184.216.0/24 -oN evidence/example.com/seg.txt
# exposed services on non-standard ports often mark a boundary
awk '/^[0-9]+\/tcp/ {print $1, $4}' evidence/example.com/nmap-full.txt | sort -u
```

5. Redraw the diagram whenever enumeration adds a process. A stale diagram is worse than none: it produces untested hypotheses.

---

## Phase 4 — Threat enumeration per element (STRIDE)

**When to use:** For every element in the diagram, element by element. Work the diagram, not the technology.

1. Apply the category set per element type. This table is the enumeration matrix:

| Element | Applicable STRIDE categories | Primary attack surface |
|---|---|---|
| Actor (unauthenticated) | Spoofing, Repudiation, Information Disclosure, DoS | auth endpoint, session handling, rate limiting |
| Actor (authenticated, low priv) | Elevation of Privilege, Repudiation, Information Disclosure | session fixation, IDOR, missing authz checks |
| Actor (authenticated, admin) | Elevation of Privilege, Repudiation, Information Disclosure | admin-only functions, secret handling, audit log gaps |
| Process (public-facing) | Tampering, Information Disclosure, DoS, Elevation of Privilege | input validation, injection, file handling, deserialization |
| Process (internal) | Spoofing, Tampering, Elevation of Privilege | lateral auth, service creds, trust of internal calls |
| Data flow (unencrypted / to internet) | Information Disclosure, Tampering, Spoofing | TLS config, cert validation, plaintext creds |
| Store | Information Disclosure, Tampering, Elevation of Privilege | access control, default creds, encryption at rest, backup exposure |
| External dependency | Spoofing, DoS, Information Disclosure | webhook verification, redirect allowlists, third-party key trust |

2. For each candidate threat, record it as a structured record with enough fields to become a test:

| Field | Purpose |
|---|---|
| threat_id | stable identifier, e.g. THR-014 |
| element | diagram element id |
| stride | category |
| description | attack narrative in one sentence |
| precondition | required access, config flag, version, budget |
| entry_point | concrete URL/host/protocol |
| test_procedure | the exact action the agent will take |
| evidence | where the result is written |
| impact_if_true | business consequence tied to `asset_id` |

3. Express preconditions precisely. Reject threat records whose precondition is "maybe". Good versus bad:

| Reject | Accept |
|---|---|
| "user enumeration possible" | "precondition: no rate limit on `POST /login`; test: compare response length and body for 6 random vs 6 registered users; 50 attempts in 60s" |
| "old version might be vulnerable" | "precondition: banner reports `Apache/2.4.29`; test: `curl -skI` path traversal on `/cgi-bin/`; expected 403/404 on patched build" |
| "SSRF maybe" | "precondition: `GET /api/fetch?url=` accepts external host and no allowlist; test: request `http://169.254.169.254/latest/meta-data/` and record status/body length" |

4. Convert version sightings into conditional tests. Version is only ever a *filter*:

```bash
# extract product/version facts
grep -Ei 'Server:|X-Powered-By:|^ *[a-z-]+/.*http' evidence/example.com/headers.txt
whatweb -a 3 https://example.com --log-json=evidence/example.com/whatweb.json
jq -r '.[].plugins' evidence/example.com/whatweb.json 2>/dev/null
```

5. Add a DREAD/severity score to each threat so the test queue is ordered (see Phase 5).

---

## Phase 5 — Prioritization and test ordering

**When to use:** After threat enumeration, before spending test budget. Ordering is what makes an autonomous run finish inside the window.

1. Score each threat with DREAD, each dimension 1–10, total 50 max:

| Dimension | Question | 1 point when | 10 points when |
|---|---|---|---|
| Damage | how bad if it works? | cosmetic | full data/control compromise |
| Reproducibility | how reliably does it fire? | rare/intermittent | deterministic, 100% |
| Exploitability | how easy for an outsider? | needs rare setup | single unauthenticated request |
| Affected users | how many subjects? | one admin | all customers |
| Discoverability | how easy to find? | needs deep knowledge | visible in default config |

2. Overlay three hard modifiers, each applied as a multiplier on the DREAD total:

| Modifier | Condition | Effect |
|---|---|---|
| Asset criticality | `asset.value == high` and impact maps to it | ×1.5 |
| Blast radius | flow crosses a trust boundary or reaches a Store | ×1.5 |
| Precondition cost | requires credentials/paid access/non-trivial time | ×0.5 |

3. Order the queue by final score, then execute strictly in order. Rules for the runner:

```bash
# maintain the queue as a JSONL file, one threat per line
jq -c '.' threats.jsonl | sort -t: -k1 > /dev/null   # sanity check only
# process one threat at a time, write result next to it
while read -r t; do echo "$t" | jq -r '[.threat_id, .test_procedure] | @tsv'; done < threats.jsonl
```

4. Budget rules the agent must obey:

- Cap concurrent requests per host at the agreed `rate_limit_rps`.
- Never execute a DoS-class threat even when it scores highest.
- Never execute a threat whose precondition is unverified.
- Retire threats whose entry point has already been proven closed; write the negative evidence, not silence.

5. Record negative results as first-class evidence. Each threat ends in exactly one of: confirmed / not reproducible / blocked by precondition. "Blocked by precondition" is a legitimate terminal state and must be written down with what was missing.

---

## Phase 6 — Risk-centric deep dive (PASTA-style attack modeling)

**When to use:** For high-value assets where a single vulnerability would dominate the assessment, or when the threat list is broad and needs narrowing to realistic attacker paths.

1. Define the attack objective as a business statement, not a bug class: "an external actor obtains another customer's order history including addresses".

2. Decompose the application into the elements already inventoried in Phase 2; do not re-discover.

3. Map threat actors to the diagram actors with capability profiles:

| Actor | Capability | Access | Reach |
|---|---|---|---|
| anonymous | internet, one IP | none | public endpoints |
| credentialed user | internet | low-priv account | own + adjacent resources |
| partner | internet | API key for tenant B | tenant B flows |
| insider | LAN | service account | internal stores |

4. For each actor, walk the attack tree from their entry points to the objective, marking every privilege transition encountered:

```
anonymous → login form → [T1 auth bypass] → session token → [T2 IDOR on /api/orders/{id}] → order PII
```

5. For each node in the tree, select the matching test and its precondition:

| Node | Test | Precondition |
|---|---|---|
| login bypass | credential stuffing / password spray | ≤3 attempts per account, non-production lockout disabled |
| session issuance | token entropy, expiry, fixation check | none |
| IDOR | object id swap on adjacent ids | any authenticated account |
| privilege escalation | role field tampering | low-priv account |

6. Validate the path end-to-end before declaring success: proof must show reachability to the objective asset, not merely a vulnerable-looking response.

```bash
# IDOR style validation: adjacent identifiers, own session only
curl -sk -H "Authorization: Bearer $LOWPRIV_TOKEN" https://example.com/api/orders/100001 -o evidence/ THR-014-a.json
curl -sk -H "Authorization: Bearer $LOWPRIV_TOKEN" https://example.com/api/orders/100002 -o evidence/THR-014-b.json
diff <(jq -S 'del(.session,.meta)' evidence/THR-014-a.json) <(jq -S 'del(.session,.meta)' evidence/THR-014-b.json)
```

7. Rank resulting attack paths by steps-to-objective and by whether they cross a trust boundary, then report the shortest complete path.

---

## Phase 7 — Tooling for model construction and rendering

**When to use:** When the deliverable must be a diagram or a maintained threat register rather than a text report.

| Tool | Role | Invocation |
|---|---|---|
| OWASP Threat Dragon | open-source diagramming + threat register with STRIDE suggestions; web and desktop builds | desktop CLI flags vary by build — verify with `threatdragon --help`; typical usage `threatdragon --open model.td` |
| Microsoft Threat Modeling Tool | STRIDE-driven diagram and mitigation tracking, Windows desktop | GUI; diagram files are `.tm7`/`.xml`; run headlessly via `ThreatModelingTool.exe <model.tm7>` for validation passes |
| SpiderSuite | cross-platform crawler for attack-surface mapping and endpoint discovery | GUI crawler; use its export to seed Phase 2, not as the source of truth |
| `nmap`, `httpx`, `katana`, `ffuf`, `nuclei` | enumeration that populates the diagram | see Phase 2 commands |
| `jq` | reshape tool output into the model schema | see schema below |

1. Keep the machine-readable register authoritative; the diagram is generated from it. Store both in `model/`:

```bash
ls model/
# model/model.json   -> diagram + threats
# model/diagram.svg  -> rendered output
# model/threats.jsonl-> one threat record per line
```

2. Regenerate the diagram after every threat-state change so it never drifts:

```bash
jq -s '.' model/threats.jsonl > model/threats.json
node scripts/render-model.mjs model/model.json model/diagram.svg
```

---

## Phase 8 — Output schema and reporting

**When to use:** At the end of every run and when handing off to another agent phase.

1. Emit the model in a fixed schema so downstream phases can consume it without parsing prose:

```json
{
  "target": "example.com",
  "generated_at": "2025-01-15T00:00:00Z",
  "assets": [{"asset_id": "AST-003", "name": "billing DB", "value": "high", "data_class": ["PII"]}],
  "elements": [
    {"id": "EL-07", "type": "process", "name": "checkout API", "public": true},
    {"id": "EL-02", "type": "actor", "name": "anonymous user"},
    {"id": "EL-11", "type": "store", "name": "orders store"}
  ],
  "flows": [
    {"id": "FL-03", "from": "EL-02", "to": "EL-07", "protocol": "HTTPS", "data_class": "credentials", "auth": false}
  ],
  "boundaries": [{"id": "TB-01", "between": ["EL-02", "EL-07"], "reason": "internet exposure"}],
  "threats": [
    {
      "threat_id": "THR-014",
      "element": "EL-07",
      "stride": "elevation_of_privilege",
      "description": "IDOR on order retrieval exposes other customers' order PII",
      "precondition": "any authenticated low-privilege account",
      "entry_point": "GET /api/orders/{id}",
      "test_procedure": "request adjacent order ids with own token, diff normalized bodies",
      "dread": {"damage": 8, "reproducibility": 9, "exploitability": 7, "affected_users": 9, "discoverability": 8},
      "score": 41,
      "status": "confirmed",
      "evidence": "evidence/THR-014-a.json"
    }
  ]
}
```

2. Every confirmed threat must carry a reproducible command block. Example deliverable entry:

```
Threat: THR-014 — IDOR on GET /api/orders/{id}
Precondition: valid low-privilege account (obtained via signup flow)
Impact: AST-003 order PII, 9 affected users
Command:
  curl -sk -H "Authorization: Bearer $TOKEN" https://example.com/api/orders/100002
Result: HTTP 200, body contains address_line1 belonging to a different account
```

3. Report unmet preconditions explicitly in a separate section so the client can enable the next round of testing:

| Threat | Blocked by | What is needed |
|---|---|---|
| THR-021 | admin MFA | an account with MFA enrolled, or a test bypass window |
| THR-033 | admin interface only | network path to the management VLAN |

4. Name the model artifacts in the report appendix: diagram, threat register, asset register, and the score-ordered test queue with results.

---

## Selection of methodology

**When to use:** When the engagement has no inherited methodology, or when scoping the modeling effort for time-boxed runs.

| Methodology | Fits | Effort | Agent suitability |
|---|---|---|---|
| STRIDE | element-by-element threat enumeration | low | best default; maps directly to per-element test generation |
| DREAD | scoring and ordering existing threats | low | use as the priority layer on top of STRIDE |
| PASTA | risk-centric, business-objective-driven deep dive | high | use for one or two critical assets, not the whole estate |
| VAST | continuous modeling in CI/DevOps flows | medium | use when the client wants the model maintained as code |
| OCTAVE | organizational risk, not application level | very high | out of scope for application-level agent runs |
| Trike | audit-oriented, mixed offensive/defensive workshops | medium | low automation value |

Rule of thumb: STRIDE to enumerate, DREAD to order, PASTA only where a business-critical asset justifies it.

---

## Completion checklist

- [ ] `scope.yaml` written; out-of-scope neighbors excluded and logged.
- [ ] Asset register complete with `value` and `data_class` per asset.
- [ ] Enumeration artifacts stored per target under `evidence/<target>/`.
- [ ] Diagram covers every discovered process, store, actor, and flow.
- [ ] Every arrow annotated with protocol, data class, and auth requirement.
- [ ] Trust boundaries enumerated as numbered elements.
- [ ] Every threat has an explicit precondition; unverifiable preconditions removed.
- [ ] Threats scored and ordered; DoS-class threats excluded from execution.
- [ ] Each threat ends in confirmed / not reproducible / blocked, with evidence path.
- [ ] `model/model.json`, `model/threats.jsonl`, and the rendered diagram regenerated from the register.
- [ ] Report includes reproducible commands per confirmed finding and a list of blocked tests with enablement requirements.
