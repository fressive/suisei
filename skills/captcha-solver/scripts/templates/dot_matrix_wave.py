"""
Template #1: `dot_matrix_wave`

Decodes 5x7 dot-matrix (glcdfont-style) bitmap CAPTCHAs overlaid with pastel
colored wave interference lines and salt-and-pepper noise:
  1. Exact-RGB per-character color-group isolation (when characters use distinct
     solid RGB colors), separating glyph ink completely from pastel waves and
     1px random noise.
  2. Wave-occlusion-aware + per-row horizontal jitter (`dx in [-2..2]`) 5x7
     template matching, including common glcdfont variants (`6`, `A`, `9`).
  3. Automatic fallback to Otsu luminance + connected-component speck removal
     + beam-search DP alignment for monochrome / anti-aliased images or occluded
     slots.
"""

from __future__ import annotations

import time
from collections import defaultdict
from typing import Dict, List, Optional, Sequence, Set, Tuple
from PIL import Image

import preprocess_captcha as pp
from . import CaptchaTemplate, SlotCandidate, SlotDetail, TemplateResult

# Standard 5x7 glcdfont.c column bitmaps (5 columns x 7 rows, bit 0 = top row).
GLCD_FONT_5X7: Dict[str, Tuple[int, int, int, int, int]] = {
    "-": (0x08, 0x08, 0x08, 0x08, 0x08),
    "_": (0x40, 0x40, 0x40, 0x40, 0x40),
    ":": (0x00, 0x36, 0x36, 0x00, 0x00),
    "/": (0x20, 0x10, 0x08, 0x04, 0x02),
    "=": (0x14, 0x14, 0x14, 0x14, 0x14),
    "0": (0x3E, 0x51, 0x49, 0x45, 0x3E),
    "1": (0x00, 0x42, 0x7F, 0x40, 0x00),
    "2": (0x42, 0x61, 0x51, 0x49, 0x46),
    "3": (0x22, 0x41, 0x49, 0x49, 0x36),
    "4": (0x18, 0x14, 0x12, 0x7F, 0x10),
    "5": (0x27, 0x45, 0x45, 0x45, 0x39),
    "6": (0x3C, 0x4A, 0x49, 0x49, 0x30),
    "7": (0x01, 0x71, 0x09, 0x05, 0x03),
    "8": (0x36, 0x49, 0x49, 0x49, 0x36),
    "9": (0x06, 0x49, 0x49, 0x29, 0x1E),
    "A": (0x7E, 0x11, 0x11, 0x11, 0x7E),
    "B": (0x7F, 0x49, 0x49, 0x49, 0x36),
    "C": (0x3E, 0x41, 0x41, 0x41, 0x22),
    "D": (0x7F, 0x41, 0x41, 0x22, 0x1C),
    "E": (0x7F, 0x49, 0x49, 0x49, 0x41),
    "F": (0x7F, 0x09, 0x09, 0x09, 0x01),
    "G": (0x3E, 0x41, 0x49, 0x49, 0x7A),
    "H": (0x7F, 0x08, 0x08, 0x08, 0x7F),
    "I": (0x00, 0x41, 0x7F, 0x41, 0x00),
    "J": (0x20, 0x40, 0x41, 0x3F, 0x01),
    "K": (0x7F, 0x08, 0x14, 0x22, 0x41),
    "L": (0x7F, 0x40, 0x40, 0x40, 0x40),
    "M": (0x7F, 0x02, 0x0C, 0x02, 0x7F),
    "N": (0x7F, 0x04, 0x08, 0x10, 0x7F),
    "O": (0x3E, 0x41, 0x41, 0x41, 0x3E),
    "P": (0x7F, 0x09, 0x09, 0x09, 0x06),
    "Q": (0x3E, 0x41, 0x51, 0x21, 0x5E),
    "R": (0x7F, 0x09, 0x19, 0x29, 0x46),
    "S": (0x46, 0x49, 0x49, 0x49, 0x31),
    "T": (0x01, 0x01, 0x7F, 0x01, 0x01),
    "U": (0x3F, 0x40, 0x40, 0x40, 0x3F),
    "V": (0x1F, 0x20, 0x40, 0x20, 0x1F),
    "W": (0x3F, 0x40, 0x38, 0x40, 0x3F),
    "X": (0x63, 0x14, 0x08, 0x14, 0x63),
    "Y": (0x07, 0x08, 0x70, 0x08, 0x07),
    "Z": (0x61, 0x51, 0x49, 0x45, 0x43),
    "a": (0x20, 0x54, 0x54, 0x54, 0x78),
    "b": (0x7F, 0x48, 0x44, 0x44, 0x38),
    "c": (0x38, 0x44, 0x44, 0x44, 0x20),
    "d": (0x38, 0x44, 0x44, 0x48, 0x7F),
    "e": (0x38, 0x54, 0x54, 0x54, 0x18),
    "f": (0x08, 0x7E, 0x09, 0x01, 0x02),
    "g": (0x0C, 0x52, 0x52, 0x52, 0x3E),
    "h": (0x7F, 0x08, 0x04, 0x04, 0x78),
    "i": (0x00, 0x44, 0x7D, 0x40, 0x00),
    "j": (0x20, 0x40, 0x44, 0x3D, 0x00),
    "k": (0x7F, 0x10, 0x28, 0x44, 0x00),
    "l": (0x00, 0x41, 0x7F, 0x40, 0x00),
    "m": (0x7C, 0x04, 0x18, 0x04, 0x78),
    "n": (0x7C, 0x08, 0x04, 0x04, 0x78),
    "o": (0x38, 0x44, 0x44, 0x44, 0x38),
    "p": (0x7C, 0x14, 0x14, 0x14, 0x08),
    "q": (0x08, 0x14, 0x14, 0x18, 0x7C),
    "r": (0x7C, 0x08, 0x04, 0x04, 0x08),
    "s": (0x48, 0x54, 0x54, 0x54, 0x20),
    "t": (0x04, 0x3F, 0x44, 0x40, 0x20),
    "u": (0x3C, 0x40, 0x40, 0x20, 0x7C),
    "v": (0x1C, 0x20, 0x40, 0x20, 0x1C),
    "w": (0x3C, 0x40, 0x30, 0x40, 0x3C),
    "x": (0x44, 0x28, 0x10, 0x28, 0x44),
    "y": (0x0C, 0x50, 0x50, 0x50, 0x3C),
    "z": (0x44, 0x64, 0x54, 0x4C, 0x44),
}

