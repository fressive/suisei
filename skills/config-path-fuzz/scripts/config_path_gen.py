#!/usr/bin/env python3
"""Context-driven Configuration & Credential File Path Generator.

Generates prioritized, deduplicated local/internal file paths by combining:
  1. Target directories (`--dirs`)
  2. Context stems (`--stems`, e.g. service names, env prefixes, host aliases, products)
  3. Generic role suffixes (`--roles`, e.g. credentials, secret, config, auth, token)
  4. File extensions (`--exts`, e.g. .conf, .env, .json, .yml, .yaml, .ini, .txt, .key)

Avoids ad-hoc manual guesswork when directory listing is restricted during
local file reads, LFI, or database file-read primitives.
"""

from __future__ import annotations

import argparse
import re
from pathlib import Path
from typing import Iterable, List, Sequence, Set


DEFAULT_DIRS = ["/app", "/etc", "/run/secrets", "/var/lib/postgresql", "."]

DEFAULT_ROLES = [
    "credentials",
    "credential",
    "secret",
    "config",
    "auth",
    "password",
    "creds",
    "cred",
    "token",
    "db",
    "sync",
    "backup",
    "secrets",
    "conf",
    "cfg",
    "key",
    "pass",
    "passwd",
    "pgpass",
    "replication",
    "env",
    "settings",
    "dsn",
    "database",
]

DEFAULT_EXTS = [
    ".conf",
    ".env",
    ".json",
    ".txt",
    ".yml",
    ".ini",
    ".yaml",
    ".toml",
    ".key",
    ".pgpass",
    ".creds",
    ".pwd",
    ".pass",
    ".sh",
]

PRIMARY_EXT_COUNT = 5
PRIMARY_ROLE_COUNT = 10
TOP_WAVE_ROLE_COUNT = 4

GENERIC_HIGH_VALUE_FILES = [
    ".env",
    ".env.local",
    ".env.production",
    ".pgpass",
    ".pg_service.conf",
    ".netrc",
    ".git-credentials",
    "credentials.conf",
    "credentials.json",
    "credentials.env",
    "credentials.txt",
    "creds.conf",
    "creds.json",
    "secrets.json",
    "secrets.env",
    "config.json",
    "config.yml",
    "config.yaml",
    "config.ini",
    "settings.json",
    "settings.py",
    "application.yml",
    "application.properties",
]


def _split_csv(items: Sequence[str] | None) -> List[str]:
    out: List[str] = []
    for item in items or []:
        for part in item.split(","):
            val = part.strip()
            if val and val not in out:
                out.append(val)
    return out


def _normalize_stem(raw: str) -> List[str]:
    cleaned = re.sub(r"[^a-zA-Z0-9_-]+", "_", raw.strip().lower()).strip("_-")
    if not cleaned:
        return []
    variants = [cleaned]
    snake = cleaned.replace("-", "_")
    kebab = cleaned.replace("_", "-")
    if snake not in variants:
        variants.append(snake)
    if kebab not in variants:
        variants.append(kebab)
    return variants


def _join_dir(base: str, filename: str) -> str:
    if base in ("", "."):
        return filename
    trimmed = base.rstrip("/") or "/"
    return f"/{filename}" if trimmed == "/" else f"{trimmed}/{filename}"


def _stem_separators(stem: str) -> List[str]:
    has_hyphen = "-" in stem
    has_underscore = "_" in stem
    if has_hyphen and not has_underscore:
        return ["-"]
    if has_underscore and not has_hyphen:
        return ["_"]
    return ["_", "-"]


