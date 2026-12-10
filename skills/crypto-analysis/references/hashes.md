# Hashes, MACs & KDFs — Field Playbook

## Triage: what kind of artifact am I holding?

**When to use:** first 60 seconds on any hash, signature, or MAC you found. The answer decides whether you crack it, forge it, or look for a parser bug.

| Question | Fast check | Action |
|---|---|---|
| Salted? | Look for `salt$hash`, `hash:salt`, `iterations$salt$hash` field layout | Unsalalted → rainbow tables / precomputed lookups |
| Fast or slow? | Digest length + header | MD5/SHA1/SHA256 = fast hash; `bcrypt`/`scrypt`/`argon2`/`pbkdf2` = KDF |
| Which mode? | `hashid` output | Feed mode to hashcat / John |
| Is it a MAC? | Compare against HMAC API, key length, separate inner/outer hashes | HMAC ≠ plain hash; length extension does not apply to HMAC |

```bash
hashid
hashcat --example-hashes | grep -n "<hash fragment>"
```

## MD5 chosen-prefix / chosen-suffix searches

**When to use:** application compares MD5 output against attacker-influenced patterns (magic file, `0e` loose comparison, extension match).

### Suffix brute force

**Precondition:** target suffix known; plaintext space is small integers.

```python
import hashlib

target = '2f2e2e'  # /..
candidate = 0
while True:
    plaintext = str(candidate)
    digest = hashlib.md5(plaintext.encode('ascii')).hexdigest()
    if digest[-len(target):] == target:
        print('plaintext:"' + plaintext + '", md5:' + digest)
        break
    candidate += 1
```

### `0e` magic-hash generation

**Precondition:** server compares the hash to a numeric-looking value with **loose** comparison (PHP `<`/`==` style type juggling). Python's `==` and PHP 8's stricter string comparison do **not** trigger it; verify the target language/version semantics before investing.

Target: digest begins `0e` and the remaining characters are digits only.

```python
import hashlib
from multiprocessing import Process, Queue, cpu_count

def loose_comparison(queue, num):
    target = '0e'
    plaintext = f"a_prefix{str(num)}a_suffix"
    digest = hashlib.md5(plaintext.encode('ascii')).hexdigest()
    if digest[:len(target)] == target and not any(x in "abcdef" for x in digest[2:]):
        print('plaintext: ' + plaintext + ', md5: ' + digest)
        queue.put("done")

def worker(queue, thread_i, threads):
    for num in range(thread_i, 100**50, threads):
        loose_comparison(queue, num)

def main():
    procs = []
    queue = Queue()
    threads = cpu_count()
    for thread_i in range(threads):
        proc = Process(target=worker, args=(queue, thread_i, threads))
        proc.daemon = True
        procs.append(proc)
        proc.start()
    while queue.empty():
        pass
    return 0

main()
```

## Hash length extension

**When to use:** server computes `sig = HASH(secret || message)` with a Merkle–Damgård hash (MD5, SHA-1, SHA-256) and you can append bytes to the message.

**Preconditions:** you know the message, the signature, the hash function, and the secret length (or can brute-force it). HMAC-SHA256 and other HMAC constructions are **not** affected.

**Actions:**
1. Confirm the signature is a raw digest over `secret || msg` (not HMAC, not a keyed derivation).
2. Recover `len(secret)` — brute force lengths 1..64 by testing which length yields a valid forged signature.
3. Compute `HASH(secret || msg || padding || appended)` and submit `msg || padding || appended` with the extended digest.

```bash
# hash_extender
hash_extender -a md5 -s <secret> <signature> <original_message> -a md5 --stdout | tr -d '\n' | xxd -r -p
# append: hash_extender ... --append "extra" -a md5

# hashpumpy (Python bindings for HashPump)
python3 -c "import hashpumpy,sys; sys.stdout.buffer.write(hashpumpy.hashpump(sys.argv[1],sys.argv[2],sys.argv[3]))" <signature> <original_message> <append_data>
```

**Result:** a valid signature for `message || padding || appended_data` without knowing the secret.

## Ambiguous tuple hashing (boundary confusion)

**When to use:** the verifier treats a digest as authenticating *fields* rather than a byte string, and any field is attacker-controlled or variable-length.

**Core flaw:** `update(A); update(B)` == `update(A + B)`. Repartitioning bytes changes meaning without changing the digest.

```python
import hashlib

def raw_hash(parts):
    h = hashlib.sha256()
    for part in parts:
        h.update(part)
    return h.digest()

assert raw_hash([b"alice", b"admin"]) == raw_hash([b"aliceadmin", b""])
```