# Common 5x7 renderer variants observed across embedded/web dot-matrix CAPTCHAs.
GLYPH_VARIANTS_5X7: Dict[str, List[Tuple[int, int, int, int, int]]] = {
    ch: [bits] for ch, bits in GLCD_FONT_5X7.items()
}
GLYPH_VARIANTS_5X7["6"] = [GLCD_FONT_5X7["6"], (0x3E, 0x49, 0x49, 0x49, 0x30)]
GLYPH_VARIANTS_5X7["9"] = [GLCD_FONT_5X7["9"], (0x06, 0x49, 0x49, 0x49, 0x3E)]
GLYPH_VARIANTS_5X7["A"] = [GLCD_FONT_5X7["A"], (0x7E, 0x09, 0x09, 0x09, 0x7E)]

CHARSET_ALIASES: Dict[str, str] = {
    "hex": "0123456789ABCDEF",
    "digits": "0123456789",
    "upper": "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ",
    "lower": "0123456789abcdefghijklmnopqrstuvwxyz",
    "alnum": "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ",
    "all": "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz-_:=/",
}


def resolve_charset(spec: str) -> str:
    s = (spec or "hex").strip()
    if s.lower() in CHARSET_ALIASES:
        return CHARSET_ALIASES[s.lower()]
    chars = []
    seen = set()
    for ch in s:
        if ch in GLCD_FONT_5X7 and ch not in seen:
            seen.add(ch)
            chars.append(ch)
    if not chars:
        raise ValueError(f"Unsupported empty or unknown charset '{spec}'")
    return "".join(chars)


