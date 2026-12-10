# Text Steganography — Field Playbook

Operator procedures for finding and decoding hidden data in plain text, markup, and stylesheets. Work on copies; never mutate evidence.

## Evidence handling and normalization

**When to use:** any time a text artifact must be analyzed — always before decoding, so the original bytes stay intact.

| Step | Action | Command |
|---|---|---|
| 1 | Hash the original before touching it | `sha256sum artifact.txt \| tee artifact.txt.sha256` |
| 2 | Make a working copy; keep the original read-only | `cp -a artifact.txt work.txt && chmod 444 artifact.txt` |
| 3 | Confirm encoding (UTF-8 vs 16-bit vs binary) | `file artifact.txt; xxd artifact.txt \| head -3` |
| 4 | Detect byte-order marks and legacy UTF-16 | `xxd artifact.txt \| grep -i "ff fe\|fe ff\|ef bb bf"` |
| 5 | Show non-printable bytes as escaped text | `cat -v artifact.txt \| head -50` |
| 6 | Normalize only the copy (NFKC folds compatibility forms) | `python3 -c "import unicodedata,sys;print(unicodedata.normalize('NFKC',open(sys.argv[1],encoding='utf-8',errors='replace').read()))" work.txt > work.nfkc.txt` |

**Preconditions:** `xxd` (package `xxd`/`vim-common` on Debian, `xxd` in `busybox`), Python 3.8+ with `unicodedata` in stdlib.

## Codepoint census

**When to use:** first pass over any suspicious text — cheap, no dependencies, tells you which of the following techniques to run.

1. List every codepoint that is not plain ASCII and not a normal letter.
2. Flag invisible/format characters: zero-width, bidirectional controls, variation selectors, combining marks, BOM.
3. Record byte offsets so you can slice the carrier out precisely.

```bash
cat > probe.py <<'PY'
#!/usr/bin/env python3
import sys, unicodedata

ZW = {0x200B:'ZWSP',0x200C:'ZWNJ',0x200D:'ZWJ',0xFEFF:'BOM',0x2060:'WJ'}
BIDI = {0x200E,0x200F,0x202A,0x202B,0x202C,0x202D,0x202E,0x2066,0x2067,0x2068,0x2069}
VS = set(range(0xFE00,0xFE10)) | set(range(0xE0100,0xE01F0))

def classify(ch):
    o = ord(ch)
    if o in ZW: return ZW[o]
    if o in BIDI: return 'BIDI_CONTROL'
    if o in VS: return 'VARIATION_SELECTOR'
    if unicodedata.combining(ch): return 'COMBINING'
    if unicodedata.category(ch) == 'Cf': return 'FORMAT'
    if unicodedata.category(ch) == 'Cc' and ch not in '\n\r\t': return 'CONTROL'
    return None

data = open(sys.argv[1],'rb').read()
try:
    text = data.decode('utf-8')
except UnicodeDecodeError:
    print('[!] not valid UTF-8'); text = data.decode('utf-8','replace')

hits = [(i,ord(c),c,classify(c)) for i,c in enumerate(text) if classify(c)]
for i,o,c,tag in hits:
    print(f'line {text.count(chr(10),0,i)+1} off {i} U+{o:04X} {tag:16s} {c!r}')
print(f'\n[=] {len(hits)} suspicious codepoints, {len(data)} bytes')
print('[=] offsets:', ' '.join(str(h[0]) for h in hits))
PY
python3 probe.py work.txt
```

**Preconditions:** Python 3.8+. Expect the original evidence file to still be intact — run against `work.txt`.

## Zero-width character channel

**When to use:** the census reports `ZWSP`/`ZWNJ`/`ZWJ`/`BOM`/`WJ` clusters. Classic carrier-pair scheme: one invisible char = 1 bit (`ZWSP`=1, `ZWNJ`=0).

