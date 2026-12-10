# Crypto CTF Field Playbook

## Triage sequence

**When to use:** opening any crypto challenge; order determines whether you waste time on wrong primitives.

1. Classify the artifact before touching code:
   - Encoding → reversible transform, no key.
   - Encryption → needs key/nonce; identify mode and primitive.
   - Hash → one-way; treat as preimage/crack job.
   - Signature → verify or forge; look for key reuse or nonces.
   - MAC → keyed integrity; look for nonce reuse or forgery oracle.
2. Inventory what you control, record it explicitly:
   - Plaintext (known/partial), ciphertext, IV/nonce, key material, oracle behavior (padding, error, timing), leaked bytes.
3. Classify the family and apply the highest-probability checks first: decode layers → known-plaintext XOR → nonce reuse → mode misuse → oracle probing → lattice/SMT/side-channel only if required.
4. Stop and re-triage when a step yields no signal; do not escalate blindly.

| Artifact signal | Likely family | First check |
|---|---|---|
| Base64/32/85 alphabet | Encoding | Magic-decode in CyberChef |
| `Salted__` | OpenSSL enc | header parse + passphrase brute |
| Repeated IV/nonce | AES-GCM/CTR, ChaCha20 | keystream reuse |
| `-----BEGIN` blocks | PEM | which key type |
| Lots of high-entropy output, no structure | Hash | hashcat/john |

## Local toolchain setup

**When to use:** before any challenge so tooling is never the bottleneck.

1. Install the core Python stack:
```bash
pip install pycryptodome gmpy2 sympy pwntools z3-solver
```
2. Install SageMath (modular arithmetic, CRT, lattices, RSA/ECC work) and Z3 (constraint-based challenges) via your distro/package manager of choice.
3. Confirm the environment:
```bash
python3 -c "import Crypto, gmpy2, sympy, z3; print('ok')"
```

## Encodings: try many bases

**When to use:** ciphertext looks layered (base64 → base32 → …) rather than randomized.

1. Paste the blob into CyberChef and run **Magic**.
2. Brute many encodings locally:
```bash
codext
```
3. Confirm by alphabet shape before decoding:

| Encoding | Alphabet / tell |
|---|---|
| Base64 | `A-Za-z0-9+/=`, `=` padding common |
| Base32 | `A-Z2-7=`, heavy `=` padding |
| Base85 / Ascii85 | dense punctuation, often wrapped |

4. Strip and re-pad padding manually when a layer fails only on `=` count:
```bash
python3 - <<'PY'
import base64
s="...".strip().replace(" ","")
print(base64.b64decode(s + "="*(-len(s)%4)))
PY
```

## Automated multi-layer decoding

**When to use:** unknown chain of encodings, no hypothesis.

1. Run Ciphey (auto-detects and peels layers).
2. Run `codext` for exhaustive base/encoding sweep.
3. Stop as soon as output becomes printable text or a structured file.

## Monoalphabetic substitution recovery

**When to use:** English-like frequency distribution, consistent symbol mapping.

1. Run Boxentriq (also handles cryptograms).
2. Cross-check with quipqiup.
3. Validate: map every symbol bijectively, then re-encode your plaintext and diff against the original ciphertext — exact string equality required.

## Known-plaintext recovery of substituted Base32 filenames

**When to use:** obfuscated filenames use only `a-z2-7`; output length is about `ceil(8 * byte_length / 5)` after a fixed suffix is removed; the same plaintext always yields the same ciphertext.

1. Collect predictable filenames and their ciphertext pairs (e.g. `ntuser.ini` → `zsub5mdlekr37dx4`, `NTUSER.DAT` → `4s5l5tul5kr6kv5t`).
2. Preserve case; Base32-encode each plaintext, strip `=` padding, lowercase.
3. Align symbols position by position and enforce a strict bijection (repeated plaintext symbol → same ciphertext symbol; ciphertext symbol → one plaintext symbol).
4. Recover the target after removing the fixed suffix and test the candidate set:

