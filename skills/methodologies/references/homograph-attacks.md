# Homoglyph / Homoglyph Attack Playbook

## Homoglyph substitution in message content

**When to use:** Building an authorised phishing simulation where the subject, body, display name, or link text must survive naive keyword filtering but still read as the impersonated brand to a human.

**Preconditions:** Target has agreed in writing to the simulation; you control the sending infrastructure; Unicode-capable mail client in scope.

**Target characters** (swap per brand, keep ASCII casing structure so the string still "reads" as the real thing):

| Real Latin | Substitute | Code point |
|---|---|---|
| a | а | U+0430 CYRILLIC SMALL LETTER A |
| e | е | U+0435 CYRILLIC SMALL LETTER E |
| o | о | U+043E CYRILLIC SMALL LETTER O |
| p | ρ | U+03C1 GREEK SMALL LETTER RHO |
| c | с | U+0441 CYRILLIC SMALL LETTER ES |
| H | Η | U+0397 GREEK CAPITAL LETTER ETA |
| T | Ꭲ | U+13A2 CHEROKEE LETTER T |
| i | і | U+0456 CYRILLIC SMALL LETTER BYELORUSSIAN-UKRAINIAN I |
| l | ⅼ | U+217C SMALL ROMAN NUMERAL FIFTY |

**Actions**

1. Pick the impersonated brand string and rewrite it, substituting one or more of the characters above.
2. Insert the result into each of the five carrier fields, independently or together:
   - Sender display name
   - Subject line
   - Link text
   - Body copy
   - Fully qualified domain in the href
3. Verify visually that the rendered message is indistinguishable from the brand at100% zoom.
4. Verify logically that the raw bytes differ from the ASCII form:

```bash
python3 - <<'PY'
s = "Ηеlрdеѕk"
print(s.encode('utf-8'))
print(s.encode('utf-8') != s.encode('ascii', 'ignore'))
PY
```

5. Re-open the message in the target's actual mail client and on a phone. Some clients and fonts render the lookalike glyphs as their true Unicode character, which breaks the illusion — if that happens, pick a different substitution.

**Common substitution sets from live campaigns**

| Sample | Substitutions |
|---|---|
| Сonfidеntiаl Ꭲiꮯkеt | Cyrillic С, е, а; Cherokee Ꭲ; Latin small capital ꮯ |
| Ηеlрdеѕk | Greek Η, е, р, е, ѕ, k |
| Urgеnt Аctіon Rеquіrеd | Cyrillic е, А, і, о, е, u |
| Sρօtifս | Greek ρ, օ, Armenianս |

**Unicode blocks that carry the bulk of abuse**

| Script | Range | Example glyph | Looks like |
|---|---|---|---|
| Greek | U+0370–03FF | Η (U+0397) | Latin H |
| Greek | U+0370–03FF | ρ (U+03C1) | Latin p |
| Cyrillic | U+0400–04FF | а (U+0430) | Latin a |
| Cyrillic | U+0400–04FF | е (U+0435) | Latin e |
| Armenian | U+0530–058F | օ (U+0585) | Latin o |
| Cherokee | U+13A0–13FF | Ꭲ (U+13A2) | Latin T |

Lookup any candidate code point in the Unicode code charts before committing to it — blocks beyond the table above also contain usable lookalikes.

---

## Separator-lookalike hostnames

**When to use:** You need a link that renders as a path under a trusted domain while the registrable domain is one you own.

**Preconditions:** You control a domain you are authorised to use as the attacker side (use `attacker.invalid`-style placeholders until the test window opens). You can publish DNS A/AAAA records and obtain a TLS certificate for the full hostname. Many CAs perform no visual-similarity review, so standard issuance usually succeeds — re-check if your CA starts reviewing.

**Mechanism:** In some fonts Hiragana ん (U+3093) reads as `/n` or `/~`. It is a valid DNS label character, so `login.example.comんverify.attacker.invalid` looks like a path under `login.example.com` but registers as `attacker.invalid`.

**Actions**

1. Build the hostname as `<trusted-host><separator-lookalike><apparent-path>.<attacker-domain>`.
2. Confirm the hostname parses as one label, not a path:

```
from urllib.parse import urlsplit
import idna

url = "https://login.example.comんverify.attacker.invalid/"
parts = urlsplit(url)
print(parts.hostname) # login.example.comんverify.attacker.invalid
print(idna.encode(parts.hostname).decode()) # login.example.xn--comverify-nq4h.attacker.invalid
print(parts.path) # /
```

