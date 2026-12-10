# TLS and Certificates Field Playbook

## X.509 Certificate Inspection

**When to use:** Any target exposing TLS — enumerate the certificate chain, find weak/legacy signature algorithms, confirm SAN coverage, and check validity windows.

### Actions

1. Decode the leaf certificate fields.
2. Dump the raw ASN.1 structure to spot non-standard or unexpected extensions.
3. Review at minimum:
   - subject, issuer, Subject Alternative Name (SAN)
   - key usage and extended key usage
   - basic constraints (CA flag) and path-length constraint
   - notBefore / notAfter validity window
   - public-key parameters (type, size) and signature algorithm
4. Flag legacy signature algorithms (MD5, SHA-1) — impact depends on the validator's acceptance rules and trust context.
5. Check whether the leaf's issuer chain terminates in an unexpectedly trusted root (weak/rogue CA signal).

```bash
openssl x509 -in cert.pem -noout -text
openssl asn1parse -in cert.pem
```

### Chain and Trust Anchors

**When to use:** Validating a TLS endpoint's trust posture or a custom client that builds its own trust store.

| Check | Command / Method |
|---|---|
| Full chain presented by server | `openssl s_client -showcerts -connect host:443 -servername host </dev/null` |
| Which certs are trusted locally | `openssl verify -CAfile bundle.pem -untrusted chain.pem leaf.pem` |
| Root store contents | `openssl crl2pkcs7 -nocrl -certfile /etc/ssl/certs/ca-certificates.crt \| openssl pkcs7 -print_certs -noout` |
| Hostname match against SAN | `openssl s_client -connect host:443 -servername host </dev/null \| openssl x509 -noout -ext subjectAltName` |

### Baseline for review (RFC 5280 processing rules)

**When to use:** Auditing a custom TLS stack, a client library wrapper, or a service that terminates TLS itself.

1. Verify the complete chain up to an **explicitly** trusted anchor — never trust user-supplied roots implicitly.
2. Match hostname/service identity against SAN values (dNSName, iPAddress, URI SANs); CN fallback is not acceptable alone.
3. Enforce basic constraints, name constraints, key usage, and extended key usage on every certificate in the path.
4. Reject certificates that are expired or not yet valid.
5. Reject disallowed key types/sizes and disallowed signature algorithms.
6. Bind client-certificate identities to the correct application account and authorization context (do not treat "cert presented" as "authorized").

## Encodings and Containers

**When to use:** Converting between wire formats, handling server-sent `.cer` files, or extracting key material from keystores.

| Format | Contents | Notes |
|---|---|---|
| PEM | Base64 body between `-----BEGIN-----` / `-----END-----` | Textual; may hold key + cert + chain |
| DER | Binary Distinguished Encoding Rules | Raw binary form of the same structures |
| PKCS#7 / CMS (`.p7b`) | Certificates, chains, CRLs | **No private keys** |
| PKCS#12 (`.p12`, `.pfx`) | Private key + certificate + CA chain | Encrypted container, sensitive |

### Actions

1. Normalize a server-provided binary certificate to PEM for tooling.
2. Convert PEM to DER when a consumer requires binary.
3. Extract a PKCS#12 container into PEM for offline inspection.
4. Verify the extracted bundle — ensure no unexpected extra leaf certificates were bundled.

```bash
openssl x509 -in cert.cer -outform PEM -out cert.pem
openssl x509 -in cert.pem -outform DER -out cert.der
openssl pkcs12 -in file.pfx -out out.pem
```

### Handling Rules

- Treat `out.pem` as **sensitive**: without `-nokeys` / `-nocerts` flags the output contains private-key material.
- Prefer keyless extraction when only certificates are needed:

```bash
openssl pkcs12 -in file.pfx -clcerts -nokeys -out certs.pem
openssl pkcs12 -in file.pfx -nocerts -nodes -out key.pem   # only on an isolated, ephemeral host
```

- Delete extracted key material from the target host immediately after analysis; never leave `key.pem` on the target.

### Probing for Container Exposure

**When to use:** Testing whether private material or internal chains are reachable over the network.

1. Attempt to fetch common keystore/chain paths that the application may expose statically.
2. Confirm any downloaded file is a real container (magic bytes) before parsing.
3. Report containers containing private keys as critical.

```bash
file download.bin
openssl asn1parse -inform DER -in download.bin | head -20
```

## Certificate Transparency Recon

**When to use:** During authorized asset discovery — enumerate subdomains and hosts that were issued certificates but may not resolve or are forgotten.

### Actions

1. Search the domain in a CT log aggregator.
2. Extract unique hostnames; filter out wildcard-prefixed noise and known third-party CNAME/SaaS domains.
3. Filter by certificate validity — recent issuance correlates with live deployments.
4. Resolve each hostname and probe the interesting ones (HTTP/TLS) for out-of-scope or shadow services.

```bash
curl -s 'https://crt.sh/?q=%25.example.com&output=json' \
  | jq -r '.[].name_value' | tr '\n' '\n' | sed 's/^\*\.//' | sort -u
```

