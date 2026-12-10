# File-Type Field Playbook

**When to use:** An engagement hands you an opaque artifact — a binary that "must be a script", an office doc that "opens fine", a media file "with nothing in it" — and you need to recover executable content, hidden payloads, or structural evidence quickly. Every procedure below is local, offline, and reproducible.

## Triage order

| Artifact | First move | Then |
|---|---|---|
| Unknown binary | `file` + `xxd -l 64` | Section-specific below |
| `.exe`/`.elf` that behaves oddly | `strings -n 6` | Python / .NET / VBS detection |
| Document (doc/xls/pdf) | `oleid` / `pdfid` | Office or PDF procedure |
| Media | `ffprobe` | Audio/video procedure |
| Archive | `zipinfo -v` | ZIP procedure |

**Global safety:** Work on copies, hash every artifact before touching it, and never detonate a file on the workstation.

```bash
sha256sum evidence.bin | tee evidence.sha256
mkdir -p work && cp --reflink=auto evidence.bin work/ && cd work
chmod u+w evidence.bin
```

---

## Decompile Compiled Python Binaries (exe, elf)

**When to use:** The target is a PyInstaller/frozen bundle, a `__pycache__` artifact, or a binary whose strings mention `.pyc`/`Py_`/`pyi-` — you need source or bytecode-level logic.

Actions:

1. Confirm the flavor and magic number before picking a tool.
2. Split container from payload (PyInstaller vs raw `.pyc`).
3. Extract `.pyc` from the container, or carve it from the binary by magic.
4. Decompile with the version-appropriate tool; fall back to disassembly.
5. If decompilation fails, the bytecode is still fully recoverable via `marshal` + `dis`.

Step 1 — identify:

```bash
file evidence.bin
strings -a -n 4 evidence.bin | grep -Ei 'pyinstaller|python3[0-9]{1,2}|_MEIPASS|\.pyc$' | head -30
```

Step 2 — PyInstaller extraction (run inside a disposable VM; the archive may execute code):

```bash
python3 pyinstxtractor.py evidence.bin
python3 -m PyInstaller.utils.cliutils.archive_viewer evidence.bin
```

Step 3 — carve raw `.pyc` by magic bytes:

```bash
python3 - <<'PY'
import re,sys
data=open('evidence.bin','rb').read()
magics={b'\xe3\x0d\x0d\x0a':"3.7",b'\x16\x0d\x0d\x0a':"3.8",b'\xa7\x0d\x0d\x0a':"3.9",
        b'\x6f\x0d\x0d\x0a':"3.10",b'\x6f\x0e\x0d\x0a':"3.11",b'\xa7\x0e\x0d\x0a':"3.12"}
for m,v in magics.items():
    for mo in re.finditer(re.escape(m),data):
        print(hex(mo.start()), v)
PY
```

Step 4 — pick a decompiler by bytecode version:

| Bytecode | Tool | Notes |
|---|---|---|
| ≤ 3.8 | `uncompyle6`, `decompyle3` | mature, strict version check |
| 3.9–3.11 | `pycdc` (Decompyle++) | builds from source; tolerant |
| 3.12+ | `pycdc` | partial; expect gaps |
| any | `dis` | always works |

```bash
pip install uncompyle6 decompyle3
uncompyle3 -o out/ payload.pyc
git clone https://github.com/zrax/pycdc && cmake -S pycdc -B pycdc/build && cmake --build pycdc/build
./pycdc/build/pycdc payload.pyc > payload.py
```

Step 5 — guaranteed fallback (header is 16 bytes for CPython 3.7+):

```python
import marshal, dis, sys
data = open('payload.pyc','rb').read()
code = marshal.loads(data[16:])
dis.dis(code)
print(code.co_names)
print(code.co_consts)
```

---

## Browser Artifacts

**When to use:** You hold a user profile directory, a disk image, or a memory dump containing a browser profile and need history, downloads, cookies, tokens, or autofill data — typically for access-privilege context or session theft assessment.

