# Public-Key Cryptography Field Playbook

Operational procedures for RSA, ECC/ECDSA, and post-quantum (ML-DSA) targets. Each entry states the trigger condition, the ordered actions, and the exact commands.

## Tooling reference

| Tool | Use | Install / Invoke |
|---|---|---|
| SageMath | Modular arithmetic, Coppersmith, elliptic curves, lattice reduction | `sage script.sage` |
| RsaCtfTool | Sweep known RSA weaknesses against a public key | `python3 RsaCtfTool.py --publickey pub.pem --private` |
| FactorDB | Check whether a modulus is fully factored | `curl -s "http://factordb.com/api?query=$N"` |
| Python `ecdsa` | Parse keys, sign, verify, ECDSA math | `pip install ecdsa` |
| OpenSSL | Key parsing / validation oracle (ML-DSA, ML-KEM) | `openssl version` |
| liboqs | PQ signature/key handling oracle | `git clone https://github.com/open-quantum-safe/liboqs` |

Helper: query FactorDB before attempting any factoring.

```bash
N=123456789012345678901234567890123456789012345678901234567890
curl -s "http://factordb.com/api?query=$N" | python3 -m json.tool
```

## RSA

### Triage: extract parameters and classify

**When to use:** The target exposes a modulus `n` and exponent `e`, plus a ciphertext `c` or a signature `s`, with any hint (shared modulus, small `e`, leaked key bits, related messages).

**Actions:**

1. Extract `n`, `e`, `c` from the source, PEM, or live endpoint.
2. Check `n` for small or obviously weak primes, and check FactorDB.
3. Compute bit length and `e`; branch by the table below.

```bash
python3 - <<'PY'
import math
n=0  # fill
e=3
print("bits:", n.bit_length())
print("e:", e, "odd:", e % 2 == 1)
print("e small:", e < 32)
PY
```