```bash
# recent issuances only
curl -s 'https://crt.sh/?q=%25.example.com&output=json' \
  | jq -r '.[] | select(.entry_timestamp > "2024-01-01") | .name_value'
```

### CT Findings Worth Reporting

| Signal | Interpretation |
|---|---|
| Wildcard cert + many CT-only names | Enumerated subdomains, some likely decommissioned |
| Cert issued to a host that resolves outside the declared scope | Shadow/orphan infrastructure |
| Internal-looking name (`*.internal`, `*.corp`, `*.local`) in public CT | Internal naming leaked via publicly trusted CA |
| Long-lived cert on a rarely-changed host | Stale issuance policy, low rotation hygiene |

## Hostname and Service Identity Checks

**When to use:** When a service presents a certificate that does not match the requested name, or when a client library is suspected of skipping validation.

### Actions

1. Request the cert with SNI set and without SNI to compare behavior.
2. Confirm the presented leaf's SANs against the intended identity.
3. Test whether the endpoint still serves on the default vhost when SNI is omitted (virtual-host confusion).
4. Check whether a self-signed or unrelated leaf is served when SNI does not match.

```bash
openssl s_client -connect host:443 -servername host </dev/null 2>/dev/null \
  | openssl x509 -noout -subject -issuer -ext subjectAltName

openssl s_client -connect host:443 </dev/null 2>/dev/null \
  | openssl x509 -noout -subject -issuer -ext subjectAltName
```

### Reporting Language for Identity Mismatches

State the exact pair (requested name vs. SANs present) and whether the failure is an outright error or only CN-based. Distinguish:

- **Hard failure**: no SAN at all, SAN present but wrong, or expired.
- **Soft failure**: SANs valid but the identity is not in scope for this service.
- **Not a finding**: an unrelated-but-trusted cert on a shared load balancer where the operator cannot change issuance.

## Weak Protocol and Cipher Configuration

**When to use:** Baseline TLS exposure checks on a scoped host.

```bash
nmap --script ssl-enum-ciphers,ssl-cert -p 443 host
```

### Checklist

| Item | Expectation |
|---|---|
| Protocols | TLS 1.2 / 1.3 only; no SSLv3, TLS 1.0/1.1 |
| Forward secrecy | ECDHE/DHE suites only; no RSA key exchange |
| Renegotiation | Secure renegotiation supported |
| Compression | Disabled (CRIME) |
| OCSP stapling | Present on leaf-serving hosts |
| Certificate chain | Complete; intermediate served |

### Actions

1. Enumerate supported protocols and ciphers.
2. Confirm no deprecated protocol accepts a handshake.
3. Verify the chain is complete (missing intermediate is a common misconfiguration).
4. Note stapling absence as informational unless the deployment is otherwise hardened.

```bash
openssl s_client -connect host:443 -tls1 </dev/null   # expect failure on modern stacks
openssl s_client -connect host:443 -no_ticket </dev/null
```

## Client Certificate Authentication Weaknesses

**When to use:** The target requests a client certificate (mTLS endpoint).

### Actions

1. Confirm the server sends a `CertificateRequest` and list which CAs it accepts.
2. Enumerate the acceptable CA names — a broad or "any CA accepted" policy means no real authentication.
3. Test whether an arbitrary self-signed client cert is accepted (in-scope test account or disposable request only).
4. Check whether the server validates client cert chain to a trust anchor or merely verifies the signature.

```bash
openssl s_client -connect host:8443 -state </dev/null 2>&1 | grep -i 'acceptable\|certificate request'
```

### Finding Templates

| Observation | Finding |
|---|---|
| Server accepts any client certificate | No client authentication — mTLS provides no assurance |
| Server requests cert but proceeds when none supplied | Fallback path bypasses client auth |
| Client identity not bound to account | Authenticated identity can be reused across principals |

## Quick Reference: Command Matrix

| Goal | Command |
|---|---|
| Decode leaf | `openssl x509 -in cert.pem -noout -text` |
| ASN.1 structure | `openssl asn1parse -in cert.pem` |
| SANs only | `openssl x509 -in cert.pem -noout -ext subjectAltName` |
| Validity window | `openssl x509 -in cert.pem -noout -dates` |
| Issuer / subject | `openssl x509 -in cert.pem -noout -subject -issuer` |
| Fingerprints | `openssl x509 -in cert.pem -noout -fingerprint -sha256` |
| Live chain | `openssl s_client -showcerts -connect host:443 -servername host </dev/null` |
| Cert→PEM | `openssl x509 -in cert.cer -outform PEM -out cert.pem` |
| PEM→DER | `openssl x509 -in cert.pem -outform DER -out cert.der` |
| PKCS#12 dump (certs only) | `openssl pkcs12 -in file.pfx -clcerts -nokeys -out certs.pem` |
| PKCS#12 dump (all) | `openssl pkcs12 -in file.pfx -out out.pem` |
| Verify chain | `openssl verify -CAfile bundle.pem -untrusted chain.pem leaf.pem` |
| CT search | `curl -s 'https://crt.sh/?q=%25.example.com&output=json'` |
| Cipher scan | `nmap --script ssl-enum-ciphers,ssl-cert -p 443 host` |
