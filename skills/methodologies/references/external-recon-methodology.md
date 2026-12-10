# External Recon Field Playbook

Operational procedure for expanding a client scope from one brand name into companies, IP space, domains, subdomains, cloud assets, and leak material. Execute stages in order; each stage's output seeds the next.

Preconditions for every stage: written authorization naming the parent company and the subdomain of assets covered; an output directory per target; a list of permitted scan windows and rate limits; API keys configured in `~/.config/amass/config.ini`, `~/.config/subfinder/config.yaml`, `~/.config/sudomy.api` where a tool requires them.

---

## Corporate tree expansion (acquisitions)

**When to use:** Scope says "everything belonging to company X" but no entity list exists. You need subsidiary names before any ASN or domain work.

1. Build the acquisition/subsidiary list from primary sources:
   - Crunchbase acquisitions tab for the parent.
   - Wikipedia company page, acquisitions section.
   - SEC/EDGAR filings and investor-relations pages for public registrants.
   - Companies House (UK) for UK-incorporated entities.
   - OpenCorporates and the GLEIF LEI database for global trees.
2. Record each entity with a normalized legal name, jurisdiction, and any separate brand/domain.
3. Keep the entity list in a flat text file; it becomes an input to the ASN, reverse-whois, and tracker pivots below.
4. Re-run this stage whenever a pivot surfaces a new organization name (e.g., a certificate subject with an unfamiliar entity).

---

## ASN and IP range discovery

**When to use:** You know the company name or an IP and need the owned address space to find hosts and domains inside scope.

1. Search the company name, IP, or domain on bgp.he.net or ipinfo.io.
2. Cross-check the RIR for the region to pull netblocks and WHOIS: AFRINIC (Africa), ARIN (North America), APNIC (Asia), LACNIC (Latin America), RIPE NCC (Europe).
3. Look up org-owned ranges via ASNLookup (limited free API tier).
4. Automate where needed (low confidence — verify every prefix before scanning):

```
amass intel -org tesla
amass intel -asn 8911,50313,394161
```

5. Use BBOT to aggregate ASNs per scan:

```
bbot -t tesla.com -f subdomain-enum
```

6. Sanity-filter prefixes: cloud and transit ASNs (AS16509 AMAZON, AS3356 LEVEL3, AS13335 CLOUDFLARE, AS15169 GOOGLE) are almost never client-owned scope. Exclude them before any port scanning.

---

## Reverse DNS enumeration

**When to use:** You have owned IP ranges and need names of hosts inside them, including names never seen in certificate logs.

Precondition: PTR records must exist. Without them this yields nothing.

1. Point queries at the client's own resolver first, then at public resolvers.

```
dnsrecon -r -n
dnsrecon -d facebook.com -r 157.240.221.35/24
dnsrecon -r 157.240.221.35/24 -n 1.1.1.1
dnsrecon -r 157.240.221.35/24 -n 8.8.8.8
```

2. Scale to large ranges with massdns and dnsx for reverse lookups and enrichment.
3. Cross-check with SecurityTrails (historical DNS is a paid plan; current PTR is free-tier).
4. Feed every new hostname into the subdomain and takeover checks below.

---

## Reverse WHOIS pivoting (loop)

**When to use:** A whois record exposes org name, address, email, or phone. Any of those fields may appear in other registries' records, expanding scope.

1. Extract every distinctive field from the initial whois: organisation name, registrant email, phone, street address, registrar, admin email.
2. Query reverse-whois services per field:

| Service | Access |
|---|---|
| ip.thc.org | Free, web + API |
| viewdns.info/reversewhois/ | Free |
| reversewhois.io | Free |
| whoxy.com | Free web; paid API |
| reversewhois.domaintools.com | Paid |
| drs.whoisxmlapi.com/reverse-whois-search | 100 free searches |
| domainiq.com | Paid |
| securitytrails.com | Free tier for current DNS; reverse/historical paid |
| whoisfreaks.com | 500 free API credits on signup |

3. Automate with DomLink (requires a whoxy API key) or amass:

```
amass intel -d tesla.com -whois
```

4. Repeat the loop for each newly discovered domain. Two to three passes typically saturate.

---

## Tracker ID pivoting