```python
import base64
pairs = [("ntuser.ini", "zsub5mdlekr37dx4"), ("NTUSER.DAT", "4s5l5tul5kr6kv5t")]
forward, inverse = {}, {}
for name, ciphertext in pairs:
    b32 = base64.b32encode(name.encode("ascii")).decode().lower().rstrip("=")
    assert len(b32) == len(ciphertext)
    for p, c in zip(b32, ciphertext):
        assert forward.get(p, c) == c and inverse.get(c, p) == p
        forward[p], inverse[c] = c, p
target = "4s5l5tul5kr6kv5t" # Remove the fixed suffix first
b32 = "".join(inverse[c] for c in target)
clear = base64.b32decode(b32.upper() + "=" * (-len(b32) % 8))
assert "".join(forward[c] for c in b32) == target
print(clear.decode("ascii"))
```

5. If the target contains unmapped symbols: gather more known pairs, or permute only the unused Base32-symbol mappings.
6. Validate every surviving candidate: restore padding to an 8-character boundary, reject invalid Base32 and non-printable decodes, re-encode and compare the entire original ciphertext.
7. Exploit repeated ciphertext blocks for extra guesses (e.g. `3gpng2wv` → Base32 `gaydambq` → five ASCII zeroes). A printable candidate is not a unique proof — require full re-encode equality.

## Caesar / ROT / Atbash

**When to use:** mono-alphabetic shift, or reversed alphabet.

1. Break the shift with Nayuki's automatic Caesar-cipher breaker (score in English).
2. Cross-check with the Rumkin Atbash tool for reversed-alphabet variants.
3. Confirm the key by decrypting several unrelated samples.

## Vigenère

**When to use:** repeating-key polyalphabetic cipher; plaintext shifts cyclically.

1. Estimate key length (index of coincidence / repeated-word spacing).
2. Solve with dCode Vigenère tool, then verify with Guballa's solver.
3. Confirm by hand-decrypting a long segment.

## Bacon cipher

**When to use:** groups of 5 bits or 5 letters.

1. Split into 5-char groups.
2. Map `a`/`b` (or bits) to the Bacon alphabet (24/26-letter variants differ by first letter).

```
00111 01101 01010 00000 ...
AABBB ABBAB ABABA AAAAA ...
```

## Morse

**When to use:** dot/dash runs, or `.-/--` style blobs.

1. Decode `.... --- .-.. -.-. .- .-. .- -.-. --- .-.. .-`.

## Runes

**When to use:** Elder Futhark characters in the text.

1. Treat as a substitution alphabet; try a Futhark cipher mapping table.
2. Verify with frequency analysis on the substituted output.

## Compression layers

**When to use:** output almost parses but is garbage; a compressed layer is nested under other transforms.

1. Identify by magic bytes:

| Format | Magic bytes |
|---|---|
| gzip | `1f 8b` |
| zlib | `78 01`, `78 5e`, `78 9c`, `78 da` (2nd byte varies with flags) |
| zip | `50 4b 03 04` |
| bzip2 | `42 5a 68` (`BZh`) |
| xz | `fd 37 7a 58 5a 00` |
| zstd | `28 b5 2f fd` |

2. Confirm with `file` on the extracted blob.
3. Decompress nested layers one at a time, repeating magic-byte checks after each pass.

## Raw DEFLATE

**When to use:** blob looks compressed but zlib fails (missing 2-byte header).

1. Use CyberChef **Raw Deflate** / **Raw Inflate**.
2. Locally:
```bash
python3 -c "import zlib,sys;sys.stdout.buffer.write(zlib.decompress(sys.stdin.buffer.read(),-15))" < blob.bin
```
3. If still failing, try wbits 15/31/47 and check for concatenated members.

## Fernet

**When to use:** two Base64 strings, one token + one key; `cryptography.fernet` format.