**Audit workflow:**
1. Locate `HASH(A || B)`, `HMAC(K, A || B)`, and consecutive `update()` / `Write()` calls over ≥2 fields.
2. Mark every attacker-controlled or variable-length field.
3. Move bytes across each boundary while keeping the total concatenation identical; include empty fields.
4. Audit the delimiter scheme: delimiter bytes present in input, escaping disagreements between signer and parser, fields length-encoded only sometimes.
5. Trace every consumer of the authenticated bytes. A candidate counts only if the alternate partition changes a security decision, proof statement, record, transaction, or commitment opening.
6. Check whether the same encoded digest is accepted in another protocol version, message type, round, or application.

**Mitigation:** fixed-width fields or a canonical, injective (length-prefixed) serialization.

## SequenceHash / SequenceMAC

**When to use:** building or reviewing a multi-field authenticated structure where boundary ambiguity is in scope.

**Preconditions:** use the live C2SP specification; do not re-implement the encoding from notes. C2SP ports ship test vectors — verify against the intermediate and final vectors.

**Properties:**
- Each `add()` is atomic: appends value + fixed 16-byte little-endian length suffix to the inner hash.
- Empty values remain distinct objects.
- Outer hash prevents exposure of a length-extendable inner state.
- Optional customization string provides domain separation.

```python
import sequencehash

h = sequencehash.SequenceHash.new("sha256")
h.add(b"alice")
h.add(b"admin")
digest = h.result_with_customizer(b"example:v1:user-record")
```

**SequenceMAC properties:**
- Same atomic encoding + customization interface.
- Key must be ≥ 32 bytes.
- Headers commit to the **exact** key length: a long raw key ≠ its prehash; appending zero bytes changes the key. Relevant when components accept different key representations or length metadata.

```python
key = b"\x00" * 32
mac = sequencehash.SequenceMAC.new(key, digestmod="sha256")
mac.add(header_bytes)
mac.add(body_bytes)
tag = mac.result_with_customizer(b"example:v1:request-mac")
```

**Customizer content:** application, protocol version, message type, round — defined as part of the protocol, not chosen ad hoc.

## Password cracking

**When to use:** you have candidate hashes and want plaintexts.

**Preconditions:** identify salt, KDF type, parameters, and format/mode before running a cracker.

**Actions:**
1. Identify each hash and its mode.
2. If unsalted and common → online rainbow-table lookup first.
3. Otherwise crack offline.

```bash
hashid
hashcat --example-hashes | grep -n "<hash fragment>"
hashcat -m <mode> -a 0 hashes.txt wordlist.txt
john --wordlist=wordlist.txt --format=<format> hashes.txt
```

**Exploitable weaknesses to check:**

| Weakness | Pivot |
|---|---|
| Password reuse across users | Crack one, reuse against other accounts |
| Truncated / custom-transformed hashes | Normalize the format, re-identify, retry |
| Weak KDF parameters (e.g. low PBKDF2 iterations) | Still crackable; escalate to GPU rules/masks |
| Missing salt | Precomputed table attack |

## bcrypt 72-byte truncation oracle

**When to use:** a helper (CLI tool, root-run service, API) computes `bcrypt(user_input || secret)` and you control `user_input`.

**Preconditions:**
- You control the input to the helper and know its exact transform and encoding.
- The installed bcrypt implementation **silently truncates** at 72 bytes. Current `pyca/bcrypt` `hashpw` raises an error above 72 bytes; older versions truncated. Other wrappers prehash or reject long input — verify the installed version, do not assume.
- Character-count limits before UTF-8 encoding do **not** enforce the byte limit: multibyte characters let you fill the 72-byte budget and leave only a small prefix of the secret.

**Actions:**
1. Confirm truncation empirically on the target helper (compare hashes for inputs differing past 72 bytes).
2. Determine how many bytes of the secret remain exposed given your controllable prefix length in **bytes**.
3. Submit chosen inputs whose returned hashes differ only in the trailing suffix bytes → offline candidate check on the suffix.
4. To use a recovered secret on another account, you additionally need: evidence that the exposed hash used the same secret+transform, and a separate credential or login path.

**Scope note:** a root-run hashing helper is an oracle only if the lower-privileged user can actually invoke it under the effective policy. Passive host enumeration need not call it or submit chosen passwords.

## Reference tool/format notes (dropped links, kept as facts)

- `hash_extender` — length extension; `hashpumpy` — Python HashPump bindings.
- `hashid` — hash identification; hashcat modes / John formats — mode selection reference.
- C2SP SequenceHash & SequenceMAC spec, plus C2SP CCTV test vectors — authoritative for encoding and vectors.
- FIPS 198-1 — HMAC construction (why HMAC resists length extension).
