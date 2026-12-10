# Crypto Field Playbook

Operational crypto testing and CTF procedures. Identify the primitive and its parameters first, then establish what the attacker controls or observes (oracle, leaked value, nonce reuse, chosen plaintext) before selecting an attack.

## Environment Bootstrap

**When to use:** any task needing symmetric ciphers, RSA/ECC math, or padding-oracle loops.

| Step | Command | Notes |
|---|---|---|
| 1 | `python3 -m venv .venv` | Python 3.9+ |
| 2 | `source .venv/bin/activate` | Re-enter per shell |
| 3 | `python -m pip install pycryptodome gmpy2 sympy pwntools` | pycryptodome, GMP bindings, symbolic math, exploit I/O |
| 4 | `apt-get install -y openssl s3fs hashcat john` | crypto CLI + cracking |

**SageMath** — required for lattice, index calculus, EC, and multivariate attacks. Install per-platform (see official guides); then:

```bash
sage -v
sage script.sage
```

**Verification:**

```bash
python -c "from Crypto.Cipher import AES; print(AES.block_size)"
python -c "import gmpy2; print(gmpy2.version())"
```

## Primitive Triage

**When to use:** first 10 minutes of any crypto challenge, or when handed an unknown blob.

| Signal | Likely primitive | Next step |
|---|---|---|
| 16/24/32-byte block, hex or base64 | AES/DES/3DES | Block-size tests below |
| 8-byte block | DES/3DES/Blowfish | DES-specific attacks |
| Modulus `n`, exponent `e` in file | RSA | Public-key section |
| `-----BEGIN CERTIFICATE-----` | X.509 | TLS section |
| `eyJ` prefix / three dot-separated base64 segments | JWT | Hash/MAC section |
| 8/12-byte repeating XOR output | Repeating-key XOR | Misc section |
| `.pcap` with handshake | TLS | TLS section |

**Actions**

1. Identify encoding layer first — strip base64/hex/base32 before touching crypto.
2. Look for parameters stored alongside ciphertext (IV, nonce, salt, tag, key).
3. Check for a service on localhost that acts as the oracle:
   ```bash
   ss -tlnp
   nc -v 127.0.0.1 1337
   ```
4. Never assume the cipher is what the statement implies; confirm with entropy and block-alignment:
   ```bash
   xxd file.bin | head
   python - <<'EOF'
   import collections,math
   d=open("file.bin","rb").read()
   c=collections.Counter(d); n=len(d)
   print(-sum(v/n*math.log2(v/n) for v in c.values()), n)
   EOF
   ```

## CTF Workflow

**When to use:** generic crypto challenge with unknown goal.

1. Enumerate all inputs the program exposes — ciphertext, nonce, salt, tag, public key, and any error message.
2. Determine whether you control plaintext, ciphertext, key material, or only an oracle.
3. Reproduce the target's exact operations locally in Sage/Python before attacking.
4. Solve in stages: recover plaintext, then recover key, then find the flag format.
5. Write a solver script that talks to the service over a socket or HTTP.
6. Loop until the flag prints; keep the raw exchange for the writeup.

```bash
python - <<'EOF'
import socket
s=socket.create_connection(("127.0.0.1",1337))
print(s.recv(4096))
EOF
```

## Symmetric Cryptography

### AES-ECB Pattern Detection

**When to use:** ciphertext shows repeated 16-byte blocks.

1. Split into blocks and count duplicates.
2. If duplicates exist and no IV is supplied, mode is ECB.

```bash
python - <<'EOF'
d=open("ct.bin","rb").read()
b=[d[i:i+16] for i in range(0,len(d),16)]
from collections import Counter
print(Counter(b).most_common(5))
EOF
```

3. Reconstruct plaintext via a known-plaintext block crib (e.g. PNG header `89504e470d0a1a0a`).

### AES-CBC Bit Flipping

**When to use:** you can submit modified ciphertext and the server decrypts and acts on it.

**Preconditions:** ciphertext, known block layout, and a target byte range you can corrupt.

1. Determine if the server rejects PKCS#7 padding (blocks this attack) or is tolerant.
2. Flip a byte in block *n* to corrupt block *n−1* plaintext, using `Δ = orig ⊕ new`.
3. When `IV` is unknown, flip the same byte position in the IV to corrupt block 0.

