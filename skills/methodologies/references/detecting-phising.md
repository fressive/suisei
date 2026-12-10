## Domain Variation Enumeration

**When to use:** You own or defend a brand/domain and want to enumerate lookalike domains an attacker could register to impersonate it. Effective only for typos/similar names; useless against wholly unrelated domains.

1. Enumerate permutations of the target domain.
   ```bash
   dnstwist -d example.com
   ```
2. Generate candidate URL/domain variants (homophones, combos).
   ```bash
   urlcrazy --help
   urlcrazy -d example.com -t 3
   ```
3. Resolve the candidate list to see which are registered and which host live IPs.
   ```bash
   for d in $(cat candidates.txt); do
     ip=$(dig +short "$d" A | head -1)
     [ -n "$ip" ] && echo "$d $ip"
   done
   ```
4. Include homoglyph/IDN lookalikes (mixed Latin/Cyrillic scripts) in the candidate set; check punycode form.
   ```bash
   python3 -c "print('example.com'.encode('idna').decode())"
   ```
5. Enumerate 1-bit flips of the domain string as well as whole-domain permutations.
   ```bash
   python3 - <<'EOF'
   d = "microsoft.com"
   for i in range(len(d)):
       for b in range(8):
           c = chr(ord(d[i]) ^ (1 << b))
           if c.isalnum() or c == '.':
               print(d[:i] + c + d[i+1:])
   EOF
   ```
6. Store the resulting list as a monitored asset set; refresh daily (cost: seconds).

## DNS NXDOMAIN Log Mining

**When to use:** You have DNS resolver logs and want early warning of users typing typo'd domains before an attacker registers them.

1. Export resolver query logs (syslog, dnsmasq, CoreDNS, cloud resolver query logs).
2. Filter for NXDOMAIN responses on brand-similar names.
   ```bash
   jq -r 'select(.status=="NXDOMAIN") | .query' dns.log | sort | uniq -c | sort -rn | head -50
   ```
3. Cross-reference NXDOMAIN names against the permutation list from Domain Variation Enumeration.
4. Sinkhole or pre-block high-frequency NXDOMAIN brand names per policy; alert on first occurrence.
5. Track repeat lookups over time — repeated NXDOMAIN often precedes registration and campaign launch.

## Host and Service Profiling of Suspicious Domains

**When to use:** You have a candidate domain list and need to know whether it is live, serving a credential form, or running a phishing kit.

1. Probe HTTP/HTTPS (and common phishing-kit ports such as 3333 for GoPhish).
   ```bash
   for d in $(cat candidates.txt); do
     for p in 80 443 3333; do
       timeout 5 bash -c "echo > /dev/tcp/$d/$p" 2>/dev/null && echo "$d:$p OPEN"
     done
   done
   ```
2. Capture the landing page and look for a login form mirroring the brand's real one.
   ```bash
   curl -sk -D headers.txt -o body.html https://suspicious-example.com/
   curl -sk -D headers-https.txt -o body-https.html http://suspicious-example.com/
   ```
3. Detect a GoPhish instance on port 3333.
   ```bash
   curl -s http://suspicious-example.com:3333/ | head -40
   ```
4. Screenshot for the operator's evidence trail.
   ```bash
   cutycapt --url=https://suspicious-example.com/ --out=shot.png
   ```
5. Check registration age of every discovered domain (see Domain Age via RDAP) — newer domains carry more risk.
6. Manually browse any form that resembles the brand's; look for mail-relay/credential-capture behaviours before submitting anything.

## Continuous Monitoring and Login-Form Similarity

**When to use:** You want to detect a clone the moment it goes live, and you can host a signature set of your real login forms.

1. Snapshot your legitimate login forms as reference material.
   ```bash
   wget -q -O legit-login.html https://www.example.com/login
   ```
2. Crawl the suspicious domain and extract forms.
   ```bash
   wget -q -O suspect.html https://suspicious-example.com/
   grep -oiE '<form[^>]*>|<input[^>]*>' suspect.html > suspect-forms.txt
   ```
3. Compare extracted forms to the reference using fuzzy hashing.
   ```bash
   ssdeep suspect.html legit-login.html
   ```
4. Confirm clone behaviour by sending junk credentials; a phishing form will forward them to the real brand domain.
   ```bash
   curl -sk -i -X POST https://suspicious-example.com/login \
     -d 'user=canary@example.invalid&pass=Zq7-NotAReal-Password'
   ```
5. Schedule the whole sweep (DNS, ports, forms) every day; re-scan sibling subdomains of each suspicious domain.
   ```bash
   for d in $(cat candidates.txt); do subfinder -d "$d" -silent >> subdomains.txt; done
   ```
6. Check open ports on the IPs behind suspicious domains for other tooling instances.

## Favicon and Web Fingerprint Hunting

**When to use:** You want to find phishing pages that reuse a brand's favicon, including hosts you never enumerated.

1. Compute the Shodan-compatible MurmurHash3 favicon hash of the brand icon.
   ```python
   import base64, requests, mmh3
   url = "https://www.paypal.com/favicon.ico" # change to your brand icon
   b64 = base64.encodebytes(requests.get(url, timeout=10).content)
   print(mmh3.hash(b64)) # e.g., 309020573
   ```
2. Pivot on the hash in Shodan.
   ```
   http.favicon.hash:309020573
   ```
3. Use the Censys favicon hash fields for the same pivot.
4. Generate dorks with community tooling instead of hand-rolling.
   ```bash
   favfreak -i https://www.paypal.com/favicon.ico
   favfreak -s 309020573
   ```
