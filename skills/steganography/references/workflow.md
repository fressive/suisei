# Stego Field Playbook

Goal: identify the real container, then locate the payload. Triage order matters — do not jump to LSB extraction before the container layer is resolved.

## Container Identification

**When to use:** Always, first. Every downstream technique depends on knowing the true format.

| Step | Action | Command |
|---|---|---|
| 1 | Type the file; distrust the extension | `file target` |
| 2 | Check size and any trailing data | `ls -lah target` |
| 3 | Dump leading bytes for magic-number confirmation | `xxd -g 1 -l 32 target` |
| 4 | Read first 32 bytes as 4-byte magic values | `xxd -g 4 -l 32 target` |

Notes:
- If `file` and the extension disagree, trust the signature bytes.
- `file` is heuristic; malformed or polyglot input can fool it. Verify with magic bytes.
- Treat composite formats as containers: OOXML (`.docx`/`.xlsx`/`.pptx`) are ZIP packages; many JPEGs carry embedded ICC/EXIF/thumbnail blobs; PDF can hide arbitrary streams.

## Metadata Harvesting

**When to use:** Payload is hidden in metadata, EXIF, XMP, IPTC, or document properties.

```
exiftool target
exiftool -a -u -g1 target
exiv2 target
```

- Inspect for base64-looking comments, unusual `Comment`/`Description` fields, custom tags, and non-standard XMP blocks.
- Print raw tag bytes when a value looks truncated or double-encoded:
  `exiftool -b -Comment target > comment.bin`

## String Triage

**When to use:** Quick pass for flags, plaintext hints, URLs, and base64 before any decoding work.

```
strings -n 6 target | head
strings -n 6 target | tail
strings -n 6 target > strings.txt
```

Multi-encoding passes (16-bit little-endian and 16-bit big-endian cover UTF-16LE/BE):

```
strings -e l -n 6 target | head
strings -e b -n 6 target | head
```

- Scan the output for base64 runs, then decode:
  `grep -oE '[A-Za-z0-9+/]{20,}={0,2}' strings.txt | while read b; do echo "$b" | base64 -d 2>/dev/null; done`
- Rotate strings for ROT13/Caesar: `tr 'A-Za-z' 'N-ZA-Mn-za-m' < strings.txt | grep -i flag`
- Brute single-byte XOR across the whole file, then grep the decoded output:
  ```
  python3 - <<'EOF'
  d=open('target','rb').read()
  for k in range(1,256):
    o=bytes(b^k for b in d)
    if b'flag' in o.lower() or b'ctf' in o.lower():
        open(f'xor_{k:02x}.bin','wb').write(o); print(k)
  EOF
  ```

## Embedded File Detection

**When to use:** Payload is a nested archive, image, or executable hidden inside a container.

```
binwalk target
binwalk -e target
binwalk --dd '.*' target
```

- If `-e` extraction fails but signatures are reported, carve manually at each reported offset:
  ```
  dd if=target of=carved.bin bs=1 skip=<OFFSET>
  file carved.bin
  ```
- If the input is a disk image rather than a single file, carve candidate files first (foremost / scalpel / photorec), then run this workflow on each carved artifact.
- Extract with foremost when signatures are damaged or the format is unknown:
  ```
  foremost -i target -o carved_dir
  ```

## Container / Appended-Data Payloads

**When to use:** Extra bytes trail a valid file, or a ZIP is disguised under a non-ZIP extension.

Fast checks:

```
binwalk target
tail -c 200 target | xxd
```

- Many formats ignore trailing bytes: ZIP, PDF, PNG (after IEND), JPEG (after EOI), scripts, ELF.
- Carve from a known offset:
  ```
  dd if=target of=carved.bin bs=1 skip=<OFFSET>
  file carved.bin
  ```
- Trim trailing junk back to the original structure and diff against a clean copy:
  ```
  cmp original.jpg stego.jpg -b -l
  ```
  The first differing byte offset marks the injection point.
- Try ZIP parsers regardless of extension:
  ```
  7z l target
  unzip -l target
  ```

## Image Techniques

**When to use:** Target is PNG, BMP, or another raster format.

**Preconditions:** `zsteg` (Ruby gem), `pngcheck`, ImageMagick `magick`; StegoVeritas / Stegsolve require Java or a browser.