def _build_glyph_masks(
    cell_w: int = 4,
    cell_h: int = 5,
) -> Dict[str, Tuple[List[Tuple[int, int]], List[Tuple[int, int]]]]:
    masks: Dict[str, Tuple[List[Tuple[int, int]], List[Tuple[int, int]]]] = {}
    for ch, cols_bits in GLCD_FONT_5X7.items():
        on_pts: List[Tuple[int, int]] = []
        off_pts: List[Tuple[int, int]] = []
        for cx, b in enumerate(cols_bits):
            for cy in range(7):
                target = on_pts if ((b >> cy) & 1) else off_pts
                target.append((cx * cell_w + 1, cy * cell_h + 1))
        masks[ch] = (on_pts, off_pts)
    return masks


DEFAULT_MASKS = _build_glyph_masks(cell_w=4, cell_h=5)


def _build_ink_map(clean_img: Image.Image) -> Tuple[List[List[float]], int, int, Tuple[int, int, int, int]]:
    w, h = clean_img.size
    px = clean_img.load()
    grid = [[1 if (px[x, y][0] + px[x, y][1] + px[x, y][2]) < 700 else 0 for x in range(w)] for y in range(h)]
    ink_map = [[0.0] * w for _ in range(h)]
    min_x, min_y, max_x, max_y = w, h, -1, -1
    for y in range(h):
        for x in range(w):
            if grid[y][x]:
                if x < min_x:
                    min_x = x
                if x > max_x:
                    max_x = x
                if y < min_y:
                    min_y = y
                if y > max_y:
                    max_y = y
            s = 0
            for dy in (-1, 0, 1):
                yy = y + dy
                if 0 <= yy < h:
                    row = grid[yy]
                    for dx in (-1, 0, 1):
                        xx = x + dx
                        if 0 <= xx < w:
                            s += row[xx]
            ink_map[y][x] = s / 9.0
    if max_x < min_x:
        return ink_map, w, h, (0, 0, w - 1, h - 1)
    return ink_map, w, h, (min_x, min_y, max_x, max_y)


def _score_glyph(
    ink_map: List[List[float]],
    masks: Dict[str, Tuple[List[Tuple[int, int]], List[Tuple[int, int]]]],
    ch: str,
    x0: int,
    y0: int,
) -> float:
    on_pts, off_pts = masks[ch]
    tp = sum(ink_map[y0 + dy][x0 + dx] for dx, dy in on_pts)
    fp = sum(ink_map[y0 + dy][x0 + dx] for dx, dy in off_pts)
    total_box_ink = tp + fp
    # Dice / F1 similarity avoids bias toward sparse glyphs ('-', '1') or dense glyphs ('8', '0').
    return (2.0 * tp) / max(1e-6, len(on_pts) + total_box_ink)


def _rank_candidates(
    ink_map: List[List[float]],
    masks: Dict[str, Tuple[List[Tuple[int, int]], List[Tuple[int, int]]]],
    cand_set: Sequence[str],
    x0: int,
    y0: int,
) -> List[SlotCandidate]:
    ranked = [
        SlotCandidate(char=ch, score=_score_glyph(ink_map, masks, ch, x0, y0))
        for ch in cand_set
    ]
    ranked.sort(key=lambda c: -c.score)
    return ranked