```python
from Crypto.Cipher import AES
def flip(data, block, byte, delta):
    i = block*16 + byte
    d = bytearray(data); d[i] ^= delta
    return bytes(d)
```

```bash
python - <<'EOF'
ct=bytes.fromhex(open("ct.txt").read().strip())
orig=ct[16:32]; new=bytes(b ^ 0x01 for b in orig)
print((ct[:16]+new+ct[32:]).hex())
EOF
```

4. Iterate byte-by-byte to inject arbitrary plaintext into the last block.

### AES-CBC Padding Oracle

**When to use:** server distinguishes padding errors from application errors, and you can submit arbitrary ciphertexts.

**Preconditions:** IV control (or use the block before the target), no MAC over ciphertext.

1. Submit random ciphertext; record response (500 vs 200).
2. Build byte 15: try all 256 values, keep the one that yields a valid padding response.
3. Build bytes 14 down to 0 using the recovered plaintext byte.

```python
from Crypto.Util.Padding import pad
IV = bytes.fromhex(input("IV: ").strip())
oracle = lambda ct: send(ct)   # returns True if padding accepted

def decrypt_block(prev, block):
    inter = bytearray(16); pt = bytearray(16)
    for i in range(15, -1, -1):
        for c in range(256):
            cand = bytes(x ^ y for x, y in zip(inter, bytes(a ^ b for a,b in zip(pt, bytes(16)))))
            cand = bytearray(cand); cand[i] = c
            if oracle(bytes(cand) + block):
                pt[i] = c ^ (0x80 if i == 15 else 0x01)
                inter = bytes(a ^ b for a,b in zip(bytes(cand), pt))
                break
    return bytes(pt)
```

4. Skip the first block if the IV is unknown and only later blocks are needed.
5. De-pad and print.

**Shortcut:** use `padding-oracle` scripts (GitHub) or `Crypto.Cipher` + `requests` loop.

### AES-GCM Nonce Reuse

**When to use:** two ciphertexts share a nonce with the same key.

**Preconditions:** two (ciphertext, tag) pairs with identical nonce; keystream reuse breaks confidentiality.

1. Recover keystream: `P1 ⊕ P2 = C1 ⊕ C2` over the overlapping length.
2. Recover the GHASH authentication key `H` from the tag equation, then forge arbitrary messages.
3. Verify by decrypting message 2 with the recovered keystream.

```python
from Crypto.Cipher import AES
keystream = bytes(a ^ b for a, b in zip(c1, c2))
print(bytes(a ^ b for a, b in zip(keystream, p1)))  # recovered plaintext of msg2
```

```bash
python - <<'EOF'
# GHASH key recovery: H = (C*u + pad) / (AAD*u + len)
from Crypto.Hash import CMAC
EOF
```

4. Forge: recompute the tag with the recovered `H` and re-submit.

### ChaCha20 / Salsa20 Nonce Reuse

**When to use:** keystream-reuse pairs from a stream cipher.

1. XOR the two ciphertexts to cancel the keystream.
2. Recover both plaintexts by XORing against the ciphertext pair.

```bash
python - <<'EOF'
c1=bytes.fromhex(""); c2=bytes.fromhex("")
print(bytes(a^b for a,b in zip(c1,c2)).hex())
EOF
```

### RC4

**When to use:** malware or legacy challenges using RC4.

**Preconditions:** key and ciphertext, or known plaintext.

1. Recover keystream: `keystream = C ⊕ P`.
2. Decrypt anything under the same key: `P = C ⊕ keystream`.
3. Note RC4 drops the first ~256 bytes of keystream — skip them if the result is garbage.

```python
from Crypto.Cipher import ARC4
c = ARC4.new(key).decrypt(ct)
```

### DES / 3DES Weak Keys

**When to use:** 8-byte blocks with a known DES key.

**Preconditions:** DES only. (3DES with three distinct keys is not practically breakable.)

1. Test weak keys: `01 01 01 01 01 01 01 01`, `FE FE FE FE FE FE FE FE`, `1F 1F 1F 1F 0E 0E 0E 0E`, and the eight half-key patterns.
2. Decrypt directly once the key is known; the weakness only matters for exhaustive search reduction.

```python
from Crypto.Cipher import DES
for k in ["0101010101010101","FEFEFEFEFEFEFEFE","1F1F1F1F0E0E0E0E","E0E0E0E0F1F1F1F1","1F1F1F1F0E0E0E0E"]:
    pass
```