1. Confirm the carrier characters appear in a contiguous run with no visible text between them.
2. Extract bits by mapping each carrier char to 1 or 0.
3. Try both bit orders; the payload is usually ASCII or base64.
4. If bytes look like base64, decode one more layer.

```bash
cat > zw.py <<'PY'
#!/usr/bin/env python3
import sys, base64

PAIRS = {
 'ZWSP/ZWNJ':('\u200b','\u200c'),
 'ZWSP/ZWJ':('\u200b','\u200d'),
 'ZWSP/WJ':('\u200b','\u2060'),
 'ZWSP/BOM':('\u200b','\ufeff'),
 'LRM/RLM':('\u200e','\u200f'),
 'LRE/RLO':('\u202a','\u202e'),
}
def to_bytes(bits,lsb=False):
    bits = bits + '0'*((-len(bits))%8)
    if lsb: return bytes(int(bits[i:i+8][::-1],2) for i in range(0,len(bits),8))
    return bytes(int(bits[i:i+8],2) for i in range(0,len(bits),8))

text = open(sys.argv[1],'rb').read().decode('utf-8','replace')
for name,(one,zero) in PAIRS.items():
    bits = ''.join('1' if c==one else '0' for c in text if c in (one,zero))
    if len(bits) < 8: continue
    print(f'[*] {name}: {len(bits)} carrier chars')
    for lbl,raw in (('MSB-first',to_bytes(bits)),('LSB-first',to_bytes(bits,True))):
        print(f'   {lbl}: {raw[:40]!r}')
        try:
            d = base64.b64decode(raw, validate=True)
            if d: print(f'   {lbl} base64 -> {d[:80]!r}')
        except Exception: pass
PY
python3 zw.py work.txt
```

**Preconditions:** Python 3.8+. Carrier-pair assumption — if the tool reports only one carrier type, one bit per character is not the scheme; re-check the census for a second invisible char.

## Homoglyph substitution

**When to use:** visible text contains characters from a non-Latin script in otherwise Latin text (Cyrillic `а`/`е`, Greek `ο`/`ρ`), or a "password"/domain string does not resolve as expected.

1. Identify non-Latin codepoints in the string of interest.
2. Map lookalikes back to ASCII.
3. Re-run the ASCII version against the target (login form, DNS name, file path).
4. If the normalized text contains a base64-looking run, decode it.

```bash
cat > homo.py <<'PY'
#!/usr/bin/env python3
import sys, unicodedata, base64, re

CYR = {'а':'a','в':'b','с':'c','е':'e','ё':'e','н':'h','к':'k','м':'m','о':'o',
       'р':'p','т':'t','у':'y','х':'x','і':'i','ј':'j','ѕ':'s','һ':'h',
       'ԁ':'d','ԛ':'q','ԝ':'w','ӏ':'l'}
GRE = {'ο':'o','α':'a','ρ':'p','ν':'v','τ':'t','υ':'u','κ':'k','ι':'i',
       'ε':'e','β':'b','ζ':'z','η':'n','μ':'u','χ':'x','γ':'y','ϲ':'c'}

def script(ch):
    try: name = unicodedata.name(ch)
    except ValueError: return 'UNKNOWN'
    for s in ('LATIN','CYRILLIC','GREEK','ARMENIAN','CHEROKEE','FULLWIDTH','MATHEMATICAL'):
        if name.startswith(s): return s
    return unicodedata.category(ch)

text = open(sys.argv[1],'rb').read().decode('utf-8','replace')
found = [(i,c,script(c)) for i,c in enumerate(text)
         if not c.isspace() and ord(c) >= 0x80
         and unicodedata.category(c) != 'Cf' and script(c) != 'LATIN']
for i,c,s in found:
    print(f'off {i} U+{ord(c):04X} {s:12s} {c!r} -> {CYR.get(c,GRE.get(c,"?"))}')
print(f'[=] {len(found)} non-Latin codepoints in {len(text)} chars')
if len(sys.argv)>2 and sys.argv[2]=='--decode':
    conv = ''.join(CYR.get(c,GRE.get(c,c)) for c in text)
    print('\n[=] normalized:', conv)
    for m in re.finditer(r'[A-Za-z0-9+/=]{16,}', conv):
        try:
            d = base64.b64decode(m.group(0), validate=True)
            if d: print(f'[+] base64 -> {d!r}')
        except Exception: pass
PY
python3 homo.py work.txt --decode
```