def generate_paths(
    dirs: Iterable[str],
    stems: Iterable[str],
    roles: Iterable[str] = DEFAULT_ROLES,
    exts: Iterable[str] = DEFAULT_EXTS,
    max_paths: int = 300,
) -> List[str]:
    dir_list = [d.strip() for d in dirs if d.strip()] or ["."]
    role_list = [r.strip().lower() for r in roles if r.strip()]
    ext_list = [e if e.startswith(".") else f".{e}" for e in (x.strip() for x in exts) if e.strip()]

    stem_variants: List[str] = []
    seen_stems: Set[str] = set()
    for s in stems:
        for v in _normalize_stem(s):
            if v not in seen_stems:
                seen_stems.add(v)
                stem_variants.append(v)

    ordered: List[str] = []
    seen: Set[str] = set()

    def push(path: str) -> bool:
        if path in seen:
            return False
        seen.add(path)
        ordered.append(path)
        return len(ordered) < max_paths

    # Wave A1 (Tier 0 primary core roles): idiomatic <stem>_<role><ext> / <stem>-<role><ext>
    for role in role_list[:TOP_WAVE_ROLE_COUNT]:
        for ext in ext_list[:PRIMARY_EXT_COUNT]:
            for d in dir_list:
                for stem in stem_variants:
                    if role == stem:
                        continue
                    for sep in _stem_separators(stem):
                        if not push(_join_dir(d, f"{stem}{sep}{role}{ext}")):
                            return ordered

    # Wave B: High-value single-stem files, hidden dotfiles, and generic config/cred names
    for ext in ext_list[:PRIMARY_EXT_COUNT]:
        for d in dir_list:
            for stem in stem_variants:
                if not push(_join_dir(d, f"{stem}{ext}")):
                    return ordered
                if not push(_join_dir(d, f".{stem}{ext}")):
                    return ordered
    for d in dir_list:
        for name in GENERIC_HIGH_VALUE_FILES:
            if not push(_join_dir(d, name)):
                return ordered

    # Wave A2: Remaining primary roles (auth, password, creds, cred, token, db) x primary exts
    for role in role_list[TOP_WAVE_ROLE_COUNT:PRIMARY_ROLE_COUNT]:
        for ext in ext_list[:PRIMARY_EXT_COUNT]:
            for d in dir_list:
                for stem in stem_variants:
                    if role == stem:
                        continue
                    for sep in _stem_separators(stem):
                        if not push(_join_dir(d, f"{stem}{sep}{role}{ext}")):
                            return ordered

    # Wave C: Extensionless service/cron names & hidden stem-role dotfiles
    for role in role_list[:PRIMARY_ROLE_COUNT]:
        for d in dir_list:
            for stem in stem_variants:
                if role == stem:
                    continue
                if not push(_join_dir(d, f"{stem}-{role}")):
                    return ordered
                if not push(_join_dir(d, f"{stem}_{role}")):
                    return ordered
                if not push(_join_dir(d, f".{stem}_{role}")):
                    return ordered
                if not push(_join_dir(d, f".{stem}-{role}")):
                    return ordered
    for role in role_list[:8]:
        for ext in ext_list[:4]:
            for d in dir_list:
                for stem in stem_variants:
                    if role == stem:
                        continue
                    for sep in _stem_separators(stem):
                        if not push(_join_dir(d, f".{stem}{sep}{role}{ext}")):
                            return ordered
    for d in dir_list:
        for stem in stem_variants:
            if not push(_join_dir(d, stem)):
                return ordered
            if not push(_join_dir(d, f".{stem}")):
                return ordered

    # Wave D (Tier 0 secondary): remaining extensions, secondary roles, and cross-separator forms
    for roles_wave, exts_wave in (
        (role_list[:PRIMARY_ROLE_COUNT], ext_list[PRIMARY_EXT_COUNT:]),
        (role_list[PRIMARY_ROLE_COUNT:], ext_list),
    ):
        for role in roles_wave:
            for ext in exts_wave:
                for d in dir_list:
                    for stem in stem_variants:
                        if role == stem:
                            continue
                        if not push(_join_dir(d, f"{stem}_{role}{ext}")):
                            return ordered
                        if not push(_join_dir(d, f"{stem}-{role}{ext}")):
                            return ordered
    for role in role_list[:PRIMARY_ROLE_COUNT]:
        for ext in ext_list[:PRIMARY_EXT_COUNT]:
            for d in dir_list:
                for stem in stem_variants:
                    if role == stem:
                        continue
                    if not push(_join_dir(d, f"{stem}_{role}{ext}")):
                        return ordered
                    if not push(_join_dir(d, f"{stem}-{role}{ext}")):
                        return ordered

    # Wave E: Remaining single-stem secondary extensions
    for ext in ext_list[PRIMARY_EXT_COUNT:]:
        for d in dir_list:
            for stem in stem_variants:
                if not push(_join_dir(d, f"{stem}{ext}")):
                    return ordered
                if not push(_join_dir(d, f".{stem}{ext}")):
                    return ordered

    # Wave F (Tier 2): Pairwise stem combinations when multiple distinct stems exist.
    for d in dir_list:
        for i, s1 in enumerate(stem_variants):
            for s2 in stem_variants[i + 1 :]:
                if s1.replace("-", "_") == s2.replace("-", "_"):
                    continue
                for ext in ext_list[:5]:
                    if not push(_join_dir(d, f"{s1}_{s2}{ext}")):
                        return ordered
                    if not push(_join_dir(d, f"{s1}-{s2}{ext}")):
                        return ordered
                if not push(_join_dir(d, f"{s1}-{s2}")):
                    return ordered
                if not push(_join_dir(d, f"{s1}_{s2}")):
                    return ordered

    return ordered


def parse_args(argv: Sequence[str] | None = None) -> argparse.Namespace:
    p = argparse.ArgumentParser(description="Generate context-driven config/credential file paths.")
    p.add_argument("--dirs", action="append", help="Target directories (comma-separated or repeatable)")
    p.add_argument("--stems", action="append", help="Context stems (service/product/env prefixes)")
    p.add_argument("--roles", action="append", help="Override default role suffixes")
    p.add_argument("--exts", action="append", help="Override default extensions")
    p.add_argument("--max", type=int, default=300, help="Maximum paths to emit (default 300)")
    p.add_argument("--out", default="", help="Optional output file path (prints to stdout if omitted)")
    return p.parse_args(argv)


def main() -> int:
    args = parse_args()
    dirs = _split_csv(args.dirs) or DEFAULT_DIRS
    stems = _split_csv(args.stems)
    roles = _split_csv(args.roles) or DEFAULT_ROLES
    exts = _split_csv(args.exts) or DEFAULT_EXTS
    paths = generate_paths(dirs=dirs, stems=stems, roles=roles, exts=exts, max_paths=max(1, args.max))
    output = "\n".join(paths) + ("\n" if paths else "")
    if args.out:
        out_path = Path(args.out)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(output, encoding="utf-8")
        print(f"[config_path_gen] wrote {len(paths)} candidate paths to {out_path}")
    else:
        print(output, end="")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
