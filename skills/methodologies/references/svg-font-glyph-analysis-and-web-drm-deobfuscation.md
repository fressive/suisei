# SVG/Font Glyph Analysis & Web DRM Text Recovery

## Operating Context & Scope

**When to use:** A web reader delivers text as positioned glyph runs with per-request SVG path definitions, and glyph IDs are randomized every request so raw IDs or direct string dumps are useless.

**Legal precondition:** Use only on content you own or are authorized to back up, and only in compliance with applicable law and terms. This playbook documents text recovery from rendered output; it does not bypass authentication, licensing checks, or encryption.

**Method:** Ignore request-scoped numeric glyph IDs. Fingerprint visual shapes with a perceptual hash, then resolve each shape to a character with SSIM against a reference font atlas.

## Acquisition

**When to use:** First stage of any glyph-based recovery — you need the renderer's page payloads before any decoding is possible.

**Target endpoint (observed):**

```
https://read.amazon.com/renderer/render
```

**Preconditions / required materials per session:**

| Item | Source | Notes |
|---|---|---|
| Browser session cookies | Normal account login | Must be sent with browser-equivalent headers |
| Rendering token | `startReading` API call | Request-scoped |
| Additional ADP session token | Issued to the renderer | Separate from the render token |

**Actions:**

1. Log in through a real browser and export the session cookie jar.
2. Call `startReading` for the target book; capture the returned rendering token.
3. Capture the additional ADP session token handed to the renderer.
4. Issue a render request to `https://read.amazon.com/renderer/render` with browser-equivalent headers plus all three credentials.
5. Save the response body; it is a TAR archive.

**Response behavior (expected):**

- Each request returns a TAR archive capped at **5 pages**.
- Long books require multiple batches.
- Every batch uses a **different randomized glyph-ID → shape mapping**.

**Typical TAR members:**

| File | Contents |
|---|---|
| `page_data_0_4.json` | Positioned text runs as glyph-ID sequences (not Unicode) |
| `glyphs.json` | Per-request SVG path definitions, keyed by glyph ID, with `fontFamily` |
| `toc.json` | Table of contents |
| `metadata.json` | Book metadata |
| `location_map.json` | Logical → visual position mappings |

**Example text run:**

```
{
"type": "TextRun",
"glyphs": [24, 25, 74, 123, 91],
"rect": {"left": 100, "top": 200, "right": 850, "bottom": 220},
"fontStyle": "italic",
"fontWeight": 700,
"fontSize": 12.5
}
```

**Example glyph definition:**

```
{
"24": {"path": "M 450 1480 L 820 1480 L 820 0 L 1050 0 L 1050 1480 ...", "fontFamily": "bookerly_normal"}
}
```

## Defensive Path Handling

**When to use:** Glyph paths contain micro relative moves (`m3,1`, `m1,6`, `m-4,-7`) that break naive command/coordinate differencing and many vector parsers.

**Preconditions:** A renderer that resolves full SVG path syntax, e.g. CairoSVG or equivalent.

**Actions:**

1. Never diff SVG path command streams to compare glyphs across requests — treat the path as a drawing instruction only.
2. Wrap each path in a minimal standalone SVG document with an explicit viewBox and canvas size.
3. Render the path **filled** (not stroked). Strokes introduce renderer- and antialiasing-dependent artifacts.
4. Render black on a white background.
5. Emit a fixed-size raster (e.g. 512×512) so all glyphs are dimensionally comparable.

**Minimal glyph SVG template:**

```svg
<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 1000 1500">
  <rect width="1000" height="1500" fill="#ffffff"/>
  <path d="M 450 1480 L 820 1480 L 820 0 L 1050 0 L 1050 1480 Z" fill="#000000"/>
</svg>
```

## Why Naive Decoding Fails

**When to use:** Before investing in the pipeline, confirm you are not attempting a short-cut that cannot work.

| Failed approach | Reason |
|---|---|
| Treat glyph IDs as characters | ID→character mapping is re-randomized per batch; IDs have no global meaning |
| Compare SVG path coordinates directly | Identical shapes differ in numeric coordinates and command encoding between requests |
| OCR on isolated glyphs | ~50% accuracy; confuses punctuation and look-alike glyphs; misses ligatures |

## Pipeline Stage 1 — Rasterize Per-Request Glyphs

**When to use:** Immediately after extracting `glyphs.json` from a batch.

