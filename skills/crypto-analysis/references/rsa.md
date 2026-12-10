# RSA Attacks Field Playbook

Operational procedures for assessing RSA implementations and key material. Each entry states the trigger condition, the required inputs, and the concrete steps.

## Fast Triage

**When to use:** First pass on any RSA target.

**Inputs required:** `n`, `e`, `c` (and every additional ciphertext/modulus you can obtain), plus any stated relationships between messages or leaks (partial `p`/`q`, bits of `d`, `dp`/`dq`, known padding).

**Actions:**

1. Inventory all (n, e, c) tuples; group by modulus.
2. Factorization check — attempt `factor(n)` for small-ish moduli, query Factordb.
3. Check low-exponent patterns — `e == 3`, or repeated plaintext across recipients.
4. Check common modulus / shared prime conditions across collected moduli.
5. Test for structured moduli (sparse limbs, shifted limbs) using the polynomial procedure below.
6. Check `d` size for the Wiener condition.
7. Move to lattices only when a concrete partial-information hint exists.

**Sage quick reference:**

```python
n = 0x...
e = 3
c = 0x...
m = integer_root(c, e)          # e must be small and m^e < n
assert pow(m, e, n) == c
```

## Common Modulus Attack

**When to use:** Two ciphertexts `c1`, `c2` encrypting the **same** message under the **same** modulus `n` with different exponents `e1 != e2` and `gcd(e1, e2) == 1`.

**Preconditions:** `gcd(e1, e2) == 1`; both ciphertexts are of the same plaintext under the same `n`.

**Actions:**

1. Compute the Bézout coefficients `(a, b)` such that `a*e1 + b*e2 == 1`.
2. Compute `m = c1^a * c2^b mod n` (modular inverse for negative `a`/`b`).
3. Recover the plaintext integer and decode to bytes.

**Sage:**

```python
def common_modulus(c1, c2, e1, e2, n):
    a, b = xgcd(e1, e2)
    assert a*e1 + b*e2 == 1
    m = power_mod(c1, a, n) * power_mod(c2, b, n) % n
    return long_to_bytes(m)
```

**Manual check:**

```bash
python3 - <<'PY'
from math import gcd
e1,e2=3,5
print(gcd(e1,e2))
PY
```

## Shared Primes Across Moduli

**When to use:** Multiple RSA moduli collected from the same target (batched key generation, many issued certs, "we generated keys quickly").

**Preconditions:** Two moduli `n1`, `n2`.

**Actions:**

1. Compute `gcd(n1, n2)`.
2. If `gcd != 1`, the shared value is a prime factor `p` of both keys.
3. Derive `q1 = n1 // p`, `q2 = n2 // p`.
4. Both private keys are recoverable; factor all other moduli by trial-gcd against the recovered primes as well.

**Command:**

```bash
python3 - <<'PY'
from math import gcd
n1=0x...; n2=0x...
g=gcd(n1,n2)
print("shared prime:", hex(g) if g!=1 else "none")
if g!=1:
    print("q1:", hex(n1//g)); print("q2:", hex(n2//g))
PY
```

## Sparse / Short-Sleeve Moduli

**When to use:** The modulus shows regularly spaced zero blocks, or unusually small limbs; suspect broken big-integer RNG.

**Preconditions:** Public modulus `n` only. This does **not** break normal RSA — it only applies when the prime factors themselves have small, structured limb coefficients.

**Detection actions:**

1. Dump `n` in hex; look for repeated zero windows at a fixed stride.
2. Re-slice `n` as limbs at `2^32`, `2^64`, `2^128` and check whether each limb is unusually small.
3. Audit public SSH/TLS keys with weak-RNG detection tooling (badkeys / badkeys standalone) when host-key generation is suspected.

```bash
python3 - <<'PY'
n = 0x...
h = f"{n:x}"
print("len hex:", len(h))
for w in (32,64,128):
    B = 1<<w
    limbs=[]
    t=n
    while t:
        limbs.append(t % B); t//=B
    print(w, "limbs:", len(limbs), "max limb bits:", max(l.bit_length() for l in limbs))
PY
```

## Polynomial Factorization of Structured Keys

**When to use:** Suspected limb width `w` where the prime factors have small limb coefficients.

**Math basis:** with `B = 2^w` and `n = Σ n_i B^i`, define `f_n(x) = Σ n_i x^i`. Evaluation is multiplicative, so `f_p(B) * f_q(B) = n` implies `f_p(x) * f_q(x) = f_n(x)` over the integers.

**Actions:**

1. Guess the limb width `w` (try 32, 64, 128).
2. Convert `n` into `f_n(x)` in base `2^w`.
3. Factor `f_n(x)` over the integers.
4. Evaluate each candidate factor at `B = 2^w`.
5. Verify candidates: `p * q == n`.

**Sage:**

```python
def poly_factor_structured(n, w):
    B = ZZ(2)**w
    R = PolynomialRing(ZZ, 'x'); x = R.gen()
    f = R([ (n >> (w*i)) & (2**w - 1) for i in range((n.bit_length()//w)+2) ])
    for g, _ in f.factor():
        p = ZZ(g(B)); q = ZZ(f(B)//g(B)) if g(B)!=0 else 0
        if p>1 and q>1 and p*q == n:
            return p, q
    return None
```