### TEA / XTEA

**When to use:** 64-bit block ciphers in embedded/malware or CTF code.

**Preconditions:** key (16 bytes) and 64-bit-block ciphertext; often a fixed number of 32 rounds.

1. Implement the standard 32-round Feistel, confirm against known vectors.
2. Decrypt by reversing the round order.
3. If the challenge tweaks delta or round count, brute-force both.

```python
def xtea_decrypt(v, k, rounds=32):
    delta = 0x9E3779B9
    s = (delta * rounds) & 0xFFFFFFFF
    for _ in range(rounds):
        v[1] = (v[1] - (((v[0] << 4 ^ v[0] >> 5) + v[0]) ^ (s + k[(s >> 11) & 3]))) & 0xFFFFFFFF
        s = (s - delta) & 0xFFFFFFFF
        v[0] = (v[0] - (((v[1] << 4 ^ v[1] >> 5) + v[1]) ^ (s + k[s & 3]))) & 0xFFFFFFFF
    return v
```

4. Use bit-rotation-agnostic variants: check for `>>>` vs `>>` and `<<4 ^ >>5` vs `<<5 ^ >>4`.

## Hashes, MACs, and KDFs

### Length-Extension Attacks

**When to use:** server computes `MAC = H(secret || message)` and accepts an appended suffix.

**Preconditions:** secret is a fixed-length prefix, the MAC is a Merkle–Damgård hash (MD5, SHA-1, SHA-256), and the raw digest is exposed (not an HMAC).

1. Compute the internal padding length: `padlen = (64 - len(secret) - 1) % 64`.
2. Guess the secret length by brute force (1–32 bytes), compute `H(secret || message)`.
3. Extend: glue the padded original, then append `suffix` and a forged block.

```bash
python - <<'EOF'
# forge.py
import hashlib, struct
secret=b"guess"; msg=b"known"; suffix=b"&admin=true"
h=hashlib.sha256(secret+msg).digest()
glue=h; gluelen=struct.unpack(">Q",hashlib.sha256(secret+msg).digest()[:0] + b"\x00"*8)[0]
# use hle library for the block transform
EOF
```

4. Recommended tooling: `pip install hle` or `hashpumpy`.

```bash
python - <<'EOF'
import hle
secret=b""; msg=b""
for n in range(1,33):
    h=hashlib.sha256(secret[:n]+msg).digest()
    print(n, h.hex())
EOF
```

5. For HMAC the attack does **not** apply — HMAC hashes the key.

### MD5/SHA-1 Collision / Preimage

**When to use:** challenge demands a collision or a broken hash.

**Preconditions:** MD5 or SHA-1; tool requires a GPU (hashcat) or specialized libraries.

| Goal | Method | Command |
|---|---|---|
| MD5 collision | `md5collision` / `hashclash` | `hashcat -m 10 -a 0 hashes.txt poc.bin` |
| MD5 preimage (short) | `hashcat` dictionary/mask | `hashcat -m 0 -a 0 hashes.txt rockyou.txt` |
| SHA-1 collision | `sha1collision` (SHA-1 is a Shambles target) | `sha1collision --prefix <file> --out out.bin` |
| SHA-1 chosen-prefix | `sha1collider` | `sha1collider --prefix a.bin --suffix b.bin` |

```bash
hashcat -m 0 hashes.txt /usr/share/wordlists/rockyou.txt
hashcat -m 100 hashes.txt /usr/share/wordlists/rockyou.txt   # sha1
```

### Password Hash Cracking

**When to use:** you obtained a hash file from a CTF server, `/etc/shadow`, or a leak.

**Preconditions:** hash format and salt/params. Rule out `$2y$` cost blowups on cheap hardware.

| Hash | hashcat mode | Notes |
|---|---|---|
| MD5 | `-m 0` | unsalted |
| SHA-1 | `-m 100` | unsalted |
| SHA-256 | `-m 1400` | unsalted |
| NTLM | `-m 1000` | unsalted |
| bcrypt `$2y$` | `-m 3200` | expensive, ≤5 chars per GPU-second |
| PBKDF2-SHA256 | `-m 10900` | `-m 10000` for SHA1 |
| Kerberos 23xx | `-m 13100/13200/13300` | AS-REP / TGS |
| Django PBKDF2 | `-m 10000` | |
| scrypt | `-m 15300` | |