1. Split the two Base64 strings (key is 32 url-safe base64 bytes).
2. Decode locally — no password guessing needed:
```python
from cryptography.fernet import Fernet
```
3. Cross-check output with a Fernet decoder such as Asecuritysite's when the token looks malformed.
4. Precondition: key must be the exact 32-byte value; token is version byte `0x80` + timestamp + IV + ciphertext + HMAC.

## Shamir Secret Sharing

**When to use:** multiple shares plus a stated threshold `t`.

1. Note the threshold and the share count; need `t` distinct shares.
2. Reconstruct over GF(2^8) with an online reconstructor only for non-sensitive CTF shares, or implement locally with `sage`.
3. Precondition: all shares must use the same polynomial/field; shares from different instances will not combine.

## OpenSSL salted formats

**When to use:** output begins with `Salted__` (OpenSSL enc, legacy passphrase-based).

1. Identify cipher by the `Salted__` header plus the trailing 8-byte salt and the ciphertext length structure.
2. Recover the passphrase, then decrypt:
```bash
openssl enc -d -aes-256-cbc -md md5 -pass pass:<password> -in enc.bin -out out.bin
```
3. For brute force, use `bruteforce-salted-openssl` or `easy_BFopensslCTF`.
4. Precondition: the exact `-md` digest and cipher used at encryption must match, or decryption yields garbage (try `-md md5`, `-md sha256`, `-pbkdf2`).

## RSA / ECC challenge workflows

**When to use:** public key + ciphertext/signature; large modulus; padding hint (`PKCS#1 v1.5` vs `OAEP` vs raw).

1. Collect modulus `n`, exponent `e`, and all available `c`/`m`/`s` values.
2. Run `RsaCtfTool` for the standard cases: small `e`, `n` factored, `p` and `q` close (Fermat), shared primes across keys (GCD), CRT parameter leak, Wiener (small `d`), Franklin-Reiter, Hastad broadcast, Coppersmith small-root.
3. Cross-check with `featherduster` for weak-PRNG/known-weak-RSA cases and `cryptovenom` as an all-in-one fallback.
4. Verify every candidate in Python before printing, and re-encrypt to confirm the full plaintext round-trip.

## Hash identification and cracking

**When to use:** you hold a digest and need the preimage.

1. Identify algorithm by length/format (32 hex = MD5/SHA-256, 40 hex = SHA-1, 64 hex = SHA-512).
2. For synthetic/public hashes only, try lookup services: CrackStation, MD5Decrypt, hashes.org, OnlineHashCrack, GPUHash.me, Hash Toolkit.
3. Never submit real password hashes or confidential challenge material to third-party services — use offline wordlist/rule attack instead:
```bash
hashcat -m 0 hashes.txt -O wordlist.txt --outfile=cracked.txt
john --wordlist=wordlist.txt hashes.txt
```
4. Precondition for lookup/crack: know the hash type and mode (`-m 0` MD5, `-m 100` SHA-1, `-m 1400` SHA-256), and for unsalted fast hashes use a large wordlist plus rules.

## Symmetric mode misuse

**When to use:** AES-CTR/ECB/GCM given with controlled plaintext, or a known IV.

1. ECB: identical plaintext blocks → identical ciphertext blocks; detect by block-size repetition, then flip-byte the plaintext.
2. CTR: keystream reuse with known plaintext → XOR to recover keystream, decrypt other messages:
```python
from Crypto.Cipher import AES
keystream = bytes(a ^ b for a, b in zip(known_plain, known_cipher))
```
3. GCM with reused nonce: derive the GHASH key from one plaintext/ciphertext pair and forge tags for other messages; requires the tag length and the AAD.
4. GCM with short nonce: brute-force the missing nonce bits if the space is small.
5. Precondition: plaintext must be known or chosen and aligned at the block boundary for ECB/CTR.

## Padding oracle

**When to use:** a service returns distinguishable error/timing for valid vs invalid padding.