def _extract_color_groups(
    img: Image.Image,
) -> Tuple[List[Tuple[int, int, int, int, Set[int]]], List[bool]]:
    """
    Isolate compact exact-RGB foreground glyph groups from wave bands & 1px specks.
    Returns `(groups, bg_mask)` where each group is `(x0, x1, y0, y1, pixel_indices)`
    and `bg_mask[y * w + x]` marks clean white background pixels.
    """
    w, h = img.size
    rgb_bytes = img.tobytes()
    by_color: Dict[Tuple[int, int, int], List[int]] = defaultdict(list)
    bg_mask = [False] * (w * h)

    for idx in range(w * h):
        off = idx * 3
        r = rgb_bytes[off]
        g = rgb_bytes[off + 1]
        b = rgb_bytes[off + 2]
        if r >= 230 and g >= 230 and b >= 230:
            bg_mask[idx] = True
        if r + g + b < 700:
            by_color[(r, g, b)].append(idx)

    groups: List[Tuple[int, int, int, int, Set[int]]] = []
    for pts in by_color.values():
        if not (10 <= len(pts) <= 450):
            continue
        min_x = w
        max_x = -1
        min_y = h
        max_y = -1
        for idx in pts:
            y, x = divmod(idx, w)
            if x < min_x:
                min_x = x
            if x > max_x:
                max_x = x
            if y < min_y:
                min_y = y
            if y > max_y:
                max_y = y
        bw = max_x - min_x + 1
        bh = max_y - min_y + 1
        if bw <= 45 and bh >= 2:
            groups.append((min_x, max_x, min_y, max_y, set(pts)))

    groups.sort(key=lambda g: (g[0], g[2]))
    return groups, bg_mask