**When to use:** Two pages show the same analytics or ad account ID — likely the same team. Also a way to confirm a candidate asset belongs to the same estate.

1. Extract tracker IDs (Google Analytics, AdSense, and equivalents) from known pages.
2. Search by ID on Udon, BuiltWith, Publicwww, SpyOnWeb.
3. On StackScan (paid; no free plan advertised) pivot on any served asset — a script path, self-hosted bundle name, or the host an asset loads from — to list every site carrying it.
4. Confirm ownership of a single candidate domain with the per-domain tech lookup:

```
curl -H "Authorization: Bearer $TOKEN" -H "X-Tenant-Id: $WORKSPACE" \
"https://api.stackscan.com/v1/tech-lookup/domains/lookup?domain=tesla.com"
```

Asset pivoting is web-only; the API covers per-domain lookup only.

---

## Favicon hash pivoting

**When to use:** You need other hosts running the same stack. Favicon hashes cluster hosts that share an application, template, or appliance.

1. Compute the target hash (MMH3 over the base64-encoded favicon bytes):

```python
import mmh3
import requests
import codecs

def fav_hash(url):
    response = requests.get(url, timeout=10)
    favicon = codecs.encode(response.content, "base64")
    fhash = mmh3.hash(favicon)
    print(f"{url} : {fhash}")
    return fhash
```

2. Discover hosts with the same hash using favihash:

```
cat my_targets.txt | xargs -I %% bash -c 'echo "http://%%/favicon.ico"' > targets.txt
python3 favihash.py -f https://target/favicon.ico -t targets.txt -s
```

3. Pivot on the hash in search engines:

```
shodan search org:"Target" http.favicon.hash:116323821 --fields ip_str,port --separator " " | awk '{print $1":"$2}'
```
```
icon_hash="116323821"
```

4. Scale hash collection with httpx (`httpx -l targets.txt -favicon`) and pivot in Shodan/Censys.
5. Validate every candidate before reporting:
   - Treat the hash as an indicator, not proof; MMH3 is compact, collisions and reused icons are common.
   - Probe beyond `/favicon.ico`: framework/build paths, `manifest.json`, `browserconfig.xml`, `site.webmanifest`, `apple-touch-icon*`, inline data URLs, HTML `<link rel="icon">` tags.
   - Static assets often stay reachable behind WAF/SSO/IdP — request the icon directly and review `ETag`, `Last-Modified`, redirects, cache headers.
   - Corroborate with title, HTML/body hash, response headers, TLS certificate subject/SANs, product components, exposed ports.
   - Cluster by HTML/body hash: a consistent template strengthens the fingerprint; mixed templates suggest a generic or shared icon.
   - A hash appearing across unrelated signatures, ports, and products may be a honeypot or placeholder.
   - Compare against a nonexistent path such as `/_favicon_probe_`; matching hosting or parking responses explain a shared icon.
   - Bootstrap product/CPE mapping from Nuclei detection rules and public favicon-hash datasets.
   - Remember the coverage gap: CDN-fronted, SNI-routed, anycast, and domain-only surfaces are missing from Shodan-like datasets.

---

## Copyright / unique string pivoting

**When to use:** Pages share an organization-unique string (copyright line, company legal name, footer ID) that a search engine can match across hosts.

1. Extract candidate strings from known pages: copyright line, legal entity, internal app IDs, error-page identifiers.
2. Search the string across engines and Shodan:

```
shodan search http.html:"Copyright string"
```

3. Confirm each hit resolves to client-owned infrastructure before adding to scope.

---

## Certificate Transparency correlation

**When to use:** You need sibling domains, especially ones with no DNS. Also to detect freshly issued names.

1. Query CT logs directly:

```
curl -s "https://crt.sh/?q=%25.$1" \
| grep -oE "[\.a-zA-Z0-9-]+\.$1" \
| sort -u
```

2. Query Cert Spotter (`https://sslmate.com/certspotter/`), Censys (`https://search.censys.io/`), and Chaos (`https://chaos.projectdiscovery.io/` with chaos-client).
3. Correlate issuance timestamps: a shared cron-driven renewal (for example a certbot job reloading nginx) causes bursts of issuance across unrelated hostnames on the same server, revealing co-tenancy.

```
# /etc/crontab
37 13 */10 * * certbot renew --post-hook "systemctl reload nginx"
```