```bash
hashcat -m 3200 -a 0 hashes.txt /usr/share/wordlists/rockyou.txt --potfile-disable
john --format=bcrypt hashes.txt --wordlist=/usr/share/wordlists/rockyou.txt
```

1. Always run a small ruleset before brute force: `hashcat -m 0 -a 0 hashes.txt -r /usr/share/hashcat/rules/best64.rule`.
2. Identify the hash type: `hashcat --identify hashes.txt`, `john --list=formats | grep -i passwd`.
3. For big numbers (Django, bcrypt) use `hashcat` with `-O` optimized kernels.

### Weak KDF / Custom Password Check

**When to use:** app implements its own hashing (MD5(password + salt), truncated SHA, `sha1(sha1(x))`).

1. Reproduce the app's exact transform by reading the code.
2. Reproduce the comparison (constant-time or not).
3. Look for truncation to 8 hex chars — reduces the search space to 2³².
4. Look for unsalted MD5 — crack directly.
5. Check for a static salt or a salt equal to the username.

```python
import hashlib
def check(pw, salt, stored):
    return hashlib.md5((pw+salt).encode()).hexdigest()[:8] == stored
```

### JWT Attacks

**When to use:** any `Authorization: Bearer eyJ...` token.

**Preconditions:** the token's header, payload, and signature segments.

1. Decode without verifying:
   ```bash
   echo "$TOKEN" | cut -d. -f1 | base64 -d 2>/dev/null; echo
   echo "$TOKEN" | cut -d. -f2 | base64 -d 2>/dev/null; echo
   ```
2. `alg: none` — strip the signature and try:
   ```bash
   python - <<'EOF'
   import base64,json
   h=base64.urlsafe_b64encode(json.dumps({"alg":"none","typ":"JWT"}).encode()).rstrip(b"=")
   p=base64.urlsafe_b64encode(json.dumps({"sub":"admin","role":"admin"}).encode()).rstrip(b"=")
   print(f"{h.decode()}.{p.decode()}.")
   EOF
   ```
3. Algorithm confusion — server verifies with the RSA public key as an HMAC secret:
   ```python
   import hmac,hashlib,base64,json
   pub=open("pub.pem","rb").read()
   signing_input=b"eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhZG1pbiJ9"
   sig=base64.urlsafe_b64encode(hmac.new(pub,signing_input,hashlib.sha256).digest()).rstrip(b"=").decode()
   print(f"{signing_input.decode()}.{sig}")
   ```
4. Weak HS256 secret — crack with `hashcat -m 16500 jwt.txt wordlist.txt` or `john --format=HMAC-SHA256`.
5. `kid` injection — point `kid` at a known file:
   ```json
   {"alg":"HS256","kid":"../../dev/null"}
   ```
   with an empty secret; or `kid: "/proc/sys/kernel/hostname"`.
6. `jku`/`x5u` redirection — point the server at a host you control hosting the key.
7. RS256→HS256 confusion combined with `kid` pointing to the public key file.

### Hash-Based One-Time Pad / OTP Reuse

**When to use:** challenge with two encrypted messages and a shared key/seed.

1. Recover the keystream from one message using known plaintext (e.g. `"Hello "`).
2. Decrypt the second message with the same keystream.

```bash
python - <<'EOF'
c1=bytes.fromhex(""); p1=b"Hello "
ks=bytes(a^b for a,b in zip(c1,p1))
c2=bytes.fromhex("")
print(bytes(a^b for a,b in zip(c2,ks)))
EOF
```

## Public-Key Cryptography

### RSA Weak Exponent / Small e

**When to use:** `e` is 3 or 17 and no padding, or `m` is small.

**Preconditions:** ciphertext `c`, modulus `n`, and `m³ < n` (or `m^e < n`) for a direct root.

1. Integer cube root:
   ```python
   import gmpy2
   m = int(gmpy2.iroot(c, 3)[0])
   assert pow(m, 3, n) == c
   ```
2. Coppersmith for small `m` with padding: use `sage` and `coppersmith` (`defund/coppersmith`).
3. Verify with `pow(m, e, n) == c`.

### RSA Common Modulus

**When to use:** two ciphertexts under the same `n` with different exponents.

**Preconditions:** `c1` with `e1`, `c2` with `e2`, same `n`, `gcd(e1,e2)=1`.