1. Confirm the oracle: does the response differ in error message, status code, or latency between `0000` and `0100` style probes? Confirm both CBC and PKCS#7.
2. Use an existing tool (e.g. `padding-oracle-attacker` or `pwntools` scripts) to recover plaintext byte-by-byte.
3. If only a decrypt oracle exists (no padding error), use CBC bit-flipping: flip bit `i` of block `k` to alter block `k+1`:
```python
def flip(block, index, bit):
    b = bytearray(block)
    b[index] ^= (1 << bit)
    return bytes(b)
```
4. Precondition: the oracle must expose a distinguishable signal; identical responses kill the technique.

## Hash length extension

**When to use:** MAC = `H(secret || message)` with a Merkle–Damgård hash and the attacker controls the message suffix.

1. Confirm the MAC construction (secret prefix, not suffix) and the raw digest.
2. Compute the length-extension offset, then forge with `hashpumpy`:
```bash
python3 -c "from hashpumpy import hashpumpy; print(hashpumpy('md5', data, secret_len, suffix))"
```
3. Precondition: vulnerable only for MD5/SHA-1/SHA-256 (unpadded) and prefix-MAC constructions; HMAC and any hash with suffix keys are safe.

## PRNG weakness

**When to use:** key or nonce generated from a time seed or a known linear congruential generator.

1. Identify the generator (Python `random` Mersenne Twister, Java `Random`, glibc `rand`, PHP `mt_rand`).
2. For `random`: recover the internal state from 624 32-bit outputs, then predict every subsequent value:
```bash
pip install randcrack
python3 -c "from randcrack import Rc; rc=Rc(); rc.restore(...)"
```
3. Seed-guess when the timestamp is known:
```python
import random
for seed in range(int(start_ts), int(end_ts)):
    random.seed(seed)
    ...
```
4. Precondition: outputs must be raw (not hex-encoded, not `shuffle` output only) and the seed must be in the guessable window.

## Hardened cryptosystem / known-plaintext file recovery

**When to use:** files are "encrypted" with a recognizable scheme and you can guess plaintext structure (file headers, known file names).

1. Diff ciphertext blocks across two files that share a known prefix; identical ciphertext ⇒ ECB or a fixed keystream.
2. For a fixed-suffix filename scheme, use the substituted-Base32 recovery technique above to recover the filename mapping, then match ciphertext blocks against known file headers.
3. Precondition: filenames and headers must be known/predictable — recover names, not file contents or keys, from this path.

## Constraint solving with Z3

**When to use:** the challenge reduces to equations (truncated hashes, key relations, custom cipher rounds).

1. Model the unknown as bit-vectors, add constraints, ask for a solution:
```python
import z3
s = z3.Solver()
x = z3.BitVec('x', 32)
s.add(x * 2654435761 % (2**32) == 0x12345678)
print(s.model())
```
2. Bound the search space before solving, or use `s.check()` with a timeout.
3. Precondition: constraint count and domain size must keep the instance solvable.

## Lattice attacks (Coppersmith)

**When to use:** known high bits or a small unknown of a modular relation.

1. Install SageMath and use `small_roots()` / `coppersmith` helpers.
2. Set up the modulus and the monic polynomial `f(x) ≡ 0 (mod N)` with the bound `X = N^(beta^2/delta)`.
3. Validate recovered roots by direct substitution, then decrypt.
4. Precondition: unknown bits must be small relative to `N` per Coppersmith's bound; otherwise the lattice is not reduced enough.

## Practice references

**When to use:** need targets for tool rehearsal before a live engagement.

1. CryptoHack — hands-on cryptography challenges.
2. Cryptopals — classic modern-cryptography pitfalls.

## Operational rules

1. Keep every recovered artifact in a working directory with its command log; most crypto chains need re-running earlier steps after each decode.
2. Never send confidential or production challenge material to online lookup/decoder services.
3. Record assumptions (mode, digest, padding, key length) explicitly next to each result — a wrong assumption silently produces plausible garbage.
4. Verify every crack by round-trip: re-encrypt and compare bytes before declaring success.