## Shifted Limb Leakage

**When to use:** Direct base-`2^w` conversion yields large coefficients — the sparse bytes are not aligned at the low end of each limb.

**Preconditions:** Known/guessed limb width `w`; sparse structure present at some bit offset.

**Actions:**

1. For candidate shifts `i` and `j`, test whether `2^i * p` and `2^j * q` become sparse in the limb basis.
2. Derive the product polynomial from the public modulus in the shifted basis.
3. Factor the polynomial over the integers.
4. Recombine the recovered factors back to the original integers by dividing out the shifts.

```bash
python3 - <<'PY'
n = 0x...
w = 32
for i in range(w):
    m = n >> i
    limbs=[]
    t=m
    while t:
        limbs.append(t & 0xffffffff); t >>= w
    big = [l for l in limbs if l.bit_length() > 24]
    print("shift", i, "wide limbs:", len(big))
PY
```

## Byte-to-Limb RNG Bug (Implementation Smell)

**When to use:** Source review of custom big-integer or RSA key generation.

**Preconditions:** Code computes the limb count from bit length, then allocates only that many **bytes** and copies them into the limb array:

```csharp
int numLimbs = bits / 32;
byte[] array = new byte[numLimbs];
rngProvider.GetNonZeroBytes(array);
Array.Copy(array, 0, bignumLimbs, 0, numLimbs);
bignumLimbs[numLimbs - 1] |= 0x80000000;
```

**Impact:** each 32-bit limb carries only 8 bits of entropy, with a forced top bit in the last limb. Such primes are often recognizable and factorable from the public key alone.

**Actions:**

1. Search the codebase for `bits / 32` / `bits/32` limb-count patterns.
2. Verify the byte buffer length equals the limb count (bug) versus `limbs * 4` (correct).
3. Check the RNG call fills the entire byte buffer rather than a truncated slice.
4. Confirm the top-bit forcing is applied only to the highest limb.
5. If the bug exists, treat every generated key as compromised; factor via the structured-modulus procedure or by exhaustive limb enumeration.

```bash
grep -rn "bits */ *32" --include=*.cs --include=*.java --include=*.go src/ | head -50
grep -rn "GetNonZeroBytes\|getBytes\|nextBytes" --include=*.cs --include=*.java src/ | head -50
```

## Related DSA Failure Mode

**When to use:** The same broken big-integer routine is reused for DSA/ElGamal private-exponent generation.

**Preconditions:** Public parameters `p`, `g`, `y = g^x mod p`; known limb pattern from the RNG bug.

**Actions:**

1. Confirm the limb structure applies to `x`.
2. Enumerate the reduced candidate space for `x` (small per-limb entropy) rather than attacking `p`.
3. Solve the discrete log over the reduced space with baby-step giant-step or a direct sweep.
4. Verify `pow(g, x, p) == y`.

```python
from sympy.ntheory import factorint  # sanity on p if composite
# BSGS over reduced candidates:
def bsgs(g, y, p, n):
    m = int(n**0.5) + 1
    table = {}
    e = 1
    for j in range(m):
        table.setdefault(e, j); e = e*g % p
    ginv = pow(g, -1, p)
    gamma = y
    for i in range(m):
        if gamma in table:
            return i*m + table[gamma]
        gamma = gamma*ginv % p
    return None
```

## Håstad Broadcast / Low Exponent

**When to use:** The same plaintext was sent to multiple recipients with small `e` (often `e = 3`) and no proper padding.

**Preconditions:** `e` ciphertexts of the same message under **pairwise-coprime** moduli `n_i`, and `m^e < Π n_i`.

**Actions:**

1. Verify pairwise coprimality of the moduli (`gcd(n_i, n_j) == 1`).
2. CRT to recover `M = m^e` modulo `N = Π n_i`.
3. Take the integer `e`-th root of `M`.
4. Verify `pow(m, e, n_1) == c_1`.

**Sage:**

```python
def haostad(cs, es, ns):
    from sage.arith.misc import CRT
    e = es[0]
    M = CRT(cs, ns)
    m, exact = integer_nthroot(M, e)
    assert exact
    return m
```

**Single-ciphertext variant (e=3):**

```python
from gmpy2 import iroot
m, exact = iroot(c, 3)
assert exact and pow(m, 3, n) == c
```

## Wiener Attack (Small Private Exponent)

**When to use:** Suspected small `d`.

**Preconditions:** `d < N^0.25 / 3` with `N = n`, `e` public, and `e < N`.

**Actions:**

1. Compute the continued-fraction expansion of `e/n`.
2. For each convergent `k/d`, test whether `(e*d - 1) % k == 0`.
3. For survivors, compute `phi = (e*d - 1) // k` and check `phi % (n - phi + 1) == 0`.
4. Derive `d = pow(e, -1, phi, n)`.

**Sage:**