1. Compute the Bezout coefficients.
2. Recover `m = c1^a * c2^b mod n`.

```python
import gmpy2
e1,e2,c1,c2,n=3,5,0,0,0
a = int(gmpy2.gcdext(e1,e2)[0]); b = int(gmpy2.gcdext(e1,e2)[1])
m = pow(c1,a,n)*pow(c2,b,n) % n
```

3. Note the sign of `a`/`b` may be negative — use `pow(c, -1, n)` in Python 3.8+ for the inverse.

### Wiener's Attack

**When to use:** RSA with small `d` (`d < N^0.25`, typical for `e = 65537` with short keys or faulty keygen).

**Preconditions:** public `(n, e)`.

1. Enumerate convergents of `e/n` with continued fractions.
2. For each candidate `k`, check `(e*d - 1) % k == 0` and derive `phi = (e*d - 1)/k + 1`.
3. Verify `pow(pow(a,e,n), d, n) == a` for random `a`.

```bash
python - <<'EOF'
from sage.all import *
n=0; e=65537
cf=cfrac(e/n)
for k in cf.convergents():
    d = int(k)
    if d==0: continue
    if (e*d-1) % d.denominator() != 0: continue
    phi = (e*d-1)//d.denominator()+1
    if n%phi==0:
        p=int(n//phi); print(p, d)
EOF
```

### RSA Padding Oracle (PKCS#1 v1.5)

**When to use:** server reveals padding validity on raw RSA decrypt.

**Preconditions:** the ability to submit chosen ciphertexts; the server decrypts with a fixed key (no blinding that resets state).

1. Adapt the CBC padding-oracle loop with `00 02 ...` PKCS#1 structure.
2. Use `PaddingWar` / `rsactf` tooling.
3. Bleichenbacher-style: multiply by random `s` to randomize ciphertext, then recover the message byte-by-byte.

### Textbook RSA / CRT Fault Attack

**When to use:** no padding used, or a faulty signature verification reveals a CRT fault.

**Preconditions:** signature `s` where `s = m^d mod n` computed with CRT; verification leaks the faulty branch.

1. Factor `n` from a faulty signature:
   ```python
   g = gmpy2.gcd(s*s - m2, n)   # m2 = m^2 mod n known
   p = g
   ```
2. If `g` is neither 1 nor `n`, you have a factor.

### DSA / ECDSA Nonce Reuse

**When to use:** two signatures sharing the same `k`.

**Preconditions:** two `(r, s)` pairs and the message hashes.

1. Recover the private key:
   ```
   k = (m1 - m2) * (s1 - s2)^-1 mod q
   x = (s1*k - m1) * r^-1 mod q
   ```
2. ECDSA variant with `s1 == s2` and different messages implies `k = (m1-m2)/(s1-s2)` and the same recovery.

```bash
python - <<'EOF'
import gmpy2
q=0; m1=m2=0; s1=s2=0; r=0
k=(gmpy2.invert(s1-s2,q)*(m1-m2))%q
x=((s1*k-m1)*gmpy2.invert(r,q))%q
print(x)
EOF
```

3. Verify by signing a new message and checking against the public key.

### Discrete Log (Small Subgroup / Pohlig-Hellman)

**When to use:** the group order has only small prime factors, or the modulus is smooth.

**Preconditions:** `p`, generator `g`, and `h = g^x`.

```bash
sage -c "
p=0; g=0; h=0
print(discrete_log(Zmod(p), h, g))
"
```

1. Use Pohlig–Hellman when `p-1` factors into small primes.
2. Use `sage` `discrete_log` with `proof=False` only for speed on large groups you have already validated.

### ElGamal / Textbook Diffie-Hellman

**When to use:** DH with small subgroup or attacker-chosen public key.

1. Small subgroup confinement: send `Y = g^k` with `k` chosen so `Y` has small order; solve the resulting DLP in a tiny group.
2. Check `p` for smoothness with `sage factor(p-1)`.

### EC Discrete Log

**When to use:** small curve order or weak curve (supersingular, anomalous).

```bash
sage -c "
p=0; a=0; b=0; G=(0,0); Q=(0,0)
E=EllipticCurve(GF(p),a,b)
print(E.discrete_log(Q))
"
```

**Preconditions:** Sage with mwrank; curve not in the large-prime-factor regime.

## TLS and Certificates

### Enumerate a TLS Service