3. Publish DNS for the **complete** hostname (the full A-label, e.g. `login.example.xn--comverify-nq4h.attacker.invalid`), plus the Unicode form as an A-record alias if your tooling supports it.
4. Obtain and deploy TLS for the full hostname.
5. Test the link in the intended mail client and browser. IDN display rules may surface the `xn--` label instead of Unicode — confirm how the target's client renders it and pick a different separator if the punycode leaks through.

**Alternate separator candidates to try:** U+2044 FRACTION SLASH, U+2215 DIVISION SLASH, U+FF0F FULLWIDTH SOLIDUS, U+29F5 REVERSE SOLIDUS OPERATOR, U+27CC MATHEMATICAL FALLBACK OPERATOR. Each must be tested for the "reads as a path separator, is legal in a DNS label" property — not all browsers render them as a slash.

---

## Punycode normalisation for detection

**When to use:** You need to compare or allow-list a hostname against an IDN without ASCII tricks defeating the check.

**Preconditions:** `pip install idna` (or use `python3 -m pip install idna`). Always compare in the A-label form; keep the Unicode form for display and reporting.

**Actions**

1. Normalise any candidate hostname to Punycode before comparing:

```
import idna
hostname = "ρаypal.com" # Greek small rho + Cyrillic small a
puny = idna.encode(hostname).decode()
print(puny) # xn--ypal-9nd08d.com
```

2. Enforce the `xn--` prefix check as a detection trigger on URLs, link text, and mail headers.
3. Also normalise the *display* text and the *href* separately — campaigns frequently show one host and link to another.
4. Log both forms together; the pair (unicode ↔ punycode) is the strongest single indicator.

---

## Mixed-script inspection

**When to use:** Building or validating a detection rule for display names, subjects, URLs, and body text that mixes scripts.

**Preconditions:** Python 3 standard library only (`unicodedata`). Expect false positives on legitimately multilingual content — whitelist known-good scripts per tenant or per field.

**Actions**

1. Iterate every character of the field under inspection.
2. Map each code point to its script name or Unicode block.
3. Alert when more than one script is present, or when a non-Latin script appears where the tenant expects only Latin.
4. Apply to every field independently: `display_name`, `subject`, `url`, `body`, `reply_to`, `Return-Path`, `Received` headers.

```
import unicodedata as ud
from collections import defaultdict

SUSPECT_FIELDS = {
"display_name": "Ηоmоgraph Illusion", # example data
"subject": "Finаnꮯiаl Տtatеmеnt",
"url": "https://xn--messageconnecton-2kb.blob.core.windows.net" # punycode
}

for field, value in SUSPECT_FIELDS.items():
blocks = defaultdict(int)
for ch in value:
if ch.isascii():
blocks['Latin'] += 1
else:
name = ud.name(ch, 'UNKNOWN')
block = name.split(' ')[0] # e.g., 'CYRILLIC'
blocks[block] += 1
if len(blocks) > 1:
print(f"[!] Mixed scripts in {field}: {dict(blocks)} -> {value}")
```