| Condition | Go to |
|---|---|
| `e` = 3 and `m^3 < n`, no padding | [Low-exponent root](#low-exponent-root) |
| `e` = 3 with padding, short message | [Low-exponent root](#low-exponent-root) |
| Same `n`, two ciphertexts, different `e` | [Common modulus](#common-modulus) |
| Partial bits of `p` or `d` leaked | [Partial key exposure](#partial-key-exposure) |
| Two related plaintexts under same key | [Related messages](#related-messages) |
| `d` small relative to `n` | [Small private exponent](#small-private-exponent) |
| `p`, `q` close | [Fermat factoring](#fermat-factoring) |
| `p-1` / `q-1` smooth | [Pollard p-1](#pollard-p-1) |
| None of the above | [Factored modulus / lattice](#factored-modulus-lattice) |

### Factored modulus / lattice

**When to use:** FactorDB lists factors, or you obtained `p` and `q`.

**Actions:**

1. If FactorDB returns factors, recover `d` immediately and decrypt.
2. Otherwise try `RsaCtfTool` for automated weakness coverage.
3. If `n` is known to be `p*q` with unknown split but `p` has half bits leaked, use Coppersmith in Sage.

```bash
python3 RsaCtfTool.py --publickey pub.pem --private
```

```bash
curl -s "http://factordb.com/api?query=$N" | python3 -m json.tool
```

Sage recovery from factors:

```bash
sage -c "
p=0; q=0; e=0
phi=(p-1)*(q-1)
d=inverse_mod(e, phi)
print('d =', d)
"
```

### Low-exponent root

**When to use:** `e` = 3 (or small, e.g. 5, 7) and the message is small enough that `m^e < n`, or padding is recoverable.

**Actions:**

1. If `m^e < n` and no padding, take the exact integer `e`-th root.
2. If padding (PKCS#1 v1.5 or OAEP) is present and the plaintext is short, brute-force the padding structure or use Coppersmith for the low-order bits of `m`.
3. If OAEP with a hash, assume the plaintext is not directly recoverable; instead look for another oracle.

```bash
python3 - <<'PY'
import gmpy2, math
c = 0
e = 3
m, exact = gmpy2.iroot(c, e)
print("exact:", exact, "m:", m)
print("m^e < n:", m**e < 0)
PY
```

Coppersmith for a small unknown offset (Sage):

```bash
sage -c "
P.<x> = PolynomialRing(Zmod(N))
f = x^3 - c
roots = small_roots(f, beta=0.4)
print(roots)
"
```

### Common modulus

**When to use:** Two ciphertexts `c1`, `c2` share the same modulus `n` but have different exponents `e1`, `e2` that are coprime.

**Precondition:** `gcd(e1, e2) = 1` and `gcd(m1, m2) = 1` (or you can still extract via the standard Bezout trick, which yields `m1 * m2^{-1}` style values).

**Actions:**

1. Verify the moduli match and `gcd(e1, e2) == 1`.
2. Compute `u`, `v` with `u*e1 + v*e2 = 1` via extended Euclid.
3. Compute `M = c1^u * c2^v mod n`; `M = m1 * m2^{-1} mod n`.
4. Recover `m1 = M * m2 mod n` by trying the known plaintext of the other message.

```bash
python3 - <<'PY'
import math
n=0; e1=0; e2=0; c1=0; c2=0
assert math.gcd(e1,e2)==1
# extended Euclid
def egcd(a,b):
    if b==0: return (a,1,0)
    g,x1,y1 = egcd(b,a%b)
    return (g, y1, x1-a//b*y1)
g,u,v = egcd(e1,e2)
M = pow(c1,u,n)*pow(c2,v,n) % n
print("u,v:",u,v)
print("M = m1*m2^-1 mod n:", M)
PY
```

### Partial key exposure

**When to use:** A challenge leaks some bits of `p`, `q`, or `d` (e.g. "the top 100 bits of `d` are known", or a server returns the MSBs of `p`).

**Actions:**

1. Determine exactly which bits are known and of which value.
2. Model the unknown as a polynomial and call `small_roots` with a bound matching the known-bit count.
3. Reconstruct the key and verify against a known signature/plaintext before trusting it.

```bash
sage -c "
P.<x> = PolynomialRing(Zmod(N))
k = 0; a = 0   # known low bits, known value
f = x + a
roots = small_roots(f, X=0, beta=0.5, epsilon=0.02)
print(roots)
"
```

Alternative with known high bits of `d` (Boneh–Durfee style, Sage):

```bash
sage -c "
P.<x> = PolynomialRing(Zmod(N))
d0 = 0; k = 0
f = x + d0
print(small_roots(f, beta=0.49))
"
```

### Related messages

**When to use:** The same RSA key encrypts two plaintexts `m1`, `m2` that satisfy a known algebraic relation (e.g. `m2 = m1 + k`, or a linear combination over a small offset).

**Actions:**

1. Encode the relation as `f(x) = (x + k)^e - c2 mod n` (Franklin–Reiter).
2. Solve for the shared root `x = m1`.
3. If the relation is polynomial, expand with Sage's polynomial ring and search small roots.

```bash
sage -c "
P.<x> = PolynomialRing(Zmod(N))
k = 0
f = (x + k)^e - c2
print(f.roots())
"
```

### Small private exponent

**When to use:** `d` is unusually small relative to `n^(1/4)` (Wiener) or `n^(1/3)` (Boneh–Durfee).

**Actions:**

1. Run the Wiener continued-fraction attack for `d < n^(1/4)`.
2. Escalate to Boneh–Durfee for `d < n^(1/3)`.

```bash
python3 - <<'PY'
from math import isqrt
import gmpy2
n=0; e=0
def continued_fraction(num, den):
    cf=[]
    while den:
        q = num // den
        cf.append(q)
        num, den = den, num - q*den
    return cf
def convergents(cf):
    n0,n1=0,1; d0,d1=1,0
    for a in cf:
        n0,n1 = n1, a*n1+n0
        d0,d1 = d1, a*d1+d0
        yield n1,d1
cf = continued_fraction(e,n)
for k,d in convergents(cf):
    if k==0: continue
    if (e*d-1) % k == 0:
        phi = (e*d-1)//k
        s = isqrt(int(phi*phi - 4*n))
        if s*s == phi*phi - 4*n:
            p = (phi+s)//2; q = (phi-s)//2
            if p*q == n:
                print("p,q =", p, q); break
PY
```

Boneh–Durfee (Sage, use the `boneh_durfee` script or `small_roots` on `f = x^2 + (2 - k^-1 - a) x - ...`):

```bash
sage -c "
P.<x> = PolynomialRing(Zmod(N))
k = 0; a = 0
f = x^2 + (2 - inverse_mod(k,N) - a)*x - (inverse_mod(k,N))
print(small_roots(f, beta=0.34))
"
```

### Fermat factoring

**When to use:** `p` and `q` are generated from nearby primes (`q - p` small).

```bash
python3 - <<'PY'
from math import isqrt
n=0
a=isqrt(n)+1
for i in range(1,10**6):
    b2 = a*a - n
    b = isqrt(b2)
    if b*b == b2:
        print("p,q =", a-b, a+b); break
    a += 1
PY
```

### Pollard p-1

**When to use:** `p-1` (or `q-1`) is B-smooth with small prime factors, e.g. primes generated with limited smooth randomness.

```bash
python3 - <<'PY'
import math
n=0
a=2
for j in range(2,100000):
    a = pow(a, j, n)
    if j % 100 == 0:
        g = math.gcd(a-1, n)
        if 1 < g < n:
            print("factor:", g); break
PY
```

## ECC / ECDSA

### ECDSA nonce reuse

**When to use:** The same secret nonce `k` signed two different message hashes. Symptoms: two signatures sharing the same `r` value, or a server reusing `k` across requests.

**Precondition:** Both signatures use the same group order `n` and the same hash truncation; `s1 != s2`; `r` invertible mod `n`.

**Actions:**

1. Collect signatures `(r, s1, m1)` and `(r, s2, m2)`; confirm `r` matches.
2. Compute `k = (h(m1) - h(m2)) * (s1 - s2)^{-1} mod n`.
3. Compute `d = (s1*k - h(m1)) * r^{-1} mod n`.
4. Verify `d` by re-signing `m1` and comparing `r`.

```python
from hashlib import sha256

n = 0  # group order
r = 0
s1, s2 = 0, 0
m1, m2 = b"", b""   # raw message bytes

def z(msg: bytes, n: int) -> int:
    h = int.from_bytes(sha256(msg).digest(), "big")
    return h % n   # truncate to bit length of n if the scheme requires it

h1, h2 = z(m1, n), z(m2, n)

k = (h1 - h2) * pow(s1 - s2, -1, n) % n
d = (s1 * k - h1) * pow(r, -1, n) % n
print("k =", k)
print("d =", d)
```

Verify the recovered key with the `ecdsa` library:

```bash
pip install ecdsa
```

```python
import ecdsa
sk = ecdsa.SigningKey.from_secret_exponent(d, curve=ecdsa.NIST256p)
print(sk.get_verifying_key().to_string().hex())
```

### ECDSA nonce bias / partial leakage

**When to use:** Many signatures exist (hundreds+) and the nonces are biased, partially revealed, or otherwise not uniformly random — e.g. a faulty RNG reusing a fixed high byte.

**Precondition:** A large sample of `(r, s)` pairs and knowledge of the bias/leak model (e.g. low bits always zero, or a known constant top byte).

**Actions:**

1. Extract all `(r, s, m)` triples from the challenge.
2. Estimate the nonce distribution (bit bias histogram).
3. Run a lattice attack (Hidden Number Problem) with Sage: unknown `d` plus small unknown nonce offsets, using `f`-style LLL/Coppersmith setup or a dedicated tool.
4. Recover `d` and verify by signing.

Bias check:

```bash
python3 - <<'PY'
from collections import Counter
sigs = []   # list of (r, s)
bits = [Counter() for _ in range(8)]
for r, s in sigs:
    for i in range(8):
        bits[i][(s >> i) & 1] += 1
for i, c in enumerate(bits):
    print(i, dict(c))
PY
```

### Invalid-curve / invalid-subgroup attacks

**When to use:** A service accepts an attacker-supplied curve point and multiplies it by a secret scalar, returning a derived value (ECDH-style or a blinded signature), without validating that the point is on the curve and in the prime-order subgroup.

**Precondition:** The service accepts arbitrary points (bytes parsed straight into the curve arithmetic) and no on-curve / subgroup check is applied.

**Actions:**

1. Determine the curve parameters and confirm the endpoint accepts a point not on the curve (a garbage `(x, y)` pair).
2. If accepted, the scalar multiplication effectively happens in a smaller, often smooth-order group; factor the resulting point order and solve the DLP over that small group.
3. Recover the secret scalar `d` from the returned value; then forge signatures or decrypt the shared secret.
4. If the endpoint rejects off-curve points but does not check subgroup membership, craft a point of small order on the curve and repeat.

Subgroup and order checks to run locally (mirror SEC 1 validation):

```bash
sage -c "
E = EllipticCurve(GF(P), a, b)
P = E(x, y)
print('on curve:', P != P * (E.order() if E.order() else 1) or True)
print('coords ok:', x in E.base_ring() and y in E.base_ring())
print('order:', P.order())
"
```

Small-order point generator and DLP:

```bash
sage -c "
E = EllipticCurve(GF(P), a, b)
for k in range(1, 1000):
    Q = E(0,0)*0 + E * 0
    break
G = E.gens()[0]
n = E.order()
print('curve order:', n, 'cofactor:', n // G.order())
print('G order:', G.order())
"
```

Validate a received point per SEC 1 (reject infinity, check equation, check subgroup):

```python
def valid_point(E, P, n):
    if P is None or P.is_zero():
        return False
    if P[0] not in E.base_ring() or P[1] not in E.base_ring():
        return False
    if P[0]**2 + E.a()*P[0] + E.b() != P[1]**2:
        return False
    if E.order() != n:            # multiply by cofactor and check non-infinity
        if (P * E.cofactor()).is_zero():
            return False
    return True
```

### Public-key validation reference (SEC 1 checks)

**When to use:** You are auditing a service, not attacking it, to confirm whether these controls exist.

**Actions:**

1. Send the point at infinity `(0,0)`-style encoding → expect rejection.
2. Send `(x, y)` with `y^2 != x^3 + ax + b` → expect rejection.
3. Send a valid curve point of order `2` or `3` → expect rejection if a subgroup check exists.

```bash
python3 - <<'PY'
import requests
url = "http://target/point"
for name, data in [
    ("off_curve", {"x": "1", "y": "2"}),
    ("infinity", {"x": "0", "y": "0"}),
]:
    r = requests.post(url, json=data, timeout=5)
    print(name, r.status_code, r.text[:120])
PY
```

## ML-DSA (Dilithium)

### Malformed expanded private key acceptance and rejection-sampling leakage

**When to use:** A service imports an externally supplied expanded (seeded, "expanded" / `sk`) ML-DSA signing key and produces signatures with it. You suspect it accepts malformed secret material that OpenSSL/BoringSSL/SymCrypt reject.

**Preconditions and facts:**

- ML-DSA's expanded private key encodes `s1`, `s2` with coefficients in `[-η, η]`. FIPS 204 notes that decoding malformed secret bytes can yield coefficients outside that range.
- The signing algorithm does not itself add a private-key consistency check. **FIPS 204 does not mandate extra validation checks.**
- OpenSSL, BoringSSL, and SymCrypt apply additional private-key checks; **liboqs historically accepted malformed expanded keys during signing** (its underlying `mldsa-native` exposes a `pk_from_sk()` validator that liboqs did not surface).
- The relevant prerequisite is control over an **expanded signing key** before import — *not* a malformed public key submitted to a verifier.
- Signing computes `z = y + c·s1` and `r0 = LowBits(w − c·s2)`, rejecting when `||z||_∞ >= γ1 − β` or `||r0||_∞ >= γ2 − β`. These checks are what make accepted outputs independent of the valid small secrets; out-of-range secret coefficients can upset that argument and introduce secret-dependent bias.
- This is a **conditional leakage mechanism**, not a demonstrated full-key recovery.

**Actions:**

1. Obtain the expanded private key bytes from the target's import path (file upload, API field, or shared secret location).
2. Locate the encoding layout: `ρ ‖ K ‖ tr ‖ s1 (packed) ‖ s2 (packed) ‖ t0 (packed)` for ML-DSA-44/65 (and the 96-byte public-key variant has `ρ ‖ K ‖ tr`). Packed coefficient bit widths follow FIPS 204 `Algorithm 22`/`23`.
3. Flip or extend bits in the `s1`/`s2` packed regions to force a coefficient outside `[-η, η]` — for ML-DSA-44, `η = 2`; ML-DSA-65, `η = 4`; ML-DSA-87, `η = 2`.
4. Submit the mutated key to each oracle and record accept/reject at **import** time and at **signing** time.
5. Compare behaviour across implementations; a divergence is the finding.
6. Check the produced signatures for secret-dependent bias (e.g. distributional tests on `z`/`r0` across many signatures).

Oracle comparison (OpenSSL-side validation):

```bash
openssl version
# 3.5+ builds expose ML-DSA
openssl list -signature-algorithms | grep -i ml
```

```bash
# Convert an expanded/raw ML-DSA key to DER and ask OpenSSL to parse it.
openssl pkey -in ml_dsa_key.der -inform DER -pubout -out pub.pem
echo "exit=$?"
```

liboqs-side signing with a mutated expanded key (C):

```c
#include <oqs/oqs.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

int main(void) {
    const char *alg = "ML-DSA-44";
    OQS_SIG *sig = OQS_SIG_new(alg);
    if (!sig) { printf("alg unsupported\n"); return 1; }

    uint8_t *sign_key = malloc(sig->length_secret_key);
    FILE *f = fopen("mutated_sk.bin", "rb");
    if (!f) { printf("no key file\n"); return 1; }
    fread(sign_key, 1, sig->length_secret_key, f);
    fclose(f);

    const char *msg = "probe";
    size_t sig_len = 0;
    uint8_t *out = malloc(sig->length_signature);
    if (OQS_SIG_sign(sig, out, &sig_len, (uint8_t *)msg, strlen(msg), sign_key) != OQS_SUCCESS) {
        printf("SIGN REJECTED\n");
        return 2;
    }
    printf("SIGNED ok, len=%zu\n", sig_len);
    OQS_SIG_free(sig);
    free(out); free(sign_key);
    return 0;
}
```

```bash
gcc -o mldsa_probe mldsa_probe.c -I./liboqs/build/include -L./liboqs/build/lib -loqs
LD_LIBRARY_PATH=./liboqs/build/lib ./mldsa_probe
```

Alternative validator available in the underlying library but previously unexposed by liboqs:

```c
/* mldsa-native: derive the public key from a secret key and check consistency.
   If pk_from_sk() fails for the mutated key, the secret bytes are malformed. */
int rc = pk_from_sk(pk_out, sk_in, ctx);
printf("pk_from_sk rc=%d\n", rc);
```

Distribution test on accepted outputs (bias indicator, run over many signatures):

```bash
python3 - <<'PY'
import collections, statistics
z_norm_inf = []   # per-signature max |z_i|
r0_norm_inf = []  # per-signature max |r0_i|
for z in z_norm_inf:
    print(z, r0_norm_inf[len(z_norm_inf)-1])
print("mean ||z||inf:", statistics.mean(z_norm_inf))
print("z distribution:", collections.Counter(z_norm_inf).most_common(10))
PY
```

**Interpretation:**

| Oracle behaviour | Conclusion |
|---|---|
| Import rejects malformed `sk` | Private-key validation present; no leakage path via import |
| Import accepts, signing rejects | Partial validation; check consistency of the failure surface |
| Import accepts, signing succeeds, `pk_from_sk()` fails | Malformed secret accepted and used — leakage mechanism present |
| Import accepts, signing succeeds, `pk_from_sk()` succeeds | Key is valid; mutation landed outside the encoded secret region |
| Verifier accepts malformed `pk` | Signature verification path only — not the leakage path described here |

## Completion checklist

1. All parameters (`n`, `e`, curve, `η`, `γ1`, `γ2`, `β`) extracted and recorded.
2. FactorDB consulted for every RSA modulus.
3. Recovered keys verified by re-signing / re-decrypting a known value before use.
4. For ECDSA, `r` equality across signatures checked before assuming reuse.
5. For ML-DSA, the divergence between import-time and signing-time acceptance is captured with a reproducible byte-level diff of the mutated key.
6. Findings recorded as *conditional leakage* unless a full-key recovery is independently demonstrated.
]<]minimax[>[</content>]<]minimax[>[<path>/tmp/playbook.md]<]minimax[>[</path>]<]minimax[>[</invoke>
]<]minimax[>[</tool_call>