**When to use:** you have a host:port and need the cipher suite, cert chain, or protocol support.

```bash
openssl s_client -connect target:443 -servername target </dev/null
openssl s_client -connect target:443 -tls1_2 </dev/null
```

1. Dump the certificate and chain:
   ```bash
   echo | openssl s_client -connect target:443 -showcerts 2>/dev/null | openssl x509 -noout -text
   ```
2. Enumerate protocols and ciphers with `testssl.sh`:
   ```bash
   ./testssl.sh --full target:443
   ./testssl.sh --vulnerable target:443
   ```
3. Parse the certificate for the expiry, SANs, issuer, and key size:
   ```bash
   echo | openssl s_client -connect target:443 2>/dev/null | openssl x509 -noout -dates -ext subjectAltName
   ```
4. Enumerate the CA bundle and cross-signing:
   ```bash
   openssl s_client -connect target:443 -showcerts -tlsextdebug </dev/null 2>&1 | grep -i "acceptable"
   ```

### Certificate Pinning Bypass

**When to use:** a client (app, IoT, or a hardened browser build) only trusts a pinned key.

1. Extract the pin from the binary/IPA/APK:
   ```bash
   strings app.apk | grep -i sha256/ -A1
   unzip -p app.apk classes.dex | strings | grep -i "sha256/"
   ```
2. Compare with the live cert's SPKI hash:
   ```bash
   echo | openssl s_client -connect target:443 2>/dev/null | openssl x509 -pubkey -noout \
     | openssl pkey -pubin -outform der | openssl dgst -sha256 -binary | base64
   ```
3. Generate a leaf cert with the same SPKI (reuse the pinned public key), sign it with your own CA, and re-pin the client.

```bash
openssl x509 -in leaf.pem -pubkey -noout > pub.pem
openssl pkey -in leaf.key -pubout -outform pem > pubout.pem
openssl x509 -req -in leaf.csr -CA ca.pem -CAkey ca.key -CAcreateserial -days 3650 -out leaf.pem
```

4. For a client that trusts only a specific SPKI, the signing CA is irrelevant — the pin is on the key.

### Weak TLS Configuration

**When to use:** finding a downgrade path to decrypt traffic.

| Check | Indicator | Impact |
|---|---|---|
| SSLv3 | `openssl s_client -connect h:443 -ssl3` succeeds | POODLE |
| TLS 1.0/1.1 | `-tls1` succeeds | weak CBC suites, BEAST |
| RC4 ciphers | `RC4` in cipher list | keystream bias |
| NULL/EXPORT | `NULL`/`EXPORT` present | plaintext |
| No cert validation | app uses `trustAll` / `InsecureTrustManager` | trivial MITM |

```bash
openssl s_client -connect target:443 -cipher 'NULL:eNULL' </dev/null
openssl s_client -connect target:443 -cipher 'RC4-SHA' </dev/null
```

### Client Certificate Authentication

**When to use:** the server requires a client cert (mTLS).

1. Find a client cert/key pair in the environment or from the client binary.
2. Connect with it:
   ```bash
   openssl s_client -connect target:443 -cert client.crt -key client.key </dev/null
   ```
3. Enumerate what the CA issued if you have the CA:
   ```bash
   openssl ca -in index.txt -text -config openssl.cnf
   ```

### MITM Setup

**When to use:** you need to decrypt TLS from a controlled client.

1. Generate a CA:
   ```bash
   openssl req -x509 -newkey rsa:4096 -nodes -keyout ca.key -out ca.pem -days 3650 -subj "/CN=Test CA"
   ```
2. Generate a leaf for the target and sign it with the CA.
3. Run mitmproxy or a transparent proxy:
   ```bash
   mitmproxy --mode transparent --set ssl_insecure=true -p 8080
   ```
4. Install the CA into the client's trust store (`/usr/local/share/ca-certificates/` + `update-ca-certificates`).

## Cryptography in Malware

### Encoded/Encrypted Configuration

**When to use:** a sample has a blob of high-entropy data or a suspicious config section.

1. Locate the blob (entropy spike per section):
   ```bash
   binwalk sample.bin
   strings -n 6 sample.bin | head -50
   ```
2. Look for a hardcoded key near the blob — a 16/32-byte constant, an RC4 init loop, or an AES key schedule.
3. Test single-byte XOR and repeating-key XOR first:
   ```bash
   python - <<'EOF'
   d=open("blob.bin","rb").read()
   for k in range(256):
        x=bytes(b^k for b in d)
        if b"http" in x or b"{" in x:
            print(k, x[:200])
   EOF
   ```
