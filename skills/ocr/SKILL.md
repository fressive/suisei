---
name: ocr
description: Reading text out of images — captcha, noisy screenshots, dark terminals, scanned documents. Adaptive denoising via `preprocess_image.py`, routing between vision inspection and batch OCR.
---

# OCR & Adaptive Denoising

Extracting text from captchas, noisy thumbnails, dark terminal screenshots, blurred documents or specks-scattered scans. Inspect the image before writing a pixel-reversal script; do not grind through v1–v15 of blind binarization.

- `scripts/preprocess_image.py` — image diagnostics, on-demand denoising (`auto` / `none` / `speckle` / `dotmatrix` / `color` / `document`), dark-background inversion, tiling (`--tile`) and a one-shot `ddddocr` / `tesseract` probe (`--ocr`).
- `references/batch-engines.md` — batch recognition templates (`ddddocr`, `tesseract`), the mode selection table, and reading non-image text carriers (SVG/Canvas/DOM).
- `references/vision-tips.md` — slicing wide strings, separating overlapping colors, resolving look-alike glyphs.

## 1. Check whether OCR is needed at all

For a login/submission captcha (not a pure read-the-image task), spend 2–3 requests testing cheaper paths first:

1. **Reuse** — can a verified or already-failed captcha be resubmitted in the same session?
2. **Parameter bypass** — deleting the field, sending an empty string, `code[]=1` as an array, or switching Form↔JSON type.
3. **Plaintext carrier** — is the answer in HTML/JS, a response header, an unsigned cookie, a JSON field, or SVG `<text>`? An SVG/Canvas arithmetic challenge can be solved by parsing the vector or script exactly.

## 2. Diagnose and denoise

Do not apply one brute-force binarization to every image. Let the script diagnose and align first (`.bmp` converts to PNG, large screenshots stay `1x`, small images scale `3x`):

```bash
python3 /opt/suisei-skills/ocr/scripts/preprocess_image.py ./artifacts/target.img --out-dir ./artifacts --ocr --json
```

`--mode auto` (default) detects size, background polarity and isolated-speck ratio, then picks between `document`, `speckle` and `dotmatrix`. Pick a mode explicitly when you already know the image class — the full table with rationale is in `references/batch-engines.md` §1:

| Image | Mode |
|---|---|
| clean screenshot / document / dark terminal | `document` — no destructive binarization, preserves antialiasing, inverts dark backgrounds |
| chars separable only by color | `none` — lossless PNG + integer upscale, keeps RGB edges for a vision model |
| light wavy lines + salt-and-pepper + dark solid glyphs | `speckle` |
| dot matrix / dashes / broken strokes | `dotmatrix` (or add `--close`) |
| foreground and interference lines differ in color but not brightness | `color --keep-colors 4` |
| wide string (8+ chars) or dense text with dropped glyphs | any mode + `--tile 2` / `3` |

## 3. Route by frequency × complexity

| Situation | Route |
|---|---|
| Low frequency (1–5) or strong interference / long text / semantic screenshot | **Vision** — pass the original to `inspect_image` (`preprocess: "auto"`, `"clean"` for dotted/broken strokes, `"none"` for large hi-res). If you must use `read`, convert `.bmp`/small images to PNG with `preprocess_image.py` first — never `read` a `.bmp`. |
| High frequency (> 5) | **Batch script** — calibrate on 1–2 samples with `preprocess_image.py --ocr --ranges <charset>` comparing `ddddocr` (default / beta) and `tesseract` (`--psm 7/6`), then reuse the winning parameters in a loop. Never call vision per image for dozens of images. |
| No vision capability, no `inspect_image` | **Batch probe** — never `read` an image; use `preprocess_image.py --mode ... --ocr` together with the templates in `references/batch-engines.md`. |

## 4. Stop-loss

If 2–3 parameter revisions of the same approach still produce wrong output, stop tuning pixels and check the surrounding assumptions: session/cookie binding, TTL rotation, uppercase or fixed-prefix format, or a cheaper bypass. Do not burn the budget on hand-rolled pixel guessing.

Record only the parameters that actually worked, the OCR route, the submission format and the ruled-out assumptions — not large logs or decoder source.
