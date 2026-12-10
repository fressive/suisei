# Image Steganography — Operator Playbook

Most image-stego tasks reduce to five buckets: LSB/bit-planes (PNG/BMP), metadata/comment payloads, PNG chunk-level anomalies or corruption repair, JPEG DCT-domain tooling, and frame-based hiding (GIF/APNG).

## Quick triage

| Bucket | Signals | First action |
|---|---|---|
| PNG/BMP | Chunk-level oddities, suspicious low-bit entropy | Run `zsteg -a`, then inspect palette/alpha planes |
| Metadata | Odd comments, EXIF/ICC blobs | `exiftool -a -u -g1`, `strings` |
| PNG chunks | Trailing bytes, ancillary chunks, broken headers | `pngcheck -v`, `binwalk`, `tail \| xxd` |
| JPEG | Metadata + DCT-domain hidden data | Metadata pass, then DCT tooling (OutGuess/F5 families) |
| GIF/APNG | Frame count, per-frame palette changes | Frame extraction, frame differencing, index masks |

Prioritize container-level evidence before deep content analysis.

## File identification and validation

**When to use:** first action on any suspected stego image.

1. Identify the real container and dimensions.

```
file suspect.png
magick identify -verbose suspect.png
```

2. Validate the container for corruption; PNG-specific:

```
pngcheck -v suspect.png
```

3. If the header reports implausible dimensions or a malformed CRC, repair before any pixel analysis — a broken header can hide content behind a parser failure.

## Metadata and string extraction

**When to use:** always; metadata payloads are the cheapest win.

1. Dump all metadata groups, including duplicates and unknown tags.

```
exiftool -a -u -g1 suspect.png
```

2. Sweep printable strings, including inside comments and profiles.

```
strings suspect.png
strings -n 4 suspect.png | head -50
```

3. High-signal PNG carriers to review manually: `tEXt`, `iTXt`, `zTXt` (zTXt is deflate-compressed), `iCCP` (ICC profile), `eXIf` (EXIF), plus any non-standard ancillary chunk.

4. Inspect ICC profiles and comments as blobs, not as text — they are frequently used as raw carriers.

## Embedded and appended content

**When to use:** the image renders as a normal picture but something else is inside.

1. Scan for embedded files and additional archives.

```
binwalk suspect.png
```

2. Inspect the tail of the file for data after the image stream (PNG viewers ignore bytes after `IEND`).

```
tail -c 512 suspect.png | xxd
```

3. If a payload appears after `IEND`, carve it out and identify it:

```
binwalk -e suspect.png
```

## LSB and bit-plane extraction

**When to use:** PNG/BMP tasks; the payload is in low-order pixel bits.

Mechanism: each channel (R/G/B/A) carries multiple bits; changing the least significant bit is visually near-invisible, so data is hidden there.

Expected challenge shapes:

- Payload confined to a single channel (e.g. R LSB only).
- Payload in the alpha channel (invisible in any RGB-only view).
- Payload compressed or base64/rot-encoded after extraction.
- Payload spread across planes, or recovered by XOR between two planes.

Additional families:

- LSB *matching* — the bit is not flipped but nudged ±1 to match a target value; plain LSB extractors return garbage, so compare neighbouring pixels for 1-LSB deviations.
- Palette/index-based hiding — indexed PNG/GIF stores an index per pixel, not RGB; converting to RGB erases the distinction.
- Alpha-only payloads — completely invisible in RGB views; always inspect the alpha plane separately.

## zsteg

**When to use:** fast sweep across LSB/bit-plane permutations on PNG/BMP.

**Precondition:** `zsteg` installed (`gem install zsteg`); input PNG or BMP.

1. Enumerate all extraction patterns.

```
zsteg -a file.png
```

2. Prioritize results that decode to printable text, base64, or a known file magic; verify by decoding the candidate, not by eye.

## StegoVeritas

**When to use:** when `zsteg` finds nothing but the challenge is PNG/BMP; it runs a wider battery.

**Precondition:** `stegVeritas` installed (Python + ImageMagick).

1. Run the full battery against the original file.

```
stegVeritas file.png
```

2. It emits a results tree (metadata, transform, brute-force LSB variants). Read the tree; extract the promising output file and identify it.

## Stegsolve

**When to use:** manual visual analysis — channel isolation, plane inspection, XOR between planes, bit-plane stacking.

**Precondition:** Stegsolve (Java) available.

1. Load the original file (never a re-saved copy).
2. Run channel/plane isolations and XOR combinations.
3. For bit-plane viewing, use the LSB/BGR bit-plane views; a low plane that spells text or a QR is the answer.
4. Pair with an FFT pass when a faint periodic pattern is suspected.

## FFT-based visibility

**When to use:** content deliberately placed in frequency space, or a faint low-contrast pattern that survives bit-plane views.