4. Test the common malware patterns in order:
   ```python
   # RC4 with a hardcoded key
   from Crypto.Cipher import ARC4
   out = ARC4.new(b"hardcoded_key").decrypt(blob)
   # AES-CBC with IV prepended, key = MD5(pass) or SHA256(pass)
   from Crypto.Cipher import AES
   from Crypto.Util.Padding import unpad
   iv, ct = blob[:16], blob[16:]
   out = unpad(AES.new(md5(pass).digest(), AES.MODE_CBC, iv).decrypt(ct), 16)
   ```
5. Brute-force the key from the sample's own strings:
   ```bash
   strings -n 4 sample.bin > strs.txt
   while read -r k; do python -c "..." ; done < strs.txt
   ```

### Malware String Obfuscation

**When to use:** config strings are hidden by simple transformations.

1. Identify the transformation: XOR with a byte, add/sub a constant, byte swap, or custom base64 alphabet.
2. Look for the deobfuscation routine in the disassembly (`xor`/`add` loops over a byte array).
3. Emulate the routine in Python rather than guessing:
   ```python
   def deobf(data, key):  # key = single byte
       return bytes(b ^ key for b in data)
   ```
4. Common custom base64 alphabets:
   ```python
   import base64, string
   std = string.ascii_letters + string.digits + "+/"
   alt = "..." # from the sample
   trans = str.maketrans(alt, std)
   base64.b64decode(data.translate(trans))
   ```

### C2 Traffic Encryption

**When to use:** network captures show encrypted C2 blobs with a periodic beacon.

1. Capture the beacon: `tcpdump -i eth0 -w c2.pcap 'port 443'`.
2. Compare multiple beacons — a fixed prefix or identical length across samples suggests a static key or XOR.
3. Derive the key from known plaintext (HTTP method, known JSON field names, a fixed header).
4. Check for a per-sample key derived from a mutex, campaign ID, or embedded GUID (common in staged loaders).

### Ransomware Crypto Identification

**When to use:** to identify the family and recover keys from a weakness.

| Marker | Family |
|---|---|
| `.locky`, `.zzzzz` | Locky |
| `.cerber3`, `.encrypted`, `.locked` | Cerber |
| `Salsa20` + `ChaCha20` in a Go binary | multiple Go-based ransomware |
| `RSA-2048` + `.id-` extension | CryptoMix / Phobos |
| Note containing `YOUR FILES HAVE BEEN ENCRYPTED` + a `.onion` URL | generic families |

1. Dump strings for the ransom note name and extension list:
   ```bash
   strings -el sample.exe | grep -i -E "decrypt|readme|ransom|onion"
   ```
2. Look for the random extension generator and the key-wrapping call to `CryptEncrypt`/`RSA`.
3. Check for a hardcoded RSA public key modulus (embedded blob) and any leftover key material in the `.rsrc` section.

### Anti-Analysis Crypto

**When to use:** a sample behaves differently under debug/emulation.

1. Detect sandbox-evasion primitives (`IsDebuggerPresent`, `NtQueryInformationProcess`, RDTSC timing, `GetTickCount` deltas, CPUID checks).
2. Detect VM artifacts (registry keys, MAC prefixes `00:0C:29`, `08:00:27`, device names).
3. Bypass by patching the conditional jumps (`je` → `jmp`) or by forcing the check's return value.

```bash
python -m pip install speakeasy-emulator
speakeasy-emulator sample.exe
```

## Miscellaneous

### Repeating-Key XOR

**When to use:** ciphertext is a repeating XOR of a short key over plaintext.

1. Determine the key length with a Hamming-distance or index-of-coincidence scan.
2. Break each key column by frequency analysis (or `crib-drag`).
3. Decrypt:
   ```python
   key = b"secret"
   pt = bytes(b ^ key[i % len(key)] for i, b in enumerate(ct))
   ```

```bash
python - <<'EOF'
from collections import Counter
d=open("ct.bin","rb").read()
for klen in range(1,33):
    cols=[Counter(d[i::klen]).most_common(1)[0][0] for i in range(klen)]
    print(klen, bytes(cols).hex())
EOF
```

### Single-Byte XOR and Caesar/ROT