def _assign_groups_to_slots(
    groups: List[Tuple[int, int, int, int, Set[int]]],
    total_slots: int,
) -> Dict[int, Tuple[int, int, int, int, Set[int]]]:
    """
    Map sorted horizontal color groups onto 0..total_slots-1.
    Handles both exact 1-to-1 alignment (`len(groups) == total_slots`) and
    occasional missing/covered slots (`'-'` or heavily occluded glyphs).
    """
    if not groups or total_slots <= 0:
        return {}
    if len(groups) == total_slots:
        return {i: groups[i] for i in range(total_slots)}

    if len(groups) >= 2:
        gaps = [
            groups[i + 1][0] - groups[i][0]
            for i in range(len(groups) - 1)
            if 18 <= (groups[i + 1][0] - groups[i][0]) <= 27
        ]
        pitch = sorted(gaps)[len(gaps) // 2] if gaps else 22.3
        # Estimate base x0 by anchoring on the first group (or minimal residual across slots).
        best_base = float(groups[0][0])
        best_err = float("inf")
        for first_slot in range(min(2, total_slots)):
            candidate_base = groups[0][0] - first_slot * pitch
            err = 0.0
            for gx0, *_ in groups:
                slot = round((gx0 - candidate_base) / pitch)
                slot = max(0, min(total_slots - 1, slot))
                err += abs(gx0 - (candidate_base + slot * pitch))
            if err < best_err:
                best_err = err
                best_base = candidate_base

        assigned: Dict[int, Tuple[int, int, int, int, Set[int]]] = {}
        for g in groups:
            slot = round((g[0] - best_base) / pitch)
            slot = max(0, min(total_slots - 1, slot))
            if slot not in assigned or len(g[4]) > len(assigned[slot][4]):
                assigned[slot] = g
        return assigned

    return {0: groups[0]}


def _score_color_slot(
    w: int,
    h: int,
    bg_mask: List[bool],
    pts: Set[int],
    x0: int,
    x1: int,
    y0: int,
    y1: int,
    cand_set: Sequence[str],
    median_y: Optional[int] = None,
) -> Tuple[List[SlotCandidate], int, int]:
    """
    Score candidates on one exact-color glyph group using occlusion-aware 5x7
    matching with per-row horizontal jitter `dx in (-2..2)`.
    Returns `(ranked_candidates, best_bx, best_by)`.
    """
    bw = x1 - x0 + 1
    bh = y1 - y0 + 1

    # Single-row glyphs like '-' have height ~3-5px and don't span 34px vertically.
    if cand_set == ["-"]:
        return [SlotCandidate(char="-", score=1.0 if bh <= 8 else 0.75)], x0, y0

    bx_cands = (
        [x0, x0 + 1]
        if bw >= 18
        else list(range(max(0, x0 - 9), min(max(1, w - 19), x0 + 2)))
    )
    if not bx_cands:
        bx_cands = [max(0, x0)]

    if bh >= 32:
        by_cands = [y0]
    elif bh <= 8 and median_y is not None:
        by_cands = [
            by for by in range(max(0, median_y - 2), min(max(1, h - 33), median_y + 3))
        ]
    else:
        by_cands = list(range(max(0, y1 - 34), min(max(1, h - 33), y0 + 1)))
    if not by_cands:
        by_cands = [max(0, y0)]

    def eval_variant(
        cols_bits: Tuple[int, int, int, int, int], bx: int, by: int
    ) -> Tuple[float, float]:
        raw_total = 0.0
        obs_max = 0.0
        for r_idx in range(7):
            best_row = -1e9
            best_row_obs = 1.0
            cy_start = max(0, by + r_idx * 5)
            cy_end = min(h, by + r_idx * 5 + 4)
            if cy_start >= cy_end:
                continue
            for dx in (-2, -1, 0, 1, 2):
                rs = -0.15 * abs(dx)
                r_obs = 0.0
                for c_idx in range(5):
                    expect = (cols_bits[c_idx] >> r_idx) & 1
                    cx_start = max(0, bx + c_idx * 4 + dx)
                    cx_end = min(w, bx + c_idx * 4 + dx + 3)
                    tot = (cy_end - cy_start) * (cx_end - cx_start)
                    if tot <= 0:
                        continue
                    on_cnt = 0
                    bg_cnt = 0
                    for yy in range(cy_start, cy_end):
                        row_off = yy * w
                        for xx in range(cx_start, cx_end):
                            idx = row_off + xx
                            if idx in pts:
                                on_cnt += 1
                            elif bg_mask[idx]:
                                bg_cnt += 1
                    on_f = on_cnt / tot
                    bg_f = bg_cnt / tot
                    occ_f = 1.0 - on_f - bg_f
                    if expect:
                        rs += 2.0 * on_f - 2.2 * bg_f - 0.1 * occ_f
                        r_obs += 2.0 * max(0.0, 1.0 - occ_f)
                    else:
                        rs += -3.0 * on_f + 0.2 * bg_f
                        r_obs += 0.2 * max(0.0, 1.0 - occ_f)
                if rs > best_row:
                    best_row = rs
                    best_row_obs = r_obs
            raw_total += best_row
            obs_max += best_row_obs
        return raw_total, max(1.0, obs_max)

    scored: List[Tuple[float, float, str, int, int]] = []
    for ch in cand_set:
        variants = GLYPH_VARIANTS_5X7.get(ch, [GLCD_FONT_5X7[ch]])
        best_raw = -1e9
        best_obs = 1.0
        best_bx = bx_cands[0]
        best_by = by_cands[0]
        for bits in variants:
            for bx in bx_cands:
                for by in by_cands:
                    raw_s, obs_s = eval_variant(bits, bx, by)
                    if raw_s > best_raw:
                        best_raw = raw_s
                        best_obs = obs_s
                        best_bx = bx
                        best_by = by
        norm_s = max(0.0, min(1.0, best_raw / max(1.0, best_obs * 0.85)))
        scored.append((best_raw, norm_s, ch, best_bx, best_by))

    scored.sort(key=lambda item: (-item[0], -item[1]))
    winner_bx = scored[0][3]
    winner_by = scored[0][4]
    candidates = [SlotCandidate(char=item[2], score=item[1]) for item in scored]
    return candidates, winner_bx, winner_by


def _solve_via_color_groups(
    img: Image.Image,
    *,
    prefix_chars: List[str],
    length: Optional[int],
    body_charset: str,
    case_mode: str,
    t0: float,
) -> Optional[TemplateResult]:
    w, h = img.size
    groups, bg_mask = _extract_color_groups(img)
    if len(groups) < 3:
        return None

    if length is None or length <= 0:
        total_slots = max(len(groups), len(prefix_chars) + 1)
        body_len = max(1, total_slots - len(prefix_chars))
    else:
        body_len = length
        total_slots = len(prefix_chars) + body_len

    if len(groups) < max(3, total_slots // 2):
        return None

    assigned = _assign_groups_to_slots(groups, total_slots)
    if len(assigned) < max(3, total_slots - 2):
        return None

    slots: List[Sequence[str]] = [[ch] for ch in prefix_chars] + [body_charset] * body_len

    # Prepare fallback Otsu ink map only if some slot is missing its color group.
    ink_map: Optional[List[List[float]]] = None
    if len(assigned) < total_slots:
        clean_fallback, *_ = pp._suppress_bg_and_specks(img, morph_close=False)
        ink_map, _, _, _ = _build_ink_map(clean_fallback)

    ys = [g[2] for g in groups if (g[3] - g[2] + 1) >= 20]
    median_y = sorted(ys)[len(ys) // 2] if ys else 14

    raw_chars: List[str] = []
    trace: List[Tuple[int, int, List[SlotCandidate], float]] = []

    for si in range(total_slots):
        cand_set = slots[si]
        if si in assigned:
            x0, x1, y0, y1, pts = assigned[si]
            ranked, bx, by = _score_color_slot(
                w, h, bg_mask, pts, x0, x1, y0, y1, cand_set, median_y=median_y
            )
            raw_chars.append(ranked[0].char)
            second = ranked[1].score if len(ranked) > 1 else ranked[0].score
            margin = ranked[0].score - second if len(ranked) > 1 else 1.0
            trace.append((bx, by, ranked[:3], margin))
        else:
            if len(cand_set) == 1:
                ch = cand_set[0]
                ranked = [SlotCandidate(char=ch, score=0.9)]
                trace.append((int(13 + si * 22.3), median_y, ranked, 1.0))
                raw_chars.append(ch)
            else:
                assert ink_map is not None
                est_x = max(0, min(w - 20, round(13 + si * 22.3)))
                ranked = _rank_candidates(
                    ink_map, DEFAULT_MASKS, cand_set, est_x, max(1, min(h - 33, median_y))
                )
                raw_chars.append(ranked[0].char)
                second = ranked[1].score if len(ranked) > 1 else ranked[0].score
                margin = ranked[0].score - second if len(ranked) > 1 else 1.0
                trace.append((est_x, median_y, ranked[:3], margin))

    effective_case = case_mode
    if effective_case == "auto":
        effective_case = "lower" if prefix_chars else "raw"

    prefix_part = "".join(prefix_chars)
    body_part = "".join(raw_chars[len(prefix_chars):])
    if effective_case == "lower":
        formatted_body = body_part.lower()
    elif effective_case == "upper":
        formatted_body = body_part.upper()
    else:
        formatted_body = body_part
    final_text = prefix_part + formatted_body
    raw_text = "".join(raw_chars)

    slot_details: List[SlotDetail] = []
    score_sum = 0.0
    for idx, (sx, sy, top3, margin) in enumerate(trace):
        best = top3[0]
        score_sum += best.score
        slot_details.append(
            SlotDetail(
                index=idx,
                char=final_text[idx] if idx < len(final_text) else best.char,
                score=best.score,
                margin=margin,
                x=sx,
                y=sy,
                top_candidates=top3,
            )
        )

    elapsed_ms = (time.perf_counter() - t0) * 1000.0
    confidence = score_sum / max(1, total_slots)
    return TemplateResult(
        template="dot_matrix_wave",
        text=final_text,
        raw_text=raw_text,
        confidence=confidence,
        elapsed_ms=elapsed_ms,
        slots=slot_details,
        meta={
            "image_size": [w, h],
            "mode": "color_group_occlusion_aware",
            "color_groups": len(groups),
            "assigned_slots": len(assigned),
            "total_slots": total_slots,
            "prefix": prefix_part,
        },
    )


def detect_dot_matrix_wave(img: Image.Image) -> float:
    """Estimate likelihood [0..1] that `img` matches a dot-matrix + wave CAPTCHA."""
    w, h = img.size
    if w < 120 or h < 42:
        return 0.1
    clean, raw_dark, kept_dark, used_t = pp._suppress_bg_and_specks(img, morph_close=False)
    if raw_dark == 0 or kept_dark == 0:
        return 0.05
    aspect = w / max(1, h)
    # Typical dot-matrix banners are wide (aspect ~3-6) with wave noise stripped by Otsu (kept < 75% of raw dark)
    score = 0.25
    if 2.5 <= aspect <= 6.5:
        score += 0.3
    if used_t < 500 and kept_dark < raw_dark * 0.78:
        score += 0.35
    if 50 <= h <= 96:
        score += 0.1
    return min(1.0, score)


def _solve_otsu_dp(
    img: Image.Image,
    *,
    prefix_chars: List[str],
    length: Optional[int],
    body_charset: str,
    case_mode: str,
    t0: float,
) -> TemplateResult:
    clean, raw_dark, kept_dark, used_t = pp._suppress_bg_and_specks(img, morph_close=False)
    ink_map, w, h, (min_x, min_y, max_x, max_y) = _build_ink_map(clean)

    # Note: 5x7 dot-matrix hex CAPTCHAs commonly render uppercase A-F glyphs even when submitted lowercase.
    glyph_w = 18
    glyph_h = 32
    step_min, step_max = 19, 25

    if length is None or length <= 0:
        span_w = max(glyph_w, max_x - min_x + 1)
        est_total = max(len(prefix_chars) + 1, round((span_w + 2) / 22.2))
        body_len = max(1, est_total - len(prefix_chars))
    else:
        body_len = length

    slots: List[Sequence[str]] = [[ch] for ch in prefix_chars] + [body_charset] * body_len
    total_slots = len(slots)

    # Anchor first slot near left edge of cleaned ink
    x_start = max(0, min(w - glyph_w - 1, min_x - 3))
    x_end = min(w - glyph_w - 1, max(x_start + 1, min_x + 28))
    y_start = max(1, min(h - glyph_h - 1, min_y - 2))
    y_end = min(h - glyph_h - 1, max(y_start + 1, h - glyph_h))

    first_cands = slots[0]
    first_beam: List[Tuple[float, int, int, List[Tuple[int, int, List[SlotCandidate]]]]] = []
    for y in range(y_start, y_end):
        for x in range(x_start, x_end):
            ranked = _rank_candidates(ink_map, DEFAULT_MASKS, first_cands, x, y)
            if ranked:
                first_beam.append((ranked[0].score, x, y, [(x, y, ranked[:3])]))
    first_beam.sort(key=lambda item: -item[0])
    states = first_beam[:12]

    if not states:
        raise RuntimeError("No valid foreground glyph anchor found in image")

    for si in range(1, total_slots):
        cand_set = slots[si]
        next_best: Dict[Tuple[int, int], Tuple[float, int, int, List[Tuple[int, int, List[SlotCandidate]]]]] = {}
        for sc, px_x, px_y, history in states:
            for step in range(step_min, step_max):
                nx = px_x + step
                if nx + glyph_w >= w:
                    continue
                for ny in range(max(1, px_y - 5), min(h - glyph_h, px_y + 6)):
                    ranked = _rank_candidates(ink_map, DEFAULT_MASKS, cand_set, nx, ny)
                    best_c = ranked[0]
                    nsc = sc + best_c.score
                    key = (nx, ny)
                    if key not in next_best or nsc > next_best[key][0]:
                        next_best[key] = (nsc, nx, ny, history + [(nx, ny, ranked[:3])])
        if not next_best:
            raise RuntimeError(f"Alignment ran out of horizontal bounds at slot {si}/{total_slots}")
        states = sorted(next_best.values(), key=lambda item: -item[0])[:12]

    best_score, _, _, trace = states[0]
    raw_chars = [entry[2][0].char for entry in trace]
    raw_text = "".join(raw_chars)

    effective_case = case_mode
    if effective_case == "auto":
        effective_case = "lower" if prefix_chars else "raw"

    prefix_part = "".join(prefix_chars)
    body_part = "".join(raw_chars[len(prefix_chars):])
    if effective_case == "lower":
        formatted_body = body_part.lower()
    elif effective_case == "upper":
        formatted_body = body_part.upper()
    else:
        formatted_body = body_part
    final_text = prefix_part + formatted_body

    slot_details: List[SlotDetail] = []
    for idx, (sx, sy, top3) in enumerate(trace):
        best = top3[0]
        second_score = top3[1].score if len(top3) > 1 else best.score
        margin = best.score - second_score if len(top3) > 1 else 1.0
        slot_details.append(
            SlotDetail(
                index=idx,
                char=final_text[idx] if idx < len(final_text) else best.char,
                score=best.score,
                margin=margin,
                x=sx,
                y=sy,
                top_candidates=top3,
            )
        )

    elapsed_ms = (time.perf_counter() - t0) * 1000.0
    confidence = best_score / max(1, total_slots)
    return TemplateResult(
        template="dot_matrix_wave",
        text=final_text,
        raw_text=raw_text,
        confidence=confidence,
        elapsed_ms=elapsed_ms,
        slots=slot_details,
        meta={
            "image_size": [w, h],
            "mode": "otsu_dp",
            "otsu_threshold": used_t,
            "dark_px": [raw_dark, kept_dark],
            "total_slots": total_slots,
            "prefix": prefix_part,
        },
    )


def solve_dot_matrix_wave(
    img: Image.Image,
    *,
    prefix: str = "",
    length: Optional[int] = None,
    charset: str = "hex",
    case_mode: str = "auto",
) -> TemplateResult:
    """
    Solve a 5x7 dot-matrix + wavy-line CAPTCHA.

    - `prefix`: Optional known prefix (e.g. `RB-`). Unknown chars in prefix are checked verbatim.
    - `length`: Number of body characters after `prefix` (if omitted, estimated from ink span).
    - `charset`: `hex` | `digits` | `upper` | `lower` | `alnum` | `all` | literal character list.
    - `case_mode`: `auto` (lowercase body when `prefix` is given, else raw glyph case), `lower`, `upper`, or `raw`.
    """
    t0 = time.perf_counter()
    body_charset = resolve_charset(charset)
    prefix_chars = [ch for ch in prefix if ch in GLCD_FONT_5X7]

    color_result = _solve_via_color_groups(
        img,
        prefix_chars=prefix_chars,
        length=length,
        body_charset=body_charset,
        case_mode=case_mode,
        t0=t0,
    )
    if color_result is not None:
        return color_result

    return _solve_otsu_dp(
        img,
        prefix_chars=prefix_chars,
        length=length,
        body_charset=body_charset,
        case_mode=case_mode,
        t0=t0,
    )


DOT_MATRIX_WAVE_TEMPLATE = CaptchaTemplate(
    name="dot_matrix_wave",
    description="5x7 LED dot-matrix bitmap text with colored wavy lines & salt-and-pepper noise (color-group occlusion-aware + Otsu DP fallback)",
    detect=detect_dot_matrix_wave,
    solve=solve_dot_matrix_wave,
)
