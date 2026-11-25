#!/usr/bin/env python3
"""
Template-based CAPTCHA solver CLI for Suisei Subagents.

Runs specialized, deterministic algorithmic templates (zero LLM cost, <1s)
when an image matches a known CAPTCHA family. Additional templates can be
registered under `scripts/templates/`.
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from PIL import Image

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

from templates import list_templates, select_template  # noqa: E402


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Solve structured CAPTCHA images via built-in templates."
    )
    parser.add_argument("input", nargs="?", help="Input CAPTCHA image path (.bmp/.png/.jpg/.webp)")
    parser.add_argument(
        "--list",
        action="store_true",
        help="List all registered CAPTCHA templates and exit",
    )
    parser.add_argument(
        "--template",
        default="auto",
        help="Template name or 'auto' (default: auto)",
    )
    parser.add_argument(
        "--prefix",
        default="",
        help="Optional known fixed prefix (e.g. 'RB-')",
    )
    parser.add_argument(
        "--length",
        type=int,
        default=0,
        help="Optional character count after prefix (0 = auto-estimate from width)",
    )
    parser.add_argument(
        "--charset",
        default="hex",
        help="Candidate charset: hex | digits | upper | lower | alnum | all | literal chars (default: hex)",
    )
    parser.add_argument(
        "--case",
        choices=("auto", "lower", "upper", "raw"),
        default="auto",
        help="Output casing for decoded body characters (default: auto)",
    )
    parser.add_argument(
        "--json",
        action="store_true",
        help="Print full JSON result including per-slot confidence and uncertain candidates",
    )
    args = parser.parse_args()

    if args.list:
        for tpl in list_templates():
            print(f"{tpl.name}: {tpl.description}")
        return

    if not args.input:
        parser.error("input image path is required unless --list is specified")

    in_path = Path(args.input)
    if not in_path.is_file():
        raise SystemExit(f"[solve_captcha] error: file not found: {in_path}")

    img = Image.open(in_path).convert("RGB")
    tpl = select_template(img, args.template)
    result = tpl.solve(
        img,
        prefix=args.prefix,
        length=args.length if args.length > 0 else None,
        charset=args.charset,
        case_mode=args.case,
    )

    if args.json:
        print(json.dumps(result.to_dict(), ensure_ascii=False, indent=2))
    else:
        print(result.text)


if __name__ == "__main__":
    main()