**When to use:** printable ciphertext, known prefix such as `flag{`.

1. Brute-force the key against known plaintext:
   ```bash
   python - <<'EOF'
   ct=bytes.fromhex("")
   for k in range(256):
       x=bytes(b^k for b in ct)
       if b"flag" in x.lower(): print(k, x)
   EOF
   ```
2. For ROT/Atbash on letters only, check `chr((ord(c)-97+k)%26+97)`.

### Custom Base Encodings

**When to use:** data is not valid standard base64/base32 (bad padding, wrong alphabet, no `=`).

1. Try the alphabets in order: base64 → base85/ascii85 → base32 → z85 → base58 → base62.
   ```bash
   echo "$DATA" | base64 -d 2>/dev/null | file -
   echo "$DATA" | base32 -d 2>/dev/null | xxd | head
   python -c "import base64;print(base64.b85decode(open('d.txt').read().strip()))"
   ```
2. Detect missing padding: `base64.b64decode(s + "="*(-len(s)%4))`.
3. Detect a permuted alphabet: score decodings by printable-ASCII ratio across all 120 possible permutations (or 64 if only the last two are swapped).
4. Check for a reversed string or reversed bytes before decoding.

### Randomness / PRNG Attacks

**When to use:** the "random" values in a challenge come from a weak generator.

1. Identify the generator: Python `random` (Mersenne Twister), `numpy.random`, Java `java.util.Random`, C `rand()`, or `srand(time(NULL))`.
2. Predict a seeded `rand()`:
   ```c
   #include <stdlib.h>
   int main(){ srand(0); for(int i=0;i<5;i++) printf("%d ", rand()); }
   ```
   Brute-force the seed over the likely range and match the observed first output.
3. Recover the Mersenne Twister state from 624 consecutive 32-bit outputs, then predict forwards:
   ```bash
   python -m pip install randcrack
   ```
4. For `srand(time(NULL))`, recover the seed from the known approximate timestamp (search ±1 day).

### Nonce/IV Recovery and Keystream Reuse

**When to use:** the challenge provides ciphertext and a reused IV/nonce across two messages.

1. Detect reuse by comparing the first block(s) of ciphertexts.
2. Recover plaintext by XOR of ciphertexts.
3. If the cipher is AES-CTR, also recover the counter values and decrypt from any offset.

### Hash Length as a Fingerprint

**When to use:** you need to confirm the hash algorithm before attacking.

```bash
python - <<'EOF'
import hashlib
for name in sorted(hashlib.algorithms_available):
    try: print(name, hashlib.new(name).digest_size)
    except Exception: pass
EOF
```

**Actions**
1. Compute the digest size in bytes and match it to the target's output length (32/40/48/64 bytes).
2. Distinguish MD5 vs SHA-1 vs SHA-256 by length alone; distinguish truncation by testing whether the last bytes are constant across many inputs.
3. Confirm with a known vector before committing to an attack.

### Constraints, Encoding, and Cheat Sheets

**When to use:** the task is a lookup rather than an attack.

1. Keep reference tables local: hex↔base64, ASN.1/DER tags, OID lists, RFC 8017 padding blocks, IEEE 1363 EC point formats.
2. Use `openssl asn1parse` to walk a structure:
   ```bash
   openssl asn1parse -inform der -in cert.der -i
   ```
3. Use `xxd -g1` to align bytes against expected magic values.
4. Keep SageMath available for anything algebraic — it removes most hand-rolled big-integer bugs.

### Useful Command Reference

| Task | Command |
|---|---|
| Cipher list per protocol | `openssl ciphers -v 'ALL:eNULL'` |
| Key derivation | `openssl kdf -klen 32 -kdfopt digest:SHA256 -kdfopt pass:pass -kdfopt salt:salt PBKDF2` |
| Random bytes | `openssl rand -hex 32` |
| EC key gen | `openssl ecparam -name prime256v1 -genkey -noout -out ec.pem` |
| Digest a file | `openssl dgst -sha256 file` |
| SPKI hash (pin) | `openssl x509 -pubkey -noout -in c.pem \| openssl pkey -pubin -outform der \| openssl dgst -sha256 -binary \| base64` |
| Big-int math | `python -c "import gmpy2;print(gmpy2.iroot(12345678901234567890, 5))"` |
| Parse DER/OID | `openssl asn1parse -inform der -in blob.der` |