**Preconditions:** `cairosvg` (or equivalent SVG engine), Pillow, NumPy.

**Actions:**

1. Parse `glyphs.json`; iterate every glyph entry.
2. Emit one minimal SVG per glyph using its `path`.
3. Rasterize each SVG to a fixed canvas (512×512), filled black on white.
4. Record the source `fontFamily` for each raster — the variant is required for atlas matching.
5. Store raster plus provenance key `(fontFamily, shape-identity)`.

**Command (per-glyph rendering):**

```bash
python -c "
import json, cairosvg
g = json.load(open('glyphs.json'))
for gid, meta in g.items():
    svg = ('<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"512\" height=\"512\" viewBox=\"0 0 1000 1500\">'
           '<rect width=\"1000\" height=\"1500\" fill=\"#ffffff\"/>'
           '<path d=\"' + meta['path'] + '\" fill=\"#000000\"/></svg>')
    cairosvg.svg2png(bytestring=svg.encode(), write_to='glyphs/%s.png' % gid)
"
```

## Pipeline Stage 2 — Perceptual Hashing for Cross-Request Identity

**When to use:** You need a request-agnostic key so the same visual shape collapses across every batch.

**Preconditions:** Python `imagehash` (pHash implementation), Pillow.

**Actions:**

1. Convert each glyph raster to grayscale and normalize to a fixed size.
2. Compute the perceptual hash (pHash) of the normalized image.
3. Use that hash as the glyph's canonical ID; discard the original numeric glyph ID for all downstream work.
4. Maintain a hash→glyph cache so SSIM is computed once per unique shape, not once per batch.

**Command:**

```bash
python -c "
from PIL import Image
import imagehash
h = imagehash.phash(Image.open('glyphs/24.png').convert('L').resize((512,512)))
print(h)
"
```

**Expected property:** the same letter rendered in a later batch yields the same perceptual hash, even though its numeric glyph ID changed.

## Pipeline Stage 3 — Reference Font Atlas Generation

**When to use:** After hashing exists but before matching; you need ground-truth images of the actual typeface.

**Preconditions:** The target font files (here: Bookerly `normal` / `italic` / `bold` / `bold-italic`) downloaded as TTF/OTF; Pillow for rasterization; optionally HarfBuzz for glyph-level fidelity.

**Candidate character set:**

| Category | Characters |
|---|---|
| Uppercase | `A`–`Z` |
| Lowercase | `a`–`z` |
| Digits | `0`–`9` |
| Punctuation | `. , ; : ! ? ' " ( ) [ ] { } - _ / \ @ # $ % & * + = < >` |
| Special marks | em dash `—`, en dash `–`, curly quotes `‘ ’ “ ”`, ellipsis `…` |
| Explicit ligatures | `ff`, `fi`, `fl`, `ffi`, `ffl` |

**Actions:**

1. Create one atlas per font variant; keep them separate.
2. Render each candidate string onto the same canvas size used for glyph rasters, centered, with padding so ascenders and descenders are not clipped.
3. Record the exact candidate string alongside each atlas image (a ligature image must map back to its multi-character string).
4. If Pillow's shaping is insufficient for ligature fidelity, shape with HarfBuzz and render the shaped outlines instead.

**Command (atlas build, one variant):**

```bash
python -c "
from PIL import Image, ImageDraw, ImageFont
CAND = list('ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789.,;:!?\'\"()[]{}-_/@#$%&*+=<>')
CAND += ['—','–','‘','’','“','”','…','ff','fi','fl','ffi','ffl']
f = ImageFont.truetype('Bookerly.ttf', 400)
for i, ch in enumerate(CAND):
    img = Image.new('L', (512,512), 255)
    d = ImageDraw.Draw(img)
    d.text((256,256), ch, font=f, fill=0, anchor='mm')
    img.save('atlas/bookerly_normal/%03d.png' % i)
"
```

**Shaping with HarfBuzz (glyph-level fidelity):**

```bash
hb-shape Bookerly.ttf "ffi"
```

## Pipeline Stage 4 — SSIM Matching

**When to use:** Core resolution step — assign a character string to each unknown glyph shape.

**Preconditions:** `scikit-image` (or equivalent SSIM implementation), Pillow, NumPy; atlases from Stage 3.

**Actions:**

