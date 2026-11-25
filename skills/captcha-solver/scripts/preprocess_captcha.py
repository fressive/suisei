#!/usr/bin/env python3
"""
Lightweight CAPTCHA preprocessor for Suisei Subagents.

Converts any CAPTCHA image (.bmp/.png/.jpg/.webp/.gif) into two crisp PNGs ready
for multimodal vision `read` inspection or downstream OCR scripts:
  1. `<stem>_raw_<scale>x.png`   — nearest-neighbor upscaled PNG preserving exact
     original RGB colors (safe for OpenAI-compatible vision APIs that reject BMP).
  2. `<stem>_clean_<scale>x.png` — background-flattened and 8-neighbor isolated
     1px salt-and-pepper noise suppressed PNG, with a subtle top x-coordinate
     ruler for fast slot / glyph inspection.
"""

from __future__ import annotations

import argparse
from collections import deque
from pathlib import Path
from typing import List, Optional, Tuple

from PIL import Image, ImageDraw, ImageFilter, ImageOps


def _otsu_rgb_threshold(values: List[int]) -> int:
    """Compute Otsu threshold separating dark ink from pastel noise/wave lines."""
    if not values:
        return 560
    hist = [0] * 766
    for v in values:
        if 0 <= v < 766:
            hist[v] += 1
    total = len(values)
    sum_all = sum(i * hist[i] for i in range(766))
    sum_b = 0
    w_b = 0
    best_var = -1.0
    best_t = 560
    for t in range(766):
        w_b += hist[t]
        if w_b == 0:
            continue
        w_f = total - w_b
        if w_f == 0:
            break
        sum_b += t * hist[t]
        m_b = sum_b / w_b
        m_f = (sum_all - sum_b) / w_f
        var = w_b * w_f * (m_b - m_f) ** 2
        if var > best_var:
            best_var = var
            best_t = t
    return max(280, min(560, best_t))


def _suppress_bg_and_specks(
    img: Image.Image,
    bg_rgb_sum: Optional[int] = None,
    min_neighbors: int = 2,
    min_component_px: int = 4,
    morph_close: bool = False,
) -> Tuple[Image.Image, int, int, int]:
    """
    Separate foreground pixels via adaptive Otsu luminance thresholding (or
    explicit `bg_rgb_sum`), strip isolated specks (< `min_neighbors` 8-neighbors
    or < `min_component_px` connected area), and optionally apply 3x3
    morphological closing to bridge dot-matrix gaps.
    """
    rgb = img.convert("RGB")
    w, h = rgb.size
    px = rgb.load()

    if bg_rgb_sum is None or bg_rgb_sum <= 0:
        nonwhite = [
            px[x, y][0] + px[x, y][1] + px[x, y][2]
            for y in range(h)
            for x in range(w)
            if px[x, y][0] + px[x, y][1] + px[x, y][2] < 650
        ]
        # Uniform single-color inputs (no pastel noise tail) keep standard <=560 behavior.
        if not nonwhite or max(nonwhite) - min(nonwhite) < 40:
            threshold = 560
        else:
            threshold = _otsu_rgb_threshold(nonwhite)
    else:
        threshold = bg_rgb_sum

    dark = [[False] * w for _ in range(h)]
    raw_dark_count = 0
    for y in range(h):
        row = dark[y]
        for x in range(w):
            r, g, b = px[x, y]
            if r + g + b <= threshold:
                row[x] = True
                raw_dark_count += 1

    filtered = [[False] * w for _ in range(h)]
    for y in range(h):
        y0 = 0 if y == 0 else y - 1
        y1 = h - 1 if y == h - 1 else y + 1
        for x in range(w):
            if not dark[y][x]:
                continue
            neighbors = 0
            x0 = 0 if x == 0 else x - 1
            x1 = w - 1 if x == w - 1 else x + 1
            for ny in range(y0, y1 + 1):
                nrow = dark[ny]
                for nx in range(x0, x1 + 1):
                    if (nx != x or ny != y) and nrow[nx]:
                        neighbors += 1
            if neighbors >= min_neighbors:
                filtered[y][x] = True

    clean = Image.new("RGB", (w, h), (255, 255, 255))
    cpx = clean.load()
    mask = Image.new("L", (w, h), 0)
    mpx = mask.load()
    kept_count = 0

    vis = [[False] * w for _ in range(h)]
    for y in range(h):
        for x in range(w):
            if not filtered[y][x] or vis[y][x]:
                continue
            comp: List[Tuple[int, int]] = []
            q = deque([(x, y)])
            vis[y][x] = True
            while q:
                cx, cy = q.popleft()
                comp.append((cx, cy))
                for ny in range(max(0, cy - 1), min(h, cy + 2)):
                    for nx in range(max(0, cx - 1), min(w, cx + 2)):
                        if not vis[ny][nx] and filtered[ny][nx]:
                            vis[ny][nx] = True
                            q.append((nx, ny))
            if len(comp) >= min_component_px:
                for cx, cy in comp:
                    cpx[cx, cy] = px[cx, cy]
                    mpx[cx, cy] = 255
                    kept_count += 1

    if morph_close and kept_count > 0:
        closed = mask.filter(ImageFilter.MaxFilter(3)).filter(ImageFilter.MinFilter(3))
        clean = ImageOps.invert(closed).convert("RGB")

    return clean, raw_dark_count, kept_count, threshold