5. Treat every match as a lead only: verify page content, TLS cert, and domain age before acting — favicons are widely reused.
6. Combine favicon pivot with domain-age and keyword heuristics to raise precision.

## URL Telemetry Hunting (urlscan.io)

**When to use:** You want historical screenshots, DOM, and TLS metadata of submissions mentioning your brand, including clones you never resolved.

1. Query the search API for brand mentions excluding your own domains.
   ```bash
   curl -s 'https://urlscan.io/api/v1/search/?q=page.domain:(/.*yourbrand.*/%20AND%20NOT%20yourbrand.com)%20AND%20date:>now-7d' \
   -H 'API-Key: ' | jq '.results[].page.url'
   ```
2. In the UI use: `page.domain:(/.*yourbrand.*/ AND NOT yourbrand.com AND NOT www.yourbrand.com)`.
3. Restrict to a time window by appending `AND date:>now-7d`.
4. Find sites hotlinking your assets.
   ```
   domain:yourbrand.com AND NOT page.domain:yourbrand.com
   ```
5. Pivot on TLS fields to spot fresh certs on lookalikes: `page.tlsIssuer`, `page.tlsValidFrom`, `page.tlsAgeDays`.
6. Note `task.source` values such as `certstream-suspicious` to tie findings back to CT monitoring.

## Domain Age via RDAP

**When to use:** You need to prioritise triage and flag newly registered domains (NRDs).

1. Query RDAP for a specific domain and pull the registration event.
   ```bash
   curl -s https://rdap.verisign.com/com/v1/domain/suspicious-example.com | \
   jq -r '.events[] | select(.eventAction=="registration") | .eventDate'
   ```
2. Use the generic redirector for any TLD.
   ```bash
   curl -s https://www.rdap.net/domain/suspicious-example.com | jq
   ```
3. Compute age in days from the registration date to now.
   ```bash
   d=$(curl -s https://rdap.net/domain/suspicious-example.com | jq -r '.events[]|select(.eventAction=="registration")|.eventDate')
   echo $(( ( $(date -u +%s) - $(date -u -d "$d" +%s) ) / 86400 )) days old
   ```
4. Tag domains into age buckets (<7 days, <30 days, older) and sort the triage queue by bucket.

## TLS/JA4 Fingerprints for AiTM Proxies

**When to use:** You suspect credential phishing backed by an Adversary-in-the-Middle reverse proxy (e.g. Evilginx) and want network-side signal.

1. Log TLS/HTTP client fingerprints (JA3, JA4, JA4S, JA4H) at egress.
   ```bash
   # example: tshark field extraction from a capture
   tshark -r capture.pcap -Y "tls.handshake.type==1" -T fields -e tls.handshake.ja4
   ```
2. Alert only on known-bad fingerprint values, as a weak signal; confirm with page content and domain intel.
3. Record TLS certificate metadata for every lookalike host found via CT or urlscan: issuer, SAN count, wildcard usage, validity window, NotBefore.
   ```bash
   echo | openssl s_client -connect suspicious-example.com:443 -servername suspicious-example.com 2>/dev/null | \
   openssl x509 -noout -issuer -dates -ext subjectAltName
   ```
4. Correlate cert metadata with DNS age and hosting geolocation.
5. Treat fingerprints as enrichment only — proxies rotate fingerprints and randomise/obfuscate behaviour.

## Keyword Domains and Certificate Transparency Hunting

**When to use:** Phishers register the brand inside a longer domain (e.g. `paypal-financial.com` for `paypal.com`); CT logs expose the registered identity before the site is live.

1. Search CT logs for the brand keyword with date and CA filters.
   ```bash
   curl -s 'https://crt.sh/?q=%25paypal%25&output=json' | jq -r '.[].name_value' | sort -u
   ```
2. Apply the same query in Censys, filtering on certificate `not_before` date and issuer CA such as Let's Encrypt.
3. Use crt.sh's Matching Identities field to compare identities issued for the real domain against suspicious ones.
4. Filter CT output by issuance date and CA; treat every keyword hit as a lead, not proof.
5. Score and triage CT hits by: new-domain status, unknown/untrusted registrar, privacy-proxy WHOIS, very recent NotBefore.
6. Maintain an allowlist of your own domains and brands to suppress noise.
7. Real-time CT monitoring via CertStream plus a scorer.
   ```bash
   certstream
   ```
   ```bash
   git clone https://github.com/0xdan/phishing_catcher.git && cd phishing_catcher && python3 phishing_catcher.py
   ```
8. Alert on non-standard file-extension TLDs such as `.zip` and `.mov`; combine with brand keyword and NRD age for precision.

## Newly Registered Domains by TLD

**When to use:** You want the fresh-registration feed for your TLD and to filter it for brand keywords.

1. Pull new registrations for the TLD of interest.
   ```bash
   whoxy --api-key $WHOXY_KEY --domain example --tlds com net --new
   ```
2. Filter the feed for brand keywords and known lure file extensions.
   ```bash
   whoxy --api-key $WHOXY_KEY --domain example --tlds com net --new | grep -iE 'brand|paypal|\.zip|\.mov'
   ```
3. Accept the limitation: registered-domain keyword filters miss phishing hosted on subdomains where the keyword is absent from the registered domain.
4. Cross-check the filtered set against CT and urlscan results to confirm active hosting.
5. Route survivors into the Domain Age via RDAP buckets for triage ordering.