1. Apply an FFT and inspect the resulting magnitude spectrum for unexpected low-frequency blocks, text shapes, or a concentrated blob.
2. Use an FFT viewer for visual inspection of the spectrum; use `FFTStegPic` to attempt decode from a known carrier image pair.
3. Web-based triage: Aperi'Solve (aperisolve.com) and StegOnline (stegonline.georgeom.net) — upload the original file, review returned transform hits.

## Indexed-color palette indices

**When to use:** the target is an indexed PNG (mode `P`) or a GIF frame. Two indices can map to the same visible color, so RGB conversion destroys the hidden distinction. Inspect duplicate or near-duplicate palette entries, then render a binary mask per suspicious index. This has surfaced hidden text and QR-code modifications in GIF challenges.

**Precondition:** Pillow installed; image must still be in `P` mode — do not convert to RGB.

1. Detect index collisions and render a mask for a chosen index.

```python
from PIL import Image
im = Image.open("suspect.png")
assert im.mode == "P", "requires indexed pixels; do not convert to RGB"
used = sorted(set(im.getdata()))
palette = im.getpalette()
for i in used:
same = [j for j in used if j != i and palette[3*i:3*i+3] == palette[3*j:3*j+3]]
if same:
print(i, "shares RGB with", same)
target = 1 # replace with an index to isolate
mask = bytes(255 if i == target else 0 for i in im.getdata())
Image.frombytes("L", im.size, mask).save("index-mask.png")
```

2. Set `target` to an index reported as suspicious; re-run and inspect `index-mask.png`.
3. For the first frame of a GIF, keep the `P` mode path — the script's assertion enforces it.
4. Check transparency alongside RGB when picking indices: PNG `tRNS` and the GIF transparency index can be the carrier.

## Animated GIF and APNG frame inspection

**When to use:** animated file, or a PNG that may be an APNG. Data can live in a later frame, in frame-local palettes, or in the difference between frames.

1. Extract frames individually with ImageMagick, preserving indices where possible:

```
magick suspect.gif -coalesce frame-%03d.png
magick suspect.gif "suspect.gif[0]" first.png
```

2. Diff consecutive frames to reveal the noise layer:

```
magick compare -metric AE frame-000.png frame-001.png diff.png
```

3. Keep `P` mode only while the palette does not change. Pillow normally composites later frames to RGB/RGBA; force the strategy:

```python
from PIL import Image, GifImagePlugin
GifImagePlugin.LOADING_STRATEGY = GifImagePlugin.LoadingStrategy.RGB_AFTER_DIFFERENT_PALETTE_ONLY
```

4. If a frame has a local palette, or Pillow has already composited it, inspect that frame's original indexed frame data instead of treating RGB-converted pixels as indices.
5. Repeat the palette-index mask script per candidate frame.

## PNG chunk-level payloads and corruption

**When to use:** the pixel data looks clean but the file behaves oddly; content is stored in the container, not in pixel values.

1. List chunks with `pngcheck -v`; note chunk order, sizes, and unknown/ancillary chunks.
2. Hunt for trailing data past `IEND` with `tail -c 512 suspect.png | xxd`.
3. Extract payload chunks programmatically (chunk name + length + CRC framing) and identify the extracted blob.
4. Common carriers: `tEXt` / `iTXt` / `zTXt`, `iCCP`, `eXIf`, and non-standard ancillary chunks.
5. Corrupted headers: recompute/inspect the IHDR width/height, fix CRCs, then re-render. Content often only becomes visible once a parser accepts the file.

## PNG scanline-filter byte carrier

**When to use:** a PNG where pixel planes yield nothing but the challenge is known to encode a short message.

**Precondition:** the original file, unedited. Filter bytes exist only in the decompressed IDAT stream; decoded RGB pixels do not preserve them and re-encoding changes them. An encoder may legitimately vary filters, so a pattern must be interpreted statistically.

1. Concatenate all IDAT data in order, then decompress to obtain the raw filtered scanline stream.
2. Read the leading filter-type byte of each scanline (values 0–4).
3. For the non-interlaced, 8-bit RGB/RGBA case, the scanline stride is `width × channel_count`; the filter byte sits at each stride boundary. Adam7 images need per-pass scanline widths.
4. Map filter values to symbols. A recent challenge encoded a message with filter values 1–4 as two-bit symbols (0 is the "no filter" filler and typically carries no symbol).
5. Compare the recovered symbol stream against candidate decodings (ASCII, 2-bit packing, etc.).

## Reporting the result

1. State the container and the mechanism (metadata / chunk / LSB / index / filter byte / DCT / frame).
2. Include the exact extraction command and the artifact it produced.
3. Give the decoded plaintext or payload file, plus the file magic of any carved binary.