def _add_top_ruler(img: Image.Image, scale: int, orig_width: int) -> Image.Image:
    """Attach a compact top x-coordinate ruler matching original pixel coords."""
    ruler_h = 16
    out = Image.new("RGB", (img.width, img.height + ruler_h), (245, 247, 250))
    out.paste(img, (0, ruler_h))
    draw = ImageDraw.Draw(out)
    draw.line([(0, ruler_h - 1), (img.width - 1, ruler_h - 1)], fill=(190, 196, 205), width=1)
    for ox in range(0, orig_width, 20):
        sx = ox * scale
        draw.line([(sx, ruler_h - 5), (sx, ruler_h - 1)], fill=(90, 98, 110), width=1)
        if ox + 12 < orig_width:
            draw.text((sx + 2, 2), str(ox), fill=(70, 78, 90))
    return out


def preprocess_captcha(
    input_path: Path,
    out_dir: Path,
    scale: int = 3,
    bg_rgb_sum: Optional[int] = None,
    min_neighbors: int = 2,
    ruler: bool = True,
    morph_close: bool = False,
) -> Tuple[Path, Path]:
    img = Image.open(input_path)
    orig_w, orig_h = img.size
    rgb = img.convert("RGB")
    stem = input_path.stem
    out_dir.mkdir(parents=True, exist_ok=True)

    resample_nearest = getattr(getattr(Image, "Resampling", Image), "NEAREST")
    raw_up = rgb.resize((orig_w * scale, orig_h * scale), resample=resample_nearest)
    raw_out = out_dir / f"{stem}_raw_{scale}x.png"
    raw_up.save(raw_out, format="PNG")

    clean_base, raw_dark, kept_dark, used_t = _suppress_bg_and_specks(
        rgb,
        bg_rgb_sum=bg_rgb_sum,
        min_neighbors=min_neighbors,
        morph_close=morph_close,
    )
    clean_up = clean_base.resize((orig_w * scale, orig_h * scale), resample=resample_nearest)
    if ruler:
        clean_up = _add_top_ruler(clean_up, scale=scale, orig_width=orig_w)
    clean_out = out_dir / f"{stem}_clean_{scale}x.png"
    clean_up.save(clean_out, format="PNG")

    print(
        f"[captcha_prep] input={input_path} size={orig_w}x{orig_h} format={img.format or 'UNKNOWN'} "
        f"scale={scale}x threshold={used_t} dark_px={raw_dark}->{kept_dark} "
        f"outputs=[{raw_out}, {clean_out}]"
    )
    return raw_out, clean_out


def _run_ddddocr(raw_path: Path, clean_path: Path, orig_path: Path, ranges: str | None) -> None:
    try:
        import ddddocr  # type: ignore[import-not-found]
    except ImportError:
        print("[captcha_prep] ddddocr not installed; skipping --ocr probe")
        return

    raw_orig = orig_path.read_bytes()
    raw_clean = clean_path.read_bytes()
    results = []
    for label, kwargs in (("default", {}), ("beta", {"beta": True})):
        ocr = ddddocr.DdddOcr(show_ad=False, **kwargs)
        if ranges:
            ocr.set_ranges(ranges)
        res_orig = ocr.classification(raw_orig)
        res_clean = ocr.classification(raw_clean)
        results.append(f"{label}_orig={res_orig!r} {label}_clean={res_clean!r}")
    print(f"[captcha_prep] ddddocr {' | '.join(results)}")


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Convert/upscale/denoise a CAPTCHA image into PNGs for vision read or OCR."
    )
    parser.add_argument("input", help="Input CAPTCHA image path (.bmp/.png/.jpg/.webp/.gif)")
    parser.add_argument(
        "--out-dir",
        default="./artifacts",
        help="Output directory for generated PNGs (default: ./artifacts)",
    )
    parser.add_argument(
        "--scale",
        type=int,
        default=3,
        help="Nearest-neighbor upscale factor (default: 3)",
    )
    parser.add_argument(
        "--bg-sum",
        type=int,
        default=0,
        help="Explicit RGB sum foreground threshold (default: 0 = adaptive Otsu)",
    )
    parser.add_argument(
        "--min-neighbors",
        type=int,
        default=2,
        help="Minimum dark 8-neighbors required to keep a foreground pixel (default: 2)",
    )
    parser.add_argument(
        "--close",
        action="store_true",
        help="Apply 3x3 morphological closing to bridge dot-matrix character gaps",
    )
    parser.add_argument(
        "--no-ruler",
        action="store_true",
        help="Do not draw top original-pixel coordinate ticks on the clean image",
    )
    parser.add_argument(
        "--ocr",
        action="store_true",
        help="Also probe the original and cleaned PNGs with ddddocr (default + beta models)",
    )
    parser.add_argument(
        "--ranges",
        default=None,
        help="Optional character whitelist passed to ddddocr.set_ranges() (e.g. '0123456789abcdef')",
    )
    args = parser.parse_args()

    in_path = Path(args.input)
    if not in_path.is_file():
        raise SystemExit(f"[captcha_prep] error: file not found: {in_path}")
    scale = max(1, min(8, args.scale))
    raw_out, clean_out = preprocess_captcha(
        input_path=in_path,
        out_dir=Path(args.out_dir),
        scale=scale,
        bg_rgb_sum=args.bg_sum if args.bg_sum > 0 else None,
        min_neighbors=max(0, min(8, args.min_neighbors)),
        ruler=not args.no_ruler,
        morph_close=bool(args.close),
    )
    if args.ocr:
        _run_ddddocr(raw_out, clean_out, in_path, args.ranges)


if __name__ == "__main__":
    main()