4. Treat "same CT issuance window" as a clustering signal, not proof of shared ownership.

---

## DMARC-based subdomain discovery

**When to use:** Many subsidiaries publish DMARC records under a shared reporting domain, exposing a block of undisclosed names.

1. Look up the DMARC record and its `rua`/`ruf` organizational domains.
2. Enumerate hosts sharing that DMARC configuration:
   - `https://dmarc.live/info/google.com`
   - `https://github.com/Tedixx/dmarc-subdomains`
   - dmarcian (commercial)

---

## Passive DNS / historical DNS

**When to use:** You need orphaned records — dead hostnames still resolving, or old IPs pointing at abandoned cloud resources.

1. Query passive DNS for current and historical records:
   - `https://securitytrails.com/` (historical DNS/IP is a paid plan)
   - `https://www.domaintools.com/platform`
   - `https://docs.domaintools.com/dnsdb/`
2. For each historical IP, reverse-resolve and check whether the address is still in a client range.
3. Historical-only names are the highest-value takeover candidates; see the takeover section.

---

## Shodan and TLS certificate pivoting

**When to use:** You know the organisation name and want every host it operates, including names absent from DNS.

1. Search by organisation:

```
shodan search org:"Tesla, Inc."
```

2. Pull the TLS certificate of the main site, extract the Organization name, then search certificates across known hosts:

```
shodan search ssl:"Tesla Motors"
```

3. Inspect TLS certificate subjects and SANs of every found host for unexpected domains.
4. Use sslsearch for bulk certificate scanning.

---

## DNS zone transfer

**When to use:** Always attempt. A successful AXFR is a reportable finding and yields the complete zone.

1. Attempt against every authoritative nameserver for every domain:

```
dnsrecon -a -d tesla.com
```

2. On success, record the finding and the full zone; do not enumerate further via brute force against that domain.

---

## Passive subdomain enumeration

**When to use:** First-pass subdomain discovery. Run all of these and union the results.

1. Run the multi-source scanners (configure API keys for best coverage):

```
bbot -t tesla.com -f subdomain-enum
bbot -t tesla.com -f subdomain-enum -rf passive
bbot -t tesla.com -f subdomain-enum -m naabu gowitness -n my_scan -o .
```

```
amass enum [-active] [-ip] -d tesla.com
amass enum -d tesla.com | grep tesla.com
```

```
./subfinder-linux-amd64 -d tesla.com [-silent]
```

```
./findomain-linux -t tesla.com [--quiet]
```

```
python3 oneforall.py --target tesla.com [--dns False] [--req False] [--brute False] run
```

```
assetfinder --subs-only
```

```
sudomy -d tesla.com
```

```
vita -d tesla.com
```

2. Run theHarvester with a wide source set:

```
theHarvester -d tesla.com -b "anubis, baidu, bing, binaryedge, bingapi, bufferoverun, censys, certspotter, crtsh, dnsdumpster, duckduckgo, fullhunt, github-code, google, hackertarget, hunter, intelx, linkedin, linkedin_links, n45ht, omnisint, otx, pentesttools, projectdiscovery, qwant, rapiddns, rocketreach, securityTrails, spyse, sublist3r, threatcrowd, threatminer, trello, twitter, urlscan, virustotal, yahoo, zoomeye"
```

3. Query the free APIs directly:

```
curl https://ip.thc.org/tesla.com
```

```
curl https://anubisdb.com/anubis/subdomains/tesla.com | jq -r ".[]"
```

```
rapiddns(){
curl -s "https://rapiddns.io/subdomain/$1?full=1" \
| grep -oE "[\.a-zA-Z0-9-]+\.$1" \
| sort -u
}
rapiddns tesla.com
```

```
crt(){
curl -s "https://crt.sh/?q=%25.$1" \
| grep -oE "[\.a-zA-Z0-9-]+\.$1" \
| sort -u
}
crt tesla.com
```

```
gau --subs tesla.com | cut -d "/" -f 3 | sort -u
```

```
python3 SubDomainizer.py -u https://tesla.com | grep tesla.com
```

```
python subscraper.py -u tesla.com | grep tesla.com | cut -d " " -f
```

```
shodan domain
shodan search "http.html:help.domain.com"
```