Actions:

1. Locate profiles per browser/OS.
2. Query the SQLite stores read-only (never let the live browser write while you read).
3. Convert browser-specific timestamps.
4. Extract credential stores and assess encryption strength.
5. Harvest tokens and extension-held secrets.

Step 1 — profile paths:

| Browser | Linux | Windows | macOS |
|---|---|---|---|
| Chrome/Chromium | `~/.config/google-chrome/<Profile>` | `%LOCALAPPDATA%\Google\Chrome\User Data\<Profile>` | `~/Library/Application Support/Google/Chrome/<Profile>` |
| Edge | `~/.config/microsoft-edge/<Profile>` | `%LOCALAPPDATA%\Microsoft\Edge\User Data\<Profile>` | `~/Library/Application Support/Microsoft Edge/<Profile>` |
| Firefox | `~/.mozilla/firefox/<profile>.default` | `%APPDATA%\Mozilla\Firefox\Profiles` | `~/Library/Application Support/Firefox/Profiles` |

Step 2 — copy then query:

```bash
cp "$PROFILE/History" /tmp/hist.db
sqlite3 /tmp/hist.db "select datetime(last_visit_time/1000000-11644473600,'unixepoch'),url,title from urls order by last_visit_time desc limit 60;"
sqlite3 /tmp/hist.db "select target, path, start_time from downloads order by start_time desc limit 40;"
sqlite3 "$PROFILE/Login Data" "select origin_url, username_value, length(encrypted_value) from logins;"
sqlite3 "$PROFILE/Cookies" "select host_key, name, length(encrypted_value) from cookies where host_key not like '%google.com';"
```

Step 3 — timestamps: Chrome = microseconds since 1601-01-01 (subtract 11644473600); Firefox `places.sqlite` uses Unix epoch natively.

Step 4 — credential decryption:

```bash
pip install browser_cookie3
python3 - <<'PY'
import browser_cookie3
for c in browser_cookie3.chrome(domain_name="target.local"):
    print(c.domain, c.name, c.value, c.expires)
PY
```

Preconditions: decryption succeeds only with the user's DPAPI key (Windows, same user profile + master key), or the plaintext encryption key from Local State (Linux), or the macOS Keychain item `Chrome Safe Storage` (requires access to that user's keychain login). Without the key, values remain AES ciphertext — report them as encrypted, not empty.

Step 5 — other high-value stores:

| File | Contents |
|---|---|
| `Local Storage/leveldb/` | app tokens, JS storage |
| `IndexedDB/` | offline app data |
| `Session Storage/` | ephemeral tokens |
| `Web Data` | autofill, credit cards (encrypted) |
| `Preferences` | extension list, profile metadata |
| `Network/Cookies` | modern cookie path |
| `Login Data` | saved credentials |

```bash
strings -a "$PROFILE/Local Storage/leveldb/*.log" | grep -Ei 'eyJ[A-Za-z0-9_-]{10,}|sk_live|AIza|ghp_|AKIA' | head -40
```

---

## Deobfuscation of VBS (cscript.exe)

**When to use:** A `.vbs`, `.js`, `.hta`, or `.wsf` drops through `cscript.exe`/`wscript.exe` and its logic is hidden behind `Chr()`, string concatenation, `Replace`, `Base64`, or `Execute`.

Actions:

1. Read the script raw; capture the deobfuscation surface.
2. Enumerate the obfuscation primitives and decode each layer.
3. Resolve `Execute`/`Eval` payloads by static reconstruction, not execution.
4. If reconstruction stalls, execute in a sandboxed VM with network egress blocked and capture runtime strings.
5. Record final payload indicators.

Step 1 — surface the script:

```bash
file sample.vbs
cat -v sample.vbs | head -60
olevba sample.vbs 2>/dev/null || true
```

Step 2 — decode primitives (works on layered scripts):