**Preconditions:** Python 3.8+. Mapping table is Latin/Cyrillic/Greek only — for other scripts (Armenian, Cherokee, mathematical alphanumerics) substitute the relevant Unicode confusable data before decoding.

## Whitespace encoding

**When to use:** the file looks empty or trivial but has odd byte size, or a line carries trailing spaces/tabs that a formatter would strip.

1. Inventory trailing whitespace: which character carries the signal (space, tab) and how many per line.
2. Test the common carriers: trailing space present/absent, tab vs space, trailing-space count modulo 3 (stegsnow-style).
3. Build the bit/ternary stream and try both bit orders and base64.

```bash
cat > ws.py <<'PY'
#!/usr/bin/env python3
import sys, base64

lines = open(sys.argv[1],'rb').read().decode('utf-8','replace').split('\n')
data_lines = [l for l in lines if l.strip()]

def bits_to_bytes(bits,lsb=False):
    bits = bits + '0'*((-len(bits))%8)
    if lsb: return bytes(int(bits[i:i+8][::-1],2) for i in range(0,len(bits),8))
    return bytes(int(bits[i:i+8],2) for i in range(0,len(bits),8))

hist = {}
for l in data_lines:
    n = len(l) - len(l.rstrip(' \t'))
    hist[n] = hist.get(n,0)+1
print('[=] trailing whitespace count histogram:', hist)

cands = {
 'space present/absent': ''.join('1' if l.rstrip(' \t')!=l else '0' for l in data_lines),
 'tab vs space (leading)': ''.join('1' if l.startswith('\t') else '0' for l in data_lines),
 'space count mod 2':     ''.join(str((len(l)-len(l.rstrip(' ')))%2) for l in data_lines),
}
for name,b in cands.items():
    if len(b) < 8: continue
    print(f'[*] {name} ({len(b)} bits)')
    for lbl,raw in (('MSB',bits_to_bytes(b)),('LSB',bits_to_bytes(b,True))):
        pr = sum(1 for x in raw if 32<=x<127)
        print(f'   {lbl}: {raw[:48]!r} printable={pr}/{len(raw)}')
        try:
            d = base64.b64decode(raw, validate=True)
            if d: print(f'   {lbl} base64 -> {d[:80]!r}')
        except Exception: pass
PY
python3 ws.py work.txt
```

**Preconditions:** Python 3.8+. stegsnow-style encoders (Debian `stegsnow`, `steghide`) require a password; without it you can only recover the raw bitstream. If a password is known: `stegsnow -C work.txt` (Debian package `stegsnow`).

## CSS unicode-range channel

**When to use:** a stylesheet contains `@font-face` blocks whose `unicode-range` lists look arbitrary, or the page renders glyphs you did not expect.

1. Extract every `U+XXXX` value from the file.
2. Concatenate the hex digits in document order and decode as hex bytes.
3. If ranges use commas, split on commas first; if a range spans two codepoints, expand it.

```bash
grep -o "U+[0-9A-Fa-f]\+" styles.css | tr -d 'U+\n' | xxd -r -p
```

Comma-separated form (split before stripping):

```bash
grep -o "U+[0-9A-Fa-f]\+" styles.css | tr ',+' '\n' | grep -o "U+[0-9A-Fa-f]\+" | tr -d 'U+\n' | xxd -r -p
```

Python fallback for inconsistent formatting (handles `U+XXXX-YYYY` ranges):