```
export CENSYS_API_ID=...
export CENSYS_API_SECRET=...
python3 censys-subdomain-finder.py tesla.com
```

```
python3 DomainTrail.py -d example.com
```

4. Use bug-bounty scope data as a source of names: activedns.net, chaos.projectdiscovery.io, chaospy, and the scope lists at `https://github.com/projectdiscovery/public-bug-bounty-programs`.
5. Collect historical DNS/TLS subdomains (SecurityTrails current data on the free tier; historical is paid).

---

## DNS brute force

**When to use:** Passive sources are exhausted. Precondition: a subdomain wordlist and a set of trusted resolvers.

1. Build the wordlist from common sources:
   - `https://gist.github.com/jhaddix/86a06c5dc309d08580a018c66354a056`
   - `https://wordlists-cdn.assetnote.io/data/manual/best-dns-wordlist.txt`
   - `https://localdomain.pw/subdomain-bruteforce-list/all.txt.zip`
   - `https://github.com/pentester-io/commonspeak`
   - `https://github.com/danielmiessler/SecLists/tree/master/Discovery/DNS`
2. Build the resolver list. Download candidates from `https://www.wirewiki.com/dns-servers/all.txt` and filter with dnsvalidator, or use a pre-validated set:

```
https://raw.githubusercontent.com/trickest/resolvers/main/resolvers-trusted.txt
```

3. Brute force. massdns is fastest but yields false positives; shuffledns and puredns handle wildcards.

```
sed 's/$/.domain.com/' subdomains.txt > bf-subdomains.txt
./massdns -r resolvers.txt -w /tmp/results.txt bf-subdomains.txt
grep -E "tesla.com. [0-9]+ IN A .+" /tmp/results.txt
```

```
gobuster dns -d mysite.com -t 50 -w subdomains.txt
```

```
shuffledns -d example.com -list example-subdomains.txt -r resolvers.txt
```

```
puredns bruteforce all.txt domain.com
```

```
aiodnsbrute -r resolvers -w wordlist.txt -vv -t 1024 domain.com
```

4. Resolve wildcard DNS before trusting results: request a random label under the domain; if it resolves, treat all hits as wildcards.

---

## Permutation generation (second round)

**When to use:** After passive + brute force, existing subdomains imply naming patterns (`dev-`, `-api`, `env`, regions) worth expanding.

1. Generate permutations from the discovered list:

```
cat subdomains.txt | dnsgen -
```

```
goaltdns -l subdomains.txt -w /tmp/words-permutations.txt -o /tmp/final-words-s3.txt
```

```
gotator -sub subdomains.txt -silent [-perm /tmp/words-permutations.txt]
```

```
altdns -i subdomains.txt -w /tmp/words-permutations.txt -o /tmp/asd3
```

2. Resolve permutations with a DNS-aware tool:

```
cat subdomains.txt | dmut -d /tmp/words-permutations.txt -w 100 \
--dns-errorLimit 10 --use-pb --verbose -s /tmp/resolvers-trusted.txt
```

3. altdns can attempt resolution itself, but resolving separately gives cleaner filtering.

---

## Smart permutation generation

**When to use:** Standard permutations miss irregular patterns. regulator learns regex-like rules from confirmed subdomains and generates candidates that actually resolve.

1. Learn rules and generate a candidate list:

```
python3 main.py adobe.com adobe adobe.rules
make_brute_list.sh adobe.rules adobe.brute
```

2. Resolve and filter:

```
puredns resolve adobe.brute --write adobe.valid
```

3. Alternative response-guided fuzzer (DNS-reply-driven synthesis, expands iteratively):

```
echo www | subzuf facebook.com
```

---

## VHost fuzzing

**When to use:** An IP serves multiple sites; names may be hidden from DNS. Also used to reach internal or SSO-gated endpoints by forging the Host header.

1. OSINT first: HostHunter and reverse-IP services for hosts already pointed at that IP.
2. Fuzz the Host header with auto-calibration to filter the default page:

```
ffuf -u http://10.10.10.10 -H "Host: FUZZ.example.com" \
-w /opt/SecLists/Discovery/DNS/subdomains-top1million-20000.txt -ac
```

```
ffuf -c -w /path/to/wordlist -u http://victim.com -H "Host: FUZZ.victim.com"
```