5. Tighten further by checking *confusable* status (UTS #39 confusables) rather than script identity alone — Cyrillic а and Latin a are confusable within one script boundary.
6. Treat "single non-Latin script in an otherwise Latin string" as equally suspicious: a subject in pure Cyrillic impersonating an English brand is a stronger signal than a mixed-script one.

---

## Homoglyph domain enumeration

**When to use:** Proactive discovery and takedown monitoring of lookalike domains; you need a candidate list, not a crafted link.

**Preconditions:** `dnstwist` and/or `urlcrazy` installed; wordlist of the brands you protect; passive DNS / registrar monitoring access for confirmation.

**Actions**

1. Generate permutations with the homoglyph fuzzer:

```bash
dnstwist --fuzzers homoglyph --registrar --registered domainlist.txt -o results.html
```

2. Cross-check with a second generator for coverage:

```bash
urlcrazy --homoglyph example.com
```

3. Filter candidates:
   - Drop exact matches and trivial case variants.
   - Keep anything whose A-label contains `xn--`.
   - Rank by whether the registrable domain differs from the protected brand.
4. Resolve and check registration status; prioritise actively resolved, certificate-backed hosts.
5. Report for takedown, or add to a monitoring feed.

---

## Redirect chain setup

**When to use:** You need the phishing link to pass automated analysis by bouncing the victim through benign or shortener-fronted hops before the credential harvest.

**Preconditions:** At least two hops you control or have permission to use (a shortener account plus a benign-looking landing host). Victim-side sandboxing may short-circuit or block redirects — test in the target's browser profile.

**Actions**

1. Register the "benign" hop with plausible content (blog post, marketing page, login-abuse notice) and no overt credential prompts.
2. Point the shortener or hop at the second-stage host.
3. Serve the final stage from the lookalike or separator-lookalike host.
4. Set a short expiry on the redirector where possible; confirm every hop in the chain logs the click with a timestamp for reporting.
5. Verify the full chain in a browser with redirects expanded, and note the final URL for the report.

**Chain shapes observed in the wild**

| Chain | Purpose |
|---|---|
| branded domain → directory listing → lookalike host → credential page | Blends with legitimate bulk-mailing infrastructure |
| shortener → lookalike host | Hides the destination from static scanners |
| lookalike host → CAPTCHA gate → OTP prompt | Defeats sandbox automation that cannot solve the challenge |

---

## Credential-harvest landing page

**When to use:** The final stage of the simulation, after the redirect chain lands the victim.

**Preconditions:** Explicit written authorisation for the exact credential-capture scope; a defined data-handling and destruction window for captured secrets; agreement on whether the OTP/CAPTCHA stage is in scope.

**Actions**

1. Mirror the real brand's login layout, including favicon, TLS state, and form fields.
2. Use the lookalike domain from the homoglyph or separator technique.
3. Add the anti-analysis layer if the objective is to prove sandbox evasion: a custom CAPTCHA or OTP challenge ahead of the form.
4. Log submissions to an access-controlled sink and record only what the report requires.
5. Destroy captured credentials within the agreed window, and state this in the report.

---

## Detection rules and mitigations

**When to use:** Turning the techniques above into standing controls rather than a one-off campaign.

**Preconditions:** Access to email gateway, SIEM/XSOAR, and DNS/mail-auth configuration.

| Control | Action | Detects |
|---|---|---|
| DMARC/DKIM/SPF | Enforce strict policies (`p=reject`, `r=s`) | Any sender-domain spoofing regardless of glyph choice |
| Mixed-script rule | Alert on >1 script per field | Homoglyph display names, subjects, URLs |
| Punycode rule | Flag `xn--` in link text or href | IDN lookalike domains |
| Display-name/domain mismatch | Quarantine when `display_name` domain ≠ envelope sender domain | Brand impersonation with homoglyph display names |
| Redirect-chain rule | Flag URLs resolving through shortener → registrable-domain change | Redirect obfuscation |
| Brand list | Match against a protected brand corpus after IDNA normalisation | Known-brand homoglyph domains |

**Operator actions**

1. In the mail gateway: enable the mixed-script and `xn--` checks on display name, subject, and links; route hits to quarantine.
2. In the SIEM: emit an alert per hit with the Unicode form, the Punycode form, and the detected script mix.
3. In a XSOAR playbook: on hit, extract the A-label, check against the brand corpus, and auto-escalate if the registrable domain is not protected.
4. Confirm DMARC/DKIM/SPF enforcement is genuinely rejecting, not just reporting — check aggregate report volume against enforcement policy.
5. User guidance for awareness testing: hover links, paste text into a Unicode inspector, distrust URL shorteners, treat unexpected display-name/domain splits as hostile.

---

## Pre-flight validation checklist

| Check | Command / method | Pass condition |
|---|---|---|
| Glyph renders identically in target client | Open message in target client at 100% zoom | No tofu boxes, no visible script mismatch |
| Raw bytes differ from ASCII | `s.encode('utf-8') != s.encode('ascii','ignore')` | True |
| Hostname is a single label | `urlsplit(url).hostname` | Contains the lookalike separator, `parts.path` is `/` |
| A-label is well-formed | `idna.encode(hostname)` | Succeeds without exception |
| Punycode present in link | Inspect href | Contains `xn--` |
| DNS resolves | `dig +short <A-label>` | Returns your IP |
| TLS matches full hostname | `openssl s_client -connect host:443 -servername <A-label>` | Valid chain for the full name |
| Mixed-script rule fires | Run the snippet above | `len(blocks) > 1` |
| Redirect chain resolves end-to-end | `curl -sIL -o /dev/null -w '%{url_effective}\n' <short-url>` | Ends on the authorised harvest host |
