#!/usr/bin/env python3
"""
Adaptive multi-scenario OCR preprocessor and probe tool for Suisei.

Supports on-demand noise suppression across diverse visual scenarios without
hardcoded font templates:
  - auto      : Analyze size, background polarity (light/dark), noise level, and
                color spread; route cleanly to document enhancement or adaptive
                speckle/dot-matrix denoising.
  - none      : Lossless PNG conversion and optional integer upscaling only.
  - speckle   : Background-polarity-aware Otsu separation + 8-neighbor isolated
                speckle stripping + small connected-component removal.
  - dotmatrix : Speckle cleanup followed by scale-safe morphological closing to
                bridge discrete dots / dashed strokes into solid glyphs.
  - color     : Quantized RGB cluster filtering to separate foreground ink from
                interference lines that share similar luminance.
  - document  : Contrast & local illumination normalization for clean or shaded
                UI screenshots, terminals, and scanned text (preserves anti-aliasing).
"""

from __future__ import annotations

import argparse
import json
import shutil
import subprocess
from collections import Counter, deque
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

from PIL import Image, ImageDraw, ImageFilter, ImageOps

RGB = Tuple[int, int, int]


def _resample_nearest() -> Any:
    return getattr(getattr(Image, "Resampling", Image), "NEAREST")