```python
import re, base64
s = open('sample.vbs','rb').read().decode('latin-1')
s = re.sub(r'Chr\((\d+)\)', lambda m: chr(int(m.group(1))), s, flags=re.I)
s = re.sub(r'StrReverse\((.*?)\)', lambda m: m.group(1)[::-1], s, flags=re.I)
s = re.sub(r'Replace\((".*?"|\'.*?\')\s*,\s*(".*?"|\'.*?\')\s*,\s*(".*?"|\'.*?\')\)',
           lambda m: m.group(1).strip('"\'').replace(m.group(2).strip('"\''), m.group(3).strip('"\'')), s, flags=re.I)
b64 = re.findall(r'FromBase64String\("([A-Za-z0-9+/=]+)"\)', s)
for b in b64:
    print(base64.b64decode(b))
```

Step 3 — resolve the dynamic sink:

```python
import re
for m in re.finditer(r'(Execute|Eval)\s*\(?\s*([^\r\n]{0,4000})', s, flags=re.I):
    print("SINK:", m.group(1), "ARG:", m.group(2)[:2000])
```

Step 4 — sandbox execution (Windows VM, isolated snapshot, host-only network):

```powershell
cscript //nologo //B sample.vbs
reg add "HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings\Zone 3" /v "1603" /t REG_DWORD /d 1 /f
```

Step 5 — detect the loader pattern (`WScript.Shell` + `Run`/`Exec`, `XMLHTTP`, `ADODB.Stream`, `Chr` density):

```bash
grep -Eio 'WScript\.Shell|XMLHTTP|ADODB\.Stream|PowerShell|cmd\.exe|FromBase64String|Execute' sample.vbs | sort | uniq -c
```

---

## Local Cloud Storage Credentials

**When to use:** A workstation has credentials for a storage backend or SaaS and you need to enumerate reachable buckets/containers and assess scope of access — for impact assessment or to pivot inside the authorized tenant.

Actions:

1. Inventory cloud CLI configs, token caches, and credential files.
2. Decrypt/obscure-reveal rclone secrets; read plain config files for the rest.
3. List remote contents non-destructively.
4. Enumerate identities and permissions to establish blast radius.
5. Do not exfiltrate beyond what the assessment scope permits; prefer metadata listing.

Step 1 — inventory:

```bash
ls -la ~/.aws ~/.config/gcloud ~/.azure ~/.config/rclone ~/.netrc ~/.git-credentials 2>/dev/null
```

| Store | File | Secret form |
|---|---|---|
| AWS | `~/.aws/credentials` | plaintext keys / `aws_session_token` |
| AWS SSO | `~/.aws/sso/cache/*.json` | access/refresh tokens |
| GCP | `~/.config/gcloud/credentials.db` | sqlite, encrypted refresh token |
| GCP ADC | `~/.config/gcloud/application_default_credentials.json` | refresh token |
| Azure | `~/.azure/azureProfile.json`, `~/.azure/msal_token_cache.json` | tenant/user JSON |
| rclone | `~/.config/rclone/rclone.conf` | obscured (base64 + XOR) |
| generic | `~/.netrc`, `.git-credentials` | plaintext |

Step 2 — reveal rclone secrets (requires the config file only):

```bash
rclone config reveal
rclone config file
```

Step 3 — non-destructive listing:

```bash
aws sts get-caller-identity
aws s3 ls
rclone lsd remote:
rclone ls remote: --max-depth 2
```

Step 4 — scope:

```bash
aws iam get-user
aws iam list-attached-user-policies --user-name "$USER"
gcloud auth list
az account show
```

---

## Office File Analysis

**When to use:** A `.doc/.xls/.ppt` (OLE) or `.docx/.xlsx` (OOXML) file is the suspected delivery vector — you need to find macros, DDE/external references, embedded objects, or the embedded payload.

Actions:

1. Classify container: OLE (CFB) vs OOXML (ZIP) vs RTF vs encrypted.
2. Enumerate streams and OLE objects.
3. Extract and deobfuscate macros (VBA, XLM, DDE, PowerShell in OOXML).
4. Recover embedded objects and droppers.
5. Decrypt when a password is in scope and available.

Step 1 — classify:

```bash
file doc.bin
oleid doc.bin
7z l doc.bin
```

Step 2 — enumerate:

```bash
oleobj doc.bin 2>/dev/null || oledump.py doc.bin
python3 oletools/oleid/oleid.py doc.bin
python3 oletools/oledump/oledump.py doc.bin
python3 oletools/olevba/olevba.py doc.bin
```

Step 3 — OOXML macro and external-target hunting:

```bash
mkdir -p x && cd x && unzip -o -q ../doc.docx
grep -aoE 'https?://[^"<> ]+' word/_rels/document.xml.rels xl/_rels/workbook.xml.rels | sort -u
grep -aoE '<w:instrText[^>]*>[^<]*' word/document.xml | grep -Ei 'DDE|cmd|powershell|mshta|javascript'
grep -aoE 'msoApplication|DDEAUTO|Excel.Sheet' -r . | sort -u
```

Step 4 — embedded objects and payloads:

```bash
ls -l word/embeddings/ xl/embeddings/ 2>/dev/null
7z x -y doc.bin -oobj && ls -R obj
strings -a -n 8 obj/* | grep -Ei 'powershell|FromBase64|http://|MZ' | head -30
```

Step 5 — encryption:

```bash
pip install msoffcrypto-tool
msoffcrypto-tool encrypted.docx decrypted.docx -p "$PASSWORD"
```

Precondition: `msoffcrypto-tool` handles agile/standard ECMA-376 encryption only; it cannot break an unknown password. Encrypted OOXML with `EncryptedPackage` = OLE wrapper.

---

## PDF File Analysis

**When to use:** A PDF needs triage for active content (`/JavaScript`, `/OpenAction`, `/AA`), embedded files, embedded Flash/JS, obfuscated scripts, or exfiltration channels.

Actions:

1. Get the structural summary (pages, version, encryption, form flags).
2. Dump and decompress all streams.
3. Search for active-content keys and embedded files.
4. Extract JS and deobfuscate character-code construction.
5. Render/extract images and fonts for follow-on analysis.

Step 1 — summary:

```bash
pdfinfo file.pdf
pdfid file.pdf
```

Step 2 — decompress:

```bash
qpdf --qdf --object-streams=disable file.pdf qdf.pdf
qpdf --stream-data=uncompress file.pdf raw.pdf
mutool clean -d -s file.pdf
pdftotext file.pdf out.txt
```

Step 3 — active content scan:

```bash
python3 pdf-parser.py file.pdf
strings -a raw.pdf | grep -E '/JavaScript|/JS|/OpenAction|/AA|/Launch|/EmbeddedFile|/RichMedia' | sort -u
qpdf --show-object=trailer file.pdf
```

Step 4 — extract JS and decode obfuscation:

```bash
python3 - <<'PY'
import re
s=open('raw.pdf','rb').read().decode('latin-1')
js=re.findall(r'stream\r?\n(.*?)endstream', s, re.S)
for j in js:
    if 'eval' in j or 'unescape' in j or 'fromCharCode' in j:
        print(j[:4000])
PY
```

```python
import re
js = open('js.txt').read()
js = re.sub(r'\\x([0-9a-fA-F]{2})', lambda m: chr(int(m.group(1),16)), js)
js = re.sub(r'\\([0-7]{1,3})', lambda m: chr(int(m.group(1),8)), js)
js = re.sub(r'String\.fromCharCode\(([^)]*)\)',
            lambda m: ''.join(chr(int(x.strip())) for x in m.group(1).split(',') if x.strip()), js)
print(js)
```

Step 5 — artifacts:

```bash
pdfimages -list file.pdf
pdffonts file.pdf
pdfdetach -list file.pdf && pdfdetach -saveall file.pdf
```