```
gobuster vhost -u https://mysite.com -t 50 -w subdomains.txt
```

```
wfuzz -c -w /usr/share/wordlists/SecLists/Discovery/DNS/subdomains-top1million-20000.txt --hc 400,404,403 -H "Host: FUZZ.example.com" -u http://example.com -t 100
```

```
vhostbrute.py --url="example.com" --remoteip="10.1.1.15" --base="www.example.com" --vhosts="vhosts_full.list"
```

```
VHostScan -t example.com
```

3. Any vhost revealing a route not linked from the frontend is in scope for testing.

---

## CORS-based subdomain discovery

**When to use:** An endpoint reflects `Access-Control-Allow-Origin` for a valid `Origin`, letting you confirm hostnames by their CORS policy alone.

1. Fuzz the Origin header and match on the CORS header:

```
ffuf -w subdomains-top1million-5000.txt -u http://10.10.10.208 -H 'Origin: http://FUZZ.crossfit.htb' -mr "Access-Control-Allow-Origin" -ignore-body
```

2. Note whether the wildcard or reflection is accompanied by `Access-Control-Allow-Credentials: true` — that is a separate, reportable finding.

---

## Bucket / cloud storage brute force

**When to use:** A subdomain points at a bucket-like hostname, or you want to enumerate storage across the estate.

1. Watch discovered hostnames for bucket-shaped names (S3, GCS, Azure blob) at every stage of subdomain enumeration.
2. Build a bucket-name wordlist: company keywords (crypto, wallet, dao, domain name, subdomain names) plus common bucket words.
   - `https://raw.githubusercontent.com/cujanovic/goaltdns/master/words.txt`
   - `https://raw.githubusercontent.com/infosec-au/altdns/master/words.txt`
   - `https://raw.githubusercontent.com/jordanpotti/AWSBucketDump/master/BucketNames.txt`
3. Generate permutations from those words (permutation tooling above).
4. Enumerate and test ACLs with cloud_enum, CloudScraper, cloudlist, or S3Scanner.
5. Extend beyond buckets: look for exposed cloud functions, container registries, and public role/policy artifacts.

---

## Subdomain takeover checks

**When to use:** A name resolves to a cloud provider endpoint with no backing resource — the record is dangling and claimable.

1. For every subdomain (and every passive-DNS-only name), compare the CNAME target against known dangling fingerprints for S3, EC2, Elastic Beanstalk, Heroku, Azure, GitHub Pages, Fastly, Shopify, and similar.
2. For each candidate, confirm the resource really is gone: request the provider's endpoint directly and check for the provider's "no such bucket/app" response rather than a generic 404.
3. Validate the takeover in a controlled way: provision a benign resource matching the claimed service, prove the resolution follows it, then remove it. Only test inside authorized scope.
4. Report the domain and the provider, not a persistent hijack.
5. Check bucket permissions for names that are in scope but not dangling.

---

## Port scanning and service triage

**When to use:** You have candidate IPs and need exposed services.

1. Exclude CDN and transit ranges from active scanning — they are usually out of scope and will trigger abuse complaints.
2. Scan owned ranges and any domain whose IP is not already known to be client-controlled:
   - `nmap`, `masscan`, `shodan` for discovery.
   - `naabu` for fast SYN sweeps feeding into HTTP probing.
3. Confirm that a domain resolving to a non-client IP (shared hosting, SaaS, CDN) is explicitly in scope before scanning it.
4. Run authorized vulnerability scanners where scope permits: Nessus, OpenVAS, Nuclei.
5. For each exposed service, apply the matching service-specific attack playbook.

---

## Credential spraying against discovered services

**When to use:** Port scan found SSH, RDP, FTP, SMTP, or web login panels, and a default/weak credential list is permitted by scope.

1. Prepare default-username/password wordlists matched to the services found.
2. Spray with rate limits and lockout-aware thresholds:

```
brutespray
```

3. Prefer spraying discovered corporate emails (see email harvesting) over generic lists on web logins.

---

## Web server discovery

**When to use:** You need the list of reachable web front-ends to prioritize testing.

1. Probe all discovered domains, subdomains, and in-scope IPs for web ports:

```
cat /tmp/domains.txt | httprobe
cat /tmp/domains.txt | httprobe -p http:8080 -p https:8443
```