1. For each unknown glyph raster, compute SSIM against **every** candidate image across **all** font-variant atlases.
2. Downscale images (e.g. to 256px) before SSIM for speed if needed; keep the same normalization used for hashing.
3. Take the highest-scoring candidate; assign its character string.
4. Cache the result keyed by perceptual hash.
5. Record the matched `fontFamily` from the winning atlas — it feeds the style attributes later.

**Command:**

```bash
python -c "
from PIL import Image
import numpy as np, imagehash, json
from skimage.metrics import structural_similarity as ssim

def load(p):
    return np.array(Image.open(p).convert('L').resize((256,256)))

cands = []
for af in sorted(__import__('os').listdir('atlas')):
    for cf in sorted(__import__('os').listdir('atlas/'+af)):
        idx = cf[:-4]
        cands.append((af, idx, load('atlas/%s/%s' % (af, cf))))

out = {}
for gid in sorted(json.load(open('glyphs.json'))):
    u = load('glyphs/%s.png' % gid)
    best = max(cands, key=lambda c: ssim(u, c[2], data_range=255))
    out[gid] = {'phash': str(imagehash.phash(Image.open('glyphs/%s.png' % gid).convert('L'))),
                'variant': best[0], 'char': best[1]}
print(json.dumps(out, indent=2))
"
```

**Why SSIM:** it absorbs small antialiasing, scale, and coordinate differences that pixel-exact comparison rejects.

## Pipeline Stage 5 — Reconstruction

**When to use:** Final stage — turn matched glyphs back into readable, structured text.

**Actions:**

1. Decode each `TextRun` by mapping its `glyphs` array through the resolved character table.
2. Expand ligature mappings into their full multi-character strings during decoding.
3. Use run `rect` geometry to infer structure:

| Signal | Derivation |
|---|---|
| Paragraph breaks | Large Y deltas between consecutive runs |
| Alignment | X-offset patterns across runs in the same band |
| Emphasis | `fontStyle` / `fontWeight` per run |
| Type scale | `fontSize` per run |

4. Merge runs that share a baseline and style into lines.
5. Serialize output to HTML or EPUB, preserving `fontStyle`, `fontWeight`, `fontSize`, and internal links.
6. Cross-check the decoded result against `toc.json` and `location_map.json` for ordering and coverage.

**Decoded-run assembly:**

```bash
python -c "
import json
m = json.load(open('decoded_glyphs.json'))
pages = json.load(open('page_data_0_4.json'))
for run in pages['runs']:
    if run.get('type') != 'TextRun':
        continue
    text = ''.join(m[g]['char'] for g in run['glyphs'])
    r = run['rect']
    print('y=%d x=%d | %s | style=%s weight=%s size=%s' % (r['top'], r['left'], text, run.get('fontStyle'), run.get('fontWeight'), run.get('fontSize')))
"
```

## Engineering Notes & Pitfalls

**When to use:** While tuning or debugging the pipeline.

| Pitfall | Mitigation |
|---|---|
| Path micro-moves break naive parsers | Render with a full SVG engine; never diff path commands |
| Stroke artifacts vary by renderer | Fill shapes; no strokes |
| Naive OCR on isolated glyphs (~50%) | Use hashing + SSIM against a real font atlas |
| Hash instability from size/format differences | Normalize to grayscale and fixed dimensions before hashing |
| SSIM cost across many batches | Cache by perceptual hash; downscale before SSIM |
| Ligatures dropped | Include explicit ligature candidates in the atlas; keep the multi-char string in the atlas index |
| Clipped ascenders/descenders in atlas | Center glyphs and pad the canvas |
| Weak discrimination at low raster size | Raster at 256–512px, downscale only for the SSIM pass |

## End-to-End Execution Order

**When to use:** Running the full recovery for one book.

1. Acquire cookies, render token, ADP token.
2. Request `/renderer/render`; save the TAR.
3. Extract `page_data_*.json`, `glyphs.json`, `toc.json`, `metadata.json`, `location_map.json`.
4. Rasterize every glyph to a fixed 512×512 filled-black-on-white canvas.
5. Compute pHash per raster; build the hash cache.
6. Build per-variant font atlases from the target TTF/OTF.
7. SSIM-match each unique hash against all atlases; cache the character assignment.
8. Decode runs, expand ligatures, infer paragraph breaks from run rectangles.
9. Serialize to HTML/EPUB with style and font-size preserved.
10. Repeat for remaining batches; verified reuse of the hash cache makes later batches cheap and ID-agnostic.
11. Validate ordering against `toc.json` and `location_map.json`.