```python
def wiener(n, e):
    for k in continued_fraction(e/n).convergents():
        if k.q == 0: continue
        if (e*k.q - 1) % k.p == 0:
            phi = (e*k.q - 1)//k.p
            if phi % (n - phi + 1) == 0:
                return pow(e, -1, phi, n)
    return None
```

## Franklin–Reiter / Related Message

**When to use:** Two ciphertexts under the **same** modulus and **same** exponent where the plaintexts are algebraically related, e.g. `m2 = a*m1 + b mod n`.

**Preconditions:** Same `n`, same `e`, known `(a, b)` relationship between plaintexts.

**Actions:**

1. Build the polynomial `f(x) = (a*x + b)^e - c2` over `Z_n`; `m1` is a root.
2. Build `g(x) = x^e - c1`; `m1` is also a root.
3. Compute `gcd(f, g)` modulo `n`.
4. Extract the root of the gcd (linear factor typically).
5. Recover `m1` and derive `m2 = a*m1 + b mod n`.

**Sage:**

```python
def franklin_reiter(c1, c2, e, n, a, b):
    R = PolynomialRing(Zmod(n), 'x'); x = R.gen()
    f = (a*x + b)**e - c2
    g = x**e - c1
    h = gcd(f, g)
    return h.roots(multiplicities=False)
```

## Textbook RSA Pitfalls

**When to use:** Source or behavior review of the RSA primitive.

**Indicators:**

| Indicator | Consequence | Attack path |
|---|---|---|
| No OAEP/PSS, raw modular exponentiation | Malleability, algebraic oracles | Related-message, chosen-ciphertext oracle abuse |
| Deterministic encryption | Equality leaks, preimage correlation | Dictionary search on plaintext |
| No blinding on private ops | Timing/fault leakage | Timing side channel |
| Reused or static IV in OAEP | Same-plaintext recovery | Low-exponent / common-modulus style recovery |

**Actions:**

1. Confirm padding mode by inspecting the encrypt/decrypt path and by encrypting the same plaintext twice — identical ciphertexts prove deterministic mode.
2. If raw RSA, test a related-message pair for Franklin–Reiter feasibility.
3. If an unpadded decrypt oracle returns errors for arbitrary ciphertexts, test Rabin/short-pad oracles for a multiplicative or square-root oracle.
4. Check for a padding-oracle error path distinguishing "invalid padding" from "value too large".

## Lattices / Coppersmith

**When to use:** Partial information makes the unknown small — partially known plaintext, leaked high bits of `p`/`q`, or small unknown differences.

**Recognizable hints:**

- "We leaked the top/bottom bits of `p`."
- "The flag is embedded like: `m = bytes_to_long(b'HTB{' + unknown + b'}')`."
- "We used RSA but with a small random padding."

**Preconditions:** Concrete knowledge of the unknown's structure and a bound small enough for Coppersmith to apply.

**Actions:**

1. Model the unknown as a polynomial in one or more small variables and reduce modulo `n`.
2. Build the lattice (Howgrave-Graham / Coppersmith) in Sage and reduce with `LLL`.
3. Enumerate the resulting short vectors to recover the small root.
4. Verify the recovered value against the ciphertext.

**Sage skeleton (partial plaintext):**

```python
def coppersmith_partial(m0, n, e, X):
    R = PolynomialRing(Zmod(n), 'x'); x = R.gen()
    f = (m0 + x)**e - c
    beta = 1.0/e
    for h in range(1, 10):
        # build shifted polynomials, reduce with f
        pass
    # standard Coppersmith howgrave-graham implementation
```

**Tooling:**

```bash
sage -t  # sage shell for LLL / CRT / integer roots
pip install sympy gmpy2 pycryptodome
git clone https://github.com/defund/coppersmith   # Sage CTF templates
```

## Tooling Cheat Sheet

| Tool | Use |
|---|---|
| SageMath | CRT, integer roots, continued fractions, polynomial factorization, LLL |
| RsaCtfTool | Batch of standard RSA attacks (common modulus, Wiener, broadcast, shared primes) |
| PyCryptodome / gmpy2 | `iroot`, modular inverse, fast integer math from scripts |
| badkeys / badkeys standalone | Scan SSH/TLS public keys for weak-RNG generation |
| Factordb | Query known factors for a modulus |

```bash
git clone https://github.com/Ganapati/RsaCtfTool
python3 RsaCtfTool/rsactftool.py --publickey pub.pem --private
```

## Assessment Checklist

| Check | Signal | Next procedure |
|---|---|---|
| `gcd(e1,e2) == 1` with shared `n` | Common modulus | Common Modulus Attack |
| `gcd(n1,n2) != 1` | Shared prime | Shared Primes Across Moduli |
| `e == 3` and `m^3 < n` | Low exponent | Integer cube root |
| Zero blocks at fixed stride in `n` | Short-sleeve key | Sparse Moduli → Polynomial Factorization |
| `d < n^0.25/3` | Small private exponent | Wiener Attack |
| Same `n`, `e`, related plaintexts | Related message | Franklin–Reiter |
| Leaked bits / structured plaintext | Partial info | Lattices / Coppersmith |
| Byte-to-limb RNG pattern in source | 8-bit-per-limb entropy | Shifted/Sparse Limb recovery |