Structure validation and channel inspection:

```
pngcheck -v target.png
magick identify -verbose target.png
```

LSB / bit-plane enumeration (PNG, BMP):

```
zsteg -a target.png
zsteg -a --bits-per-sample 1 target.png
```

- `zsteg` output lines look like `b1, r0, r1, ..` — the channel/order prefix tells you the extraction order to replay manually.
- Extract a single channel into a new file for viewing:
  ```
  magick target.png -channel R -separate out_r.png
  magick target.png -channel B -separate out_b.png
  ```
- Bit-plane transforms (visual filters) when content appears only after channel/plane manipulation:
  ```
  magick target.png -define png:color-type=0 -depth 1 plane_%[fx:u*7+1].png
  ```
  Prefer Stegsolve/StegoVeritas for GUI exploration of R/G/B/A planes, bit order, and LSB combinations.
- Check for trailing data after the PNG IEND chunk:
  ```
  python3 - <<'EOF'
  d=open('target.png','rb').read()
  i=d.find(b'IEND')+8
  print('trailing bytes:', len(d)-i); open('tail.bin','wb').write(d[i:])
  EOF
  ```

## Audio Techniques

**When to use:** Target is WAV, MP3, FLAC, or another audio file.

**Preconditions:** `ffmpeg` for stream inspection; Sonic Visualiser for spectrograms; DTMF decoders for tone analysis.

Stream decode and inspection:

```
ffmpeg -v info -i target -f null -
ffmpeg -i target out.wav
```

- Look for a second stream, embedded data chunk, or a suspicious trailing payload in the container.
- Spectrogram first: open the decoded WAV in Sonic Visualiser and read the spectrogram for hidden text, a second image, or high-frequency modulated data.
- If the audio is structured tones, test DTMF decoding:
  ```
  multimon-ng -a target.wav
  ```
- Compare LSB of 16-bit samples (classic audio LSB stego) with a Python pass:
  ```
  python3 - <<'EOF'
  import wave, numpy as np
  w=wave.open('target.wav','rb'); d=np.frombuffer(w.readframes(w.getnframes()),dtype=np.int16)
  bits=(d&1).astype(np.uint8)
  out=np.packbits(bits).tobytes()
  open('lsb.bin','wb').write(out)
  print(out[:200])
  EOF
  ```

## Near-Stogo Encoding Patterns

**When to use:** Extracted blob is not a known format but has a structural signature.

QR code from binary pixels:

```
python3 - <<'EOF'
import math
n=len(open('blob.bin','rb').read())
print(n, math.isqrt(n), math.isqrt(n)**2==n)
EOF
```

- A perfect-square length means the blob may be raw 1-bit pixel data. Write it out as a 1-bit image at the square side length, then decode:
  ```
  magick -size 50x50 -depth 1 gray:blob.bin out.png
  zbarimg out.png
  ```
- Braille-encoded ASCII: translate the braille pattern column by column (U+2800 base + 8 dot bits) and decode the resulting letters.

## Tooling Reference

| Tool | Use | Command |
|---|---|---|
| binwalk | signature scan, extraction | `binwalk file`, `binwalk -e file` |
| foremost | carving from damaged/unknown containers | `foremost -i file -o out_dir` |
| exiftool / exiv2 | metadata extraction | `exiftool file`, `exiv2 file` |
| file / strings | format and content triage | `file file`, `strings -n 6 file` |
| cmp | byte-level diff against original | `cmp a b -b -l` |
| xxd | hex/magic inspection | `xxd -g 1 -l 32 file` |
| zsteg | LSB / bit-plane enumeration | `zsteg -a file.png` |
| pngcheck | PNG chunk validation | `pngcheck -v file.png` |
| magick | channel/plane transforms | `magick identify -verbose file` |
| ffmpeg | audio stream decode | `ffmpeg -v info -i file -f null -` |
| zbarimg | QR decode | `zbarimg file.png` |

**Bundled option:** `DominicBreuker/stego-toolkit` ships a Docker image with the common stego tools preinstalled — use it when the host lacks a tool rather than installing each one individually.

```
docker run --rm -it -v "$PWD":/data dominicbreuker/stego-toolkit:latest /bin/bash
```

**Reference collections:** `0xRick` steganography resources; `dCode` binary-image converter; Branah braille translator.