def _sample_border_background(rgb: Image.Image) -> Tuple[RGB, float, str]:
    """Estimate background RGB and polarity ('light' | 'dark') from outer border pixels."""
    w, h = rgb.size
    px = rgb.load()
    samples: List[RGB] = []
    step_x = max(1, w // 64)
    step_y = max(1, h // 32)
    for x in range(0, w, step_x):
        samples.append(px[x, 0])
        if h > 1:
            samples.append(px[x, h - 1])
    for y in range(0, h, step_y):
        samples.append(px[0, y])
        if w > 1:
            samples.append(px[w - 1, y])
    if not samples:
        return (255, 255, 255), 765.0, "light"

    rs = sorted(c[0] for c in samples)
    gs = sorted(c[1] for c in samples)
    bs = sorted(c[2] for c in samples)
    mid = len(samples) // 2
    bg = (rs[mid], gs[mid], bs[mid])
    bg_sum = float(bg[0] + bg[1] + bg[2])
    polarity = "dark" if bg_sum < 382.5 else "light"
    return bg, bg_sum, polarity


def _otsu_threshold(values: Sequence[int], max_val: int = 765, min_t: int = 40, max_t: int = 680) -> int:
    """Compute 1D Otsu threshold maximizing inter-class variance."""
    if not values:
        return min(max_t, max(min_t, max_val // 2))
    hist = [0] * (max_val + 1)
    for v in values:
        if 0 <= v <= max_val:
            hist[v] += 1
    total = len(values)
    sum_all = sum(i * hist[i] for i in range(max_val + 1))
    sum_b = 0
    w_b = 0
    best_var = -1.0
    best_t = max_val // 2
    for t in range(max_val + 1):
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
    return max(min_t, min(max_t, best_t))


def _color_distance_map(rgb: Image.Image, bg: RGB) -> List[List[int]]:
    """Compute per-pixel L1 RGB distance from estimated background color (0..765)."""
    w, h = rgb.size
    px = rgb.load()
    br, bg_g, bb = bg
    return [
        [abs(px[x, y][0] - br) + abs(px[x, y][1] - bg_g) + abs(px[x, y][2] - bb) for x in range(w)]
        for y in range(h)
    ]


def _count_isolated_pixels(mask: List[List[bool]]) -> Tuple[int, int]:
    """Return (foreground_count, isolated_count_with_le_1_neighbor)."""
    h = len(mask)
    w = len(mask[0]) if h else 0
    fg = 0
    isolated = 0
    for y in range(h):
        y0 = 0 if y == 0 else y - 1
        y1 = h - 1 if y == h - 1 else y + 1
        for x in range(w):
            if not mask[y][x]:
                continue
            fg += 1
            neighbors = 0
            x0 = 0 if x == 0 else x - 1
            x1 = w - 1 if x == w - 1 else x + 1
            for ny in range(y0, y1 + 1):
                nrow = mask[ny]
                for nx in range(x0, x1 + 1):
                    if (nx != x or ny != y) and nrow[nx]:
                        neighbors += 1
            if neighbors <= 1:
                isolated += 1
    return fg, isolated


def analyze_image(rgb: Image.Image) -> Dict[str, Any]:
    """Inspect image size, background polarity, contrast tail, and speckle ratio."""
    w, h = rgb.size
    bg, bg_sum, polarity = _sample_border_background(rgb)
    dist_map = _color_distance_map(rgb, bg)
    non_bg = [d for row in dist_map for d in row if d > 35]
    if not non_bg:
        threshold = 90
    elif max(non_bg) - min(non_bg) < 50:
        threshold = max(45, min(non_bg) - 5)
    else:
        threshold = _otsu_threshold(non_bg, max_val=765, min_t=45, max_t=560)

    rough_mask = [[dist_map[y][x] >= threshold for x in range(w)] for y in range(h)]
    fg_count, isolated_count = _count_isolated_pixels(rough_mask)
    isolated_ratio = (isolated_count / fg_count) if fg_count > 0 else 0.0

    # Estimate whether colorful interference lines or varied pastel pixels exist outside ink
    mid_band = sum(1 for d in non_bg if 40 <= d < threshold)
    total_px = max(1, w * h)
    interference_ratio = mid_band / total_px

    is_small = (w < 360 and h < 120) or min(w, h) < 80
    # On large screenshots/documents, crisp 1px glyph tips can appear as 1-neighbor corners;
    # only treat large images as noisy when significant mid-band interference or heavy speckles exist.
    if is_small:
        is_noisy = isolated_ratio >= 0.04 or interference_ratio >= 0.03
    else:
        is_noisy = (interference_ratio >= 0.05 and isolated_ratio >= 0.12) or isolated_ratio >= 0.25

    if is_small and is_noisy:
        recommended_mode = "dotmatrix" if isolated_ratio >= 0.18 else "speckle"
    elif is_small:
        recommended_mode = "speckle"
    elif is_noisy:
        recommended_mode = "speckle"
    else:
        recommended_mode = "document"

    return {
        "width": w,
        "height": h,
        "background_rgb": list(bg),
        "background_sum": bg_sum,
        "polarity": polarity,
        "auto_dist_threshold": threshold,
        "foreground_px": fg_count,
        "isolated_px": isolated_count,
        "isolated_ratio": round(isolated_ratio, 4),
        "interference_ratio": round(interference_ratio, 4),
        "is_small": is_small,
        "is_noisy": is_noisy,
        "recommended_mode": recommended_mode,
    }


def _filter_neighbors_and_components(
    raw_mask: List[List[bool]],
    min_neighbors: int,
    min_component_px: int,
) -> Tuple[Image.Image, int, int]:
    """Strip isolated specks and tiny connected components; return binary L mask (255=fg)."""
    h = len(raw_mask)
    w = len(raw_mask[0]) if h else 0
    raw_count = sum(1 for row in raw_mask for v in row if v)

    filtered = [[False] * w for _ in range(h)]
    for y in range(h):
        y0 = 0 if y == 0 else y - 1
        y1 = h - 1 if y == h - 1 else y + 1
        for x in range(w):
            if not raw_mask[y][x]:
                continue
            if min_neighbors <= 0:
                filtered[y][x] = True
                continue
            neighbors = 0
            x0 = 0 if x == 0 else x - 1
            x1 = w - 1 if x == w - 1 else x + 1
            for ny in range(y0, y1 + 1):
                nrow = raw_mask[ny]
                for nx in range(x0, x1 + 1):
                    if (nx != x or ny != y) and nrow[nx]:
                        neighbors += 1
            if neighbors >= min_neighbors:
                filtered[y][x] = True

    mask = Image.new("L", (w, h), 0)
    mpx = mask.load()
    kept = 0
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
                    mpx[cx, cy] = 255
                    kept += 1
    return mask, raw_count, kept


def _apply_safe_close(mask: Image.Image) -> Image.Image:
    """
    Apply morphological closing to bridge discrete dots without collapsing interior
    holes of dense small fonts (checks actual foreground vertical span).
    """
    w, h = mask.size
    mpx = mask.load()
    active_rows = [y for y in range(h) if any(mpx[x, y] for x in range(w))]
    span_h = (max(active_rows) - min(active_rows) + 1) if active_rows else h
    if span_h < 22:
        up = mask.resize((w * 2, h * 2), _resample_nearest())
        closed = up.filter(ImageFilter.MaxFilter(3)).filter(ImageFilter.MinFilter(3))
        return closed.resize((w, h), _resample_nearest())
    return mask.filter(ImageFilter.MaxFilter(3)).filter(ImageFilter.MinFilter(3))


def _render_mask_on_white(
    src_rgb: Image.Image,
    mask: Image.Image,
    polarity: str,
    monochrome: bool,
) -> Image.Image:
    """Compose normalized white-background image from binary foreground mask (255=fg)."""
    w, h = src_rgb.size
    if monochrome or polarity == "dark":
        return ImageOps.invert(mask).convert("RGB")
    out = Image.new("RGB", (w, h), (255, 255, 255))
    spx = src_rgb.load()
    mpx = mask.load()
    opx = out.load()
    for y in range(h):
        for x in range(w):
            if mpx[x, y]:
                opx[x, y] = spx[x, y]
    return out


def _denoise_speckle(
    rgb: Image.Image,
    diag: Dict[str, Any],
    dist_threshold: Optional[int],
    min_neighbors: int,
    min_component_px: int,
    morph_close: bool,
    scale: int,
) -> Tuple[Image.Image, Dict[str, Any]]:
    """Run polarity-aware color-distance Otsu + speckle/component removal."""
    w, h = rgb.size
    bg = tuple(diag["background_rgb"])  # type: ignore[assignment]
    used_t = dist_threshold if dist_threshold and dist_threshold > 0 else int(diag["auto_dist_threshold"])
    dist_map = _color_distance_map(rgb, bg)  # type: ignore[arg-type]
    raw_mask = [[dist_map[y][x] >= used_t for x in range(w)] for y in range(h)]
    mask, raw_cnt, kept_cnt = _filter_neighbors_and_components(
        raw_mask, min_neighbors=min_neighbors, min_component_px=min_component_px
    )
    if morph_close and kept_cnt > 0:
        mask = _apply_safe_close(mask)
    cleaned = _render_mask_on_white(
        rgb,
        mask,
        polarity=str(diag["polarity"]),
        monochrome=morph_close or diag["polarity"] == "dark",
    )
    return cleaned, {"threshold_dist": used_t, "raw_fg_px": raw_cnt, "kept_fg_px": kept_cnt}


def _denoise_color_clusters(
    rgb: Image.Image,
    diag: Dict[str, Any],
    min_neighbors: int,
    min_component_px: int,
    keep_colors: int,
    morph_close: bool,
    scale: int,
) -> Tuple[Image.Image, Dict[str, Any]]:
    """
    Separate foreground characters from same-luminance colored background/lines using
    quantized RGB clustering + spatial compactness filtering.
    """
    w, h = rgb.size
    px = rgb.load()
    bg = tuple(diag["background_rgb"])  # type: ignore[arg-type]
    dist_map = _color_distance_map(rgb, bg)  # type: ignore[arg-type]
    min_bg_dist = 45

    buckets: Counter[RGB] = Counter()
    bucket_coords: Dict[RGB, List[Tuple[int, int]]] = {}
    for y in range(h):
        for x in range(w):
            if dist_map[y][x] < min_bg_dist:
                continue
            r, g, b = px[x, y]
            q = (r >> 4, g >> 4, b >> 4)
            buckets[q] += 1
            bucket_coords.setdefault(q, []).append((x, y))

    total_px = max(1, w * h)
    # Exclude overly dominant washes (>25%), edge-to-edge thin interference lines, and stray <6px buckets.
    candidate_buckets: List[Tuple[int, RGB]] = []
    for q, cnt in buckets.items():
        if cnt < 6 or cnt > int(total_px * 0.25):
            continue
        coords = bucket_coords[q]
        xs = [c[0] for c in coords]
        ys = [c[1] for c in coords]
        span_w = max(xs) - min(xs) + 1
        span_h = max(ys) - min(ys) + 1
        touches_full_width = min(xs) <= 1 and max(xs) >= w - 2 and span_w >= int(w * 0.92)
        touches_full_height = min(ys) <= 1 and max(ys) >= h - 2 and span_h >= int(h * 0.92)
        if touches_full_width or touches_full_height:
            continue
        candidate_buckets.append((cnt, q))
    candidate_buckets.sort(reverse=True)
    selected_qs = {q for _, q in candidate_buckets[: max(1, keep_colors)]}

    if not selected_qs:
        return _denoise_speckle(
            rgb,
            diag,
            dist_threshold=None,
            min_neighbors=min_neighbors,
            min_component_px=min_component_px,
            morph_close=morph_close,
            scale=scale,
        )

    raw_mask = [[False] * w for _ in range(h)]
    for q in selected_qs:
        for cx, cy in bucket_coords[q]:
            raw_mask[cy][cx] = True

    mask, raw_cnt, kept_cnt = _filter_neighbors_and_components(
        raw_mask, min_neighbors=min_neighbors, min_component_px=min_component_px
    )
    if morph_close and kept_cnt > 0:
        mask = _apply_safe_close(mask)
    cleaned = _render_mask_on_white(
        rgb,
        mask,
        polarity=str(diag["polarity"]),
        monochrome=morph_close or diag["polarity"] == "dark",
    )
    return cleaned, {
        "selected_color_buckets": [list(q) for q in sorted(selected_qs)],
        "raw_fg_px": raw_cnt,
        "kept_fg_px": kept_cnt,
    }


def _enhance_document(rgb: Image.Image, polarity: str, do_invert: str) -> Image.Image:
    """Gentle anti-aliased screenshot/document normalization (preserves fine glyphs)."""
    should_invert = (do_invert == "on") or (do_invert == "auto" and polarity == "dark")
    work = ImageOps.invert(rgb) if should_invert else rgb
    gray = work.convert("L")
    return ImageOps.autocontrast(gray, cutoff=0).convert("RGB")


def _add_top_ruler(img: Image.Image, scale: int, orig_width: int) -> Image.Image:
    """Attach a compact top x-coordinate ruler matching original pixel coords."""
    ruler_h = 16
    out = Image.new("RGB", (img.width, img.height + ruler_h), (245, 247, 250))
    out.paste(img, (0, ruler_h))
    draw = ImageDraw.Draw(out)
    draw.line([(0, ruler_h - 1), (img.width - 1, ruler_h - 1)], fill=(190, 196, 205), width=1)
    step = 20 if orig_width <= 360 else 50
    for ox in range(0, orig_width, step):
        sx = ox * scale
        draw.line([(sx, ruler_h - 5), (sx, ruler_h - 1)], fill=(90, 98, 110), width=1)
        if ox + 12 < orig_width:
            draw.text((sx + 2, 2), str(ox), fill=(70, 78, 90))
    return out


def _write_tiles(img: Image.Image, out_dir: Path, stem: str, tile_count: int) -> List[Path]:
    """Slice wide image horizontally into N overlapping tiles for chunked VLM inspection."""
    if tile_count <= 1 or img.width < tile_count * 24:
        return []
    overlap = max(12, img.width // (tile_count * 8))
    chunk_w = img.width // tile_count
    tiles: List[Path] = []
    for idx in range(tile_count):
        x0 = max(0, idx * chunk_w - overlap)
        x1 = img.width if idx == tile_count - 1 else min(img.width, (idx + 1) * chunk_w + overlap)
        crop = img.crop((x0, 0, x1, img.height))
        t_path = out_dir / f"{stem}_tile_{idx + 1}of{tile_count}.png"
        crop.save(t_path, format="PNG")
        tiles.append(t_path)
    return tiles


def _probe_ocr(paths: Sequence[Path], ranges: Optional[str]) -> Dict[str, Any]:
    """Run ddddocr (default + beta) and tesseract CLI (if present) across candidate images."""
    report: Dict[str, Any] = {"ddddocr": {}, "tesseract": {}}
    try:
        import ddddocr  # type: ignore[import-not-found]

        for label, kwargs in (("default", {}), ("beta", {"beta": True})):
            ocr = ddddocr.DdddOcr(show_ad=False, **kwargs)
            if ranges:
                ocr.set_ranges(ranges)
            per_file: Dict[str, str] = {}
            for p in paths:
                per_file[p.name] = str(ocr.classification(p.read_bytes())).strip()
            report["ddddocr"][label] = per_file
    except ImportError:
        report["ddddocr"] = {"error": "ddddocr not installed"}

    tess_bin = shutil.which("tesseract")
    if tess_bin:
        for psm in ("7", "6"):
            per_file = {}
            for p in paths:
                cmd = [tess_bin, str(p), "stdout", "--psm", psm]
                if ranges:
                    cmd.extend(["-c", f"tessedit_char_whitelist={ranges}"])
                proc = subprocess.run(cmd, capture_output=True, text=True, check=False)
                per_file[p.name] = " ".join(proc.stdout.strip().splitlines())
            report["tesseract"][f"psm{psm}"] = per_file
    else:
        report["tesseract"] = {"error": "tesseract binary not installed"}

    return report


def process_image(
    input_path: Path,
    out_dir: Path,
    mode: str = "auto",
    scale: int = 0,
    dist_threshold: int = 0,
    min_neighbors: int = 2,
    min_component_px: int = 4,
    keep_colors: int = 6,
    morph_close: bool = False,
    invert: str = "auto",
    ruler: Optional[bool] = None,
    tile: int = 1,
    run_ocr: bool = False,
    ranges: Optional[str] = None,
) -> Dict[str, Any]:
    """Analyze image characteristics and run the selected or auto-detected pipeline."""
    img = Image.open(input_path)
    orig_w, orig_h = img.size
    rgb = img.convert("RGB")
    diag = analyze_image(rgb)
    out_dir.mkdir(parents=True, exist_ok=True)
    stem = input_path.stem

    effective_scale = scale if scale > 0 else (3 if diag["is_small"] else 1)
    effective_scale = max(1, min(8, effective_scale))

    if mode == "auto":
        effective_mode = "dotmatrix" if morph_close else str(diag["recommended_mode"])
    else:
        effective_mode = mode
    effective_close = bool(morph_close or effective_mode == "dotmatrix")

    use_ruler = bool(ruler)

    outputs: List[Path] = []
    mode_details: Dict[str, Any] = {}

    raw_base = ImageOps.invert(rgb) if invert == "on" else rgb
    raw_up = raw_base.resize((orig_w * effective_scale, orig_h * effective_scale), _resample_nearest())
    raw_out = out_dir / f"{stem}_raw_{effective_scale}x.png"

    if effective_mode == "none":
        raw_up.save(raw_out, format="PNG")
        outputs.append(raw_out)
        primary_for_tiles = raw_up
        primary_out = raw_out
    elif effective_mode == "document":
        doc_img = _enhance_document(rgb, polarity=str(diag["polarity"]), do_invert=invert)
        doc_up = (
            doc_img
            if effective_scale == 1
            else doc_img.resize((orig_w * effective_scale, orig_h * effective_scale), _resample_nearest())
        )
        if diag["is_small"]:
            raw_up.save(raw_out, format="PNG")
            outputs.append(raw_out)
        clean_out = out_dir / f"{stem}_clean_{effective_scale}x.png"
        doc_up.save(clean_out, format="PNG")
        outputs.append(clean_out)
        primary_for_tiles = doc_up
        primary_out = clean_out
    else:
        raw_up.save(raw_out, format="PNG")
        outputs.append(raw_out)
        if effective_mode == "color":
            clean_base, mode_details = _denoise_color_clusters(
                rgb,
                diag=diag,
                min_neighbors=min_neighbors,
                min_component_px=min_component_px,
                keep_colors=keep_colors,
                morph_close=effective_close,
                scale=effective_scale,
            )
        else:
            clean_base, mode_details = _denoise_speckle(
                rgb,
                diag=diag,
                dist_threshold=dist_threshold if dist_threshold > 0 else None,
                min_neighbors=min_neighbors,
                min_component_px=min_component_px,
                morph_close=effective_close,
                scale=effective_scale,
            )
        clean_up = clean_base.resize((orig_w * effective_scale, orig_h * effective_scale), _resample_nearest())
        if use_ruler:
            clean_up = _add_top_ruler(clean_up, scale=effective_scale, orig_width=orig_w)
        clean_out = out_dir / f"{stem}_clean_{effective_scale}x.png"
        clean_up.save(clean_out, format="PNG")
        outputs.append(clean_out)
        primary_for_tiles = clean_up
        primary_out = clean_out

    tile_paths = _write_tiles(primary_for_tiles, out_dir=out_dir, stem=stem, tile_count=tile)
    outputs.extend(tile_paths)

    ocr_report = _probe_ocr([p for p in outputs if "_tile_" not in p.name] or [primary_out], ranges) if run_ocr else None

    summary: Dict[str, Any] = {
        "input": str(input_path),
        "format": img.format or "UNKNOWN",
        "requested_mode": mode,
        "effective_mode": effective_mode,
        "scale": effective_scale,
        "close": effective_close,
        "diagnosis": diag,
        "details": mode_details,
        "outputs": [str(p) for p in outputs],
    }
    if ocr_report is not None:
        summary["ocr"] = ocr_report
    return summary


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Adaptive multi-scenario OCR preprocessor and engine prober."
    )
    parser.add_argument("input", help="Input image path (.bmp/.png/.jpg/.webp/.gif)")
    parser.add_argument("--out-dir", default="./artifacts", help="Output PNG directory (default: ./artifacts)")
    parser.add_argument(
        "--mode",
        choices=("auto", "none", "speckle", "dotmatrix", "color", "document"),
        default="auto",
        help="Denoising mode (default: auto)",
    )
    parser.add_argument("--scale", type=int, default=0, help="Upscale factor 1..8 (default: 0 = auto)")
    parser.add_argument("--dist-threshold", type=int, default=0, help="Explicit background color L1 distance threshold")
    parser.add_argument("--min-neighbors", type=int, default=2, help="Min 8-neighbors to keep foreground px (default: 2)")
    parser.add_argument("--min-area", type=int, default=4, help="Min connected component px area (default: 4)")
    parser.add_argument("--keep-colors", type=int, default=6, help="Max RGB color buckets for --mode color (default: 6)")
    parser.add_argument("--close", action="store_true", help="Apply 3x3 morphological closing to connect broken strokes")
    parser.add_argument("--invert", choices=("auto", "on", "off"), default="auto", help="Dark background normalization")
    parser.add_argument("--ruler", dest="ruler", action="store_true", default=None, help="Draw top coordinate ruler")
    parser.add_argument("--no-ruler", dest="ruler", action="store_false", help="Disable top coordinate ruler")
    parser.add_argument("--tile", type=int, default=1, help="Also export N overlapping horizontal slices")
    parser.add_argument("--ocr", action="store_true", help="Probe outputs with ddddocr and tesseract")
    parser.add_argument("--ranges", default=None, help="Character whitelist for ddddocr/tesseract")
    parser.add_argument("--json", action="store_true", help="Print JSON summary")
    args = parser.parse_args()

    in_path = Path(args.input)
    if not in_path.is_file():
        raise SystemExit(f"[ocr_prep] error: file not found: {in_path}")

    result = process_image(
        input_path=in_path,
        out_dir=Path(args.out_dir),
        mode=args.mode,
        scale=args.scale,
        dist_threshold=args.dist_threshold,
        min_neighbors=max(0, min(8, args.min_neighbors)),
        min_component_px=max(1, args.min_area),
        keep_colors=max(1, args.keep_colors),
        morph_close=bool(args.close),
        invert=args.invert,
        ruler=args.ruler,
        tile=max(1, min(8, args.tile)),
        run_ocr=bool(args.ocr),
        ranges=args.ranges,
    )

    if args.json:
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return

    diag = result["diagnosis"]
    print(
        f"[ocr_prep] input={result['input']} size={diag['width']}x{diag['height']} "
        f"polarity={diag['polarity']} mode={result['effective_mode']} scale={result['scale']}x "
        f"isolated={diag['isolated_ratio']} outputs={result['outputs']}"
    )
    if "ocr" in result:
        print(f"[ocr_prep] ocr={json.dumps(result['ocr'], ensure_ascii=False)}")


if __name__ == "__main__":
    main()