```bash
python3 - styles.css <<'PY'
import re, sys
css = open(sys.argv[1], encoding='utf-8', errors='replace').read()
out = bytearray()
for m in re.finditer(r'unicode-range\s*:\s*([^;}]+)', css, re.I):
    for lo, hi in re.findall(r'U\+([0-9A-Fa-f]{1,6})(?:-([0-9A-Fa-f]{1,6}))?', m.group(1)):
        if hi:
            out += bytes(cp & 0xFF for cp in range(int(lo,16), int(hi,16)+1))
        else:
            out.append(int(lo,16) & 0xFF)
print(out.hex())
print(out.decode('ascii','replace'))
PY
```

**Preconditions:** `xxd` installed (`apt install xxd` on Debian). Note `tr ',+' '\n'` also converts the `+` in `U+` — the second `grep -o` re-extracts valid tokens, so run the two-stage form exactly as written.

## Bidirectional and variation-selector channels

**When to use:** the text renders in an unexpected order (RLO/LRE overrides), or contains emoji-style glyphs whose underlying bytes differ from what the screen shows.

1. Locate bidi controls and record their offsets; they can reverse the apparent reading order of everything after them.
2. Strip them on the copy and compare the resulting text with the raw one to expose the reversal.
3. Extract variation selectors as a separate byte stream (each selector is a 4-byte codepoint; the low bytes are often the hidden channel).

```bash
python3 - work.txt <<'PY'
import sys
text = open(sys.argv[1], encoding='utf-8', errors='replace').read()
BIDI = {0x200E:'LRM',0x200F:'RLM',0x202A:'LRE',0x202B:'RLE',0x202C:'PDF',
        0x202D:'LRO',0x202E:'RLO',0x2066:'LRI',0x2067:'RLI',0x2068:'FSI',0x2069:'PDI'}
clean = []
for ch in text:
    if ord(ch) in BIDI:
        print(f'bidi {BIDI[ord(ch)]} U+{ord(ch):04X} at off {len(clean)}')
        continue
    clean.append(ch)
stripped = ''.join(clean)
print('[=] bidi-stripped:', stripped)
vs = [c for c in text if 0xFE00 <= ord(c) <= 0xFE0F or 0xE0100 <= ord(c) <= 0xE01EF]
print('[=] variation selectors:', len(vs))
if vs:
    raw = b''.join(c.encode('utf-8') for c in vs)
    print('[=] vs bytes hex:', raw.hex())
    print('[=] vs bytes ascii:', raw.decode('ascii','replace'))
PY
```

**Preconditions:** Python 3.8+. On terminals/fonts without bidi support the reversal may not be visible at all — trust the codepoint positions, not the screen.

## Triage order

| Order | Technique | Signal that selects it |
|---|---|---|
| 1 | Evidence handling | always; establishes hash + working copy |
| 2 | Codepoint census | always; routes to every technique below |
| 3 | Zero-width channel | `ZWSP`/`ZWNJ`/`ZWJ`/`BOM` clusters |
| 4 | Homoglyph substitution | non-Latin codepoints in Latin text |
| 5 | Whitespace encoding | trailing spaces/tabs, odd byte size |
| 6 | CSS unicode-range | `@font-face` with arbitrary `U+` lists |
| 7 | Bidi / variation selectors | ordering anomalies, glyph mismatches |

## Recovery notes

- Every decoder prints both bit orders; payloads that are not ASCII show `printable=0/N` — a near-zero ratio means the bit order or carrier pairing is wrong, not that the file is empty.
- Base64 payloads appear twice in these schemes: raw bytes look like base64 text, and the decoded base64 is the plaintext. Decode twice when the first layer yields `[A-Za-z0-9+/=]`.
- If a password was used (stegsnow and similar), the recovered bitstream is still valid but garbled; brute-force short passwords against the recovered bytes rather than against the original file.
- Report the carrier technique, the offsets, and the decoded payload separately — the offsets are what let the defender strip the channel cleanly.