---

## SVG Font Glyph Analysis and Web DRM Deobfuscation

**When to use:** Two related needs — (a) a web/SVG asset hides text as glyph outlines or a subset font, so you must map glyphs back to characters; (b) an EME-protected stream (Widevine/PlayReady) needs the content key path for authorized analysis.

Actions — glyph analysis:

1. Determine whether the artifact is SVG font (`<font>`), a font file, or a glyph-map table.
2. Extract the unicode→path mapping.
3. Rebuild legible text via OCR/shape matching or a custom renderer.
4. Dump font `cmap`/glyph names for mapping.

```bash
pip install fonttools brotli
ttx -o font.ttx font.woff2
woff2_decompress font.woff2
python3 - <<'PY'
from fontTools.ttLib import TTFont
f=TTFont('font.ttf')
for t in f['cmap'].tables:
    for cp,name in t.cmap.items():
        print(hex(cp), name)
PY
```

SVG font extraction:

```python
import re, xml.etree.ElementTree as ET
t=ET.parse('icon.svg'); root=t.getroot()
for g in root.iter('{http://www.w3.org/2000/svg}glyph'):
    print(g.get('unicode'), g.get('glyph-name'), (g.get('d') or '')[:80])
```

Actions — DRM/EPME key path:

1. Confirm the container and DRM system (`ftyp` brand, `sinf`/`pssh` boxes).
2. Capture the license request during playback (TLS interception on the client's own device, in-scope).
3. Extract the KID and content key from the license response.
4. Decrypt with `mp4decrypt`/Shaka Packager for authorized review only.

```bash
mp4dump encrypted.mp4 | grep -Ei 'pssh|sinf|kid|schm'
python3 mp4decrypt.py --key 1:${KID}:${KEY} --output out.mp4 encrypted.mp4
shaka-packager in=encrypted.mp4 stream_descriptor='video/mp4;codecs=avc1' out=dec.mp4
```

Preconditions: DRM decryption is only viable when the license server issues a usable key for the client fingerprint; Widevine requires the CDM (`libwidevinecdm.so`) and a matching device/identity, and license servers actively bind keys to device IDs. Without a valid license response, no offline key recovery path exists — do not attempt to patch the CDM.

---

## Structural File Format Exploit Detection

**When to use:** You suspect a parser bug (heap overflow, integer overflow, unbounded recursion) in the target's file handling and want evidence of reachability, hardening gaps, and a reproducible test harness.

Actions:

1. Fingerprint the parser stack and target hardening.
2. Enumerate the format's magic/structure and validation surface.
3. Baseline with a valid file; then fuzz with coverage-guided or mutation fuzzing.
4. Triage crashes by sanitizer output and diff the vulnerable path.
5. Produce a minimal reproducer.

Step 1 — hardening:

```bash
file target
checksec --file=target
readelf -h target | grep -E 'Type|Entry'
```

| Check | Command | Weak signal |
|---|---|---|
| PIE | `checksec` | `No PIE` |
| NX | `checksec` | `NX disabled` |
| Canary | `checksec` | `No canary found` |
| RELRO | `checksec` | `No RELRO` |

Step 2 — structure validation:

```bash
pngcheck -v file.png
unzip -t file.zip
ffprobe -v error file.mp4
trid -d file.bin
```

Step 3 — fuzzing:

```bash
# coverage-guided (AFL++)
afl-fuzz -i corpus -o out --target @@ /tmp/@@
# libFuzzer harness
clang -g -O1 -fsanitize=address,undefined -fno-omit-frame-pointer harness.c -o harness
./harness -runs=100000 corpus/
# mutation fuzzing without instrumentation
radamsa -o out.bin --seed 1337 --count 500 file.bin
```

Step 4 — triage:

```bash
ASAN_OPTIONS=abort_on_error=1:symbolize=1 ./harness crash-abc123
```

Step 5 — minimize the reproducer:

```bash
afl-tmin -i crashing -o minimized -- ./target @@
```

---

## PNG Tricks

**When to use:** A PNG contains more than pixels — embedded metadata, appended archives/executables (polyglots), LSB steganography, unusual chunk ordering, or tampered IDAT streams.

Actions:

1. Walk the chunk table in order.
2. Inspect metadata chunks and any chunk after `IEND`.
3. Extract and reassemble pixel data; test for steganography.
4. Detect appended/polyglot payloads with carving tools.
5. Repair or re-encode when the file is malformed.

Step 1 — chunk walk:

```bash
python3 - <<'PY'
import struct,sys,zlib
d=open('file.png','rb').read()
assert d[:8]==b'\x89PNG\r\n\x1a\n'
i=8
while i<len(d):
    ln=struct.unpack('>I',d[i:i+4])[0]; typ=d[i+4:i+8]
    print(typ.decode('latin-1'), ln, 'off', i)
    if typ==b'IEND':
        print("trailing bytes:", len(d)-(i+12)); break
    i+=12+ln
PY
```

Step 2 — metadata:

```bash
exiftool file.png
pngcheck -v file.png
strings -a file.png | grep -Ei 'author|comment|software|Create|xp:|comment|Source'
```

Step 3 — stego / appended payload:

```bash
zsteg file.png
binwalk file.png
steghide extract -sf file.png -p "$PASSWORD" -xf out.txt
```

Step 4 — pixel extraction:

```bash
python3 - <<'PY'
import struct,zlib
d=open('file.png','rb').read(); i=8; idat=b''
while i<len(d):
    ln=struct.unpack('>I',d[i:i+4])[0]; typ=d[i+4:i+8]; data=d[i+8:i+8+ln]
    if typ==b'IDAT': idat+=data
    i+=12+ln
raw=zlib.decompress(idat)
open('raw.idat','wb').write(raw)
PY
```

Step 5 — repair:

```bash
convert file.png fixed.png
pngcrush -q -brk file.png fixed2.png
```

---

## Video and Audio File Analysis

**When to use:** Media is the carrier: subtitles carry commands, containers hide extra streams, frames carry steganography, audio carries DTMF/tones/embedded data.

Actions:

1. Dump container/stream inventory.
2. Extract all streams, subtitles, and attachments losslessly.
3. Inspect container-level metadata atoms.
4. Analyze audio visually (spectrogram) for tones/DTMF and inspect frames for LSB data.
5. Cross-check against embedded-object scripts.

Step 1 — inventory:

```bash
ffprobe -v error -show_format -show_streams -of json file.mp4
exiftool -a -G1 file.mp4
mp4dump file.mp4 | head -80
```

Step 2 — extract:

```bash
ffmpeg -v error -i file.mp4 -map 0 -c copy out.mkv
mkvextract tracks file.mkv 0:sub.srt
ffmpeg -v error -i file.mp4 -map 0:a -ac 1 -ar 44100 out.wav
```

Step 3 — subtitles / atoms:

```bash
strings -a -n 5 file.mp4 | grep -Ei 'powershell|cmd\.exe|http://|base64' | head -30
```

Step 4 — audio visual:

```bash
ffmpeg -v error -i out.wav -lavfi showspectrumpic=s=1920x1080:legend=1 spec.png
ffmpeg -v error -i out.wav -lavfi showspectrumpic=s=1920x1080:legend=1:color=intensity spec2.png
```

Step 5 — frame-level stego:

```bash
mkdir -p frames && ffmpeg -v error -i file.mp4 frames/%05d.png
zsteg frames/*.png | head -40
```

---

## ZIP Tricks

**When to use:** An archive hides nested payloads, password protection, header/central-directory mismatches (parser confusion), zip bombs, or polyglot content.

Actions:

1. List entries with sizes and compression ratio.
2. Inspect raw structures for mismatches and extra fields.
3. Detect nesting and polyglots.
4. Attack known-plaintext or brute-force the password only within scope.
5. Extract safely with bomb/ratio guards.

Step 1 — inventory:

```bash
zipinfo -v file.zip
zipinfo -1 file.zip
unzip -l file.zip
```

Step 2 — raw structure:

```bash
zipdetails --scan file.zip
python3 - <<'PY'
import zipfile
z=zipfile.ZipFile('file.zip')
for i in z.infolist():
    ratio = i.file_size/i.compress_size if i.compress_size else float('inf')
    print(f"{i.filename:40s} {i.file_size:>12} {ratio:8.1f} enc={bool(i.flag_bits & 1)}")
PY
```

Step 3 — nesting / polyglot:

```bash
7z l file.zip
unzip -p file.zip inner.zip > inner.zip && unzip -l inner.zip
binwalk file.zip
```

Step 4 — password paths (authorized):

```bash
zip2john file.zip > hash.txt && john --wordlist=rockyou.txt hash.txt
fcrackzip -u -D -p "$PASSWORD" file.zip
bkcrack --cipher "1:2" -C out.zip -c plaintext.txt -p "$PASSWORD"
```

`bkcrack` needs a known plaintext of the same length (use the file's own header/known comment).

Step 5 — safe extraction:

```bash
unzip -o -d out file.zip
bsdtar -xf file.zip -C out
7z x -y file.zip -oout
```

Zip bomb indicators: single entry with ratio > 1000, or total uncompressed size > 100× compressed size; cap with `ulimit -f` and a dedicated extraction host.

---

## Mach-O Entitlements and IPSW Indexing

**When to use:** A macOS/iOS binary or a firmware image (`.ipsw`) carries entitlements, embedded plists, or a large binary blob set where you need capability mapping (sandbox relaxations, keychain groups, entitlements) or to index what changed between builds.

Actions — Mach-O:

1. Identify format (fat vs thin, architecture).
2. Dump entitlements from the signature blob.
3. Parse load commands and linked libraries.
4. Compare against a baseline binary.

```bash
file target
lipo -info target
codesign -d --entitlements - --xml entitlements.plist target
codesign -dvvv target 2>&1 | head -30
ldid -e target
otool -l target | grep -A3 LC_CODE_SIGNATURE
```

If `codesign` is unavailable (non-macOS host), use a Python parser:

```bash
pip install lief
python3 - <<'PY'
import lief
m = lief.MachO.parse('target')
for c in m:
    print(c.header.cpu_type, list(c.libraries))
PY
```

Step 2 — plists inside firmware:

```bash
plutil -p plist.bin
python3 - <<'PY'
import plistlib
print(plistlib.load(open('plist.bin','rb')))
PY
```

Step 3 — IPSW indexing:

```bash
# index all Mach-O / plist blobs inside a firmware
ipsw fw --scan ipsw/root
ipsw macho info ipsw/root/DeviceTree/...
# build manifests
ipsw plist extract ipsw/BuildManifest.plist
```

```bash
# index without external tooling
unzip -l firmware.ipsw | grep -Ei 'BuildManifest|restore\.plist|\.dylib$|\.plist$' | head -60
```

Step 4 — differential analysis across builds:

```bash
ipsw diff fw-1.ipsw fw-2.ipsw
```

Preconditions: firmware blobs are content-addressed; index the manifest first to map logical component → file offset before extracting a blob. Entropy/encryption (e.g., FairPlay-protected images) will block readable indexing — record as encrypted rather than missing.

---

## Consolidated indicators to log

| Category | Capture |
|---|---|
| Hashes | `sha256sum` of every artifact and every extracted child |
| Strings | final decoded payload text, URLs, IPs, mutexes |
| Network | domains, URIs, User-Agent, ports, license endpoints |
| Host | file paths, registry keys, scheduled tasks, service names |
| Time | first-seen timestamps, embedded compile times (PE/Mach-O headers) |
| Provenance | exact tool + version used for each decode step |