2. For fast masscan-based web-port discovery, use the masscan web-oriented approach.
3. Use httpx and fprobe for HTTP liveness and metadata (title, tech, status, IP, CDN detection).

---

## Screenshots and visual triage

**When to use:** Too many web targets to review by hand. Screenshots surface odd endpoints — dev panels, staging hosts, admin consoles, debug pages.

1. Capture screenshots with EyeWitness, HttpScreenshot, Aquatone, Shutter, gowitness, or webscreenshot.
2. Triage the captures with eyeballer to rank targets by likelihood of interesting content.
3. Review titles and visual markers manually before deciding what to test deeply.

---

## Public code review

**When to use:** The company maintains public repositories, or the target stack is open source.

1. Clone and scan the org's public repos plus repos from identified developers.
2. Scan dependencies and source with language-appropriate static analysis and SCA tooling.
3. Use free repo-scanning services (e.g. Snyk) where a full local pipeline is unnecessary.
4. Confirm any finding is reachable in the deployment before reporting.

---

## Email harvesting

**When to use:** You need corporate mailboxes for spraying, phishing pretexts, and breach correlation.

1. Run theHarvester with API access enabled against each domain.
2. Query mail-harvesting APIs on the free tiers:
   - `https://hunter.io/` (free tier)
   - `https://app.snov.io/` (free tier)
   - `https://minelead.io/` (free tier)
3. Validate format and deliverability before use; separate role accounts from named individuals.

---

## Credential leak search

**When to use:** Domains, subdomains, and emails are collected and you want known-compromised accounts.

1. Search the harvested email domains and addresses against breach indexes:
   - `https://leak-lookup.com`
   - `https://www.dehashed.com/`
2. Verify any hit still authenticates before escalating — leaks are often stale or already remediated.
3. Report only the minimum necessary to prove impact (e.g. "account X resets via leaked credential on service Y").

---

## Secret leaks

**When to use:** Credentials may have leaked outside breach-index databases, in public code, or in paste sites.

1. GitHub: use Leakos to download all public repos of the organization and its identified developers, then run gitleaks over them:

```
leakos
```

2. Re-run Leakos against plain URLs too — web pages frequently contain leaked keys.
3. Apply the curated GitHub dork list against the organization account.
4. Pastes: run Pastos to search 80+ paste sites at once:

```
pastos
```

5. Google dorks: run the curated google-hacking-database queries via Gorks:

```
gorks
```

6. Never run the full dork database through an interactive browser — Google will block quickly. Use API-backed or randomized-rate tooling.

---

## Full automated recon pipelines

**When to use:** Time pressure or very large scope; use as a first sweep, then verify manually.

| Tool | Notes |
|---|---|
| `https://github.com/yogeshojha/rengine` | Web UI, multi-stage pipeline |
| `https://github.com/j3ssie/Osmedeus` | Go-based, module-driven |
| `https://github.com/six2dez/reconftw` | Wraps the common toolchain |
| `https://github.com/hackerspider1/EchoPwn` | Older, not actively maintained |

---

## Stage gate checklist

Do not advance to vulnerability testing until each item is satisfied.

| # | Deliverable | Method |
|---|---|---|
| 1 | Entity/subsidiary list | Acquisition research |
| 2 | Owned IP ranges, CDN ranges excluded | ASN + WHOIS |
| 3 | Root domains | Registrant/tld research + CT |
| 4 | Subdomains | Passive ∪ brute force ∪ permutations ∪ vhost ∪ CORS |
| 5 | IPs, non-CDN | DNS resolution + passive DNS |
| 6 | Web servers + screenshots | httprobe/httpx + screenshot tools |
| 7 | Cloud assets | Bucket wordlists + cloud_enum/S3Scanner |
| 8 | Emails | theHarvester + hunter/snov/minelead |
| 9 | Leaked credentials and secrets | leak-lookup, DeHashed, Leakos, Pastos, Gorks |
| 10 | Takeover candidates | Dangling CNAME check on every hostname |
| 11 | Public code findings | Repo review + SCA |

At each stage, re-run every applicable pivot against newly discovered names — a single new domain can expose additional certificate names, passive-DNS relationships, favicon matches, and organization identifiers that were invisible from the original seed.
