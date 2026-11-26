#!/usr/bin/env python3
"""
Context-aware Password Spray & Credential Fuzzing Generator for Suisei Subagents.

Generates prioritized password lists and spray-ordered (password-outer, user-inner)
`user:password` pairs combining:
  1. Product / brand / hostname / challenge mutations (`Product@123`, `product@2025`, `PRODUCT#888`, etc.)
  2. Username / person-name mutations (`user123`, `User@123`, `user@2025`, `user_123456`, etc.)
  3. Structural template transfer from already-discovered passwords (e.g. `Alice@2025!` -> `Bob@2025!`)
  4. High-frequency keyboard walks & corporate policy patterns (`Aa123456!`, `P@ssw0rd`, `Admin@123`)
  5. Curated SecLists password tiers from `/usr/share/wordlists/passwords/` (`100`, `1k`, `10k`)
"""

from __future__ import annotations

import argparse
import re
from datetime import date
from pathlib import Path
from typing import Iterable, List, Sequence, Set, Tuple

WORDLIST_DIR = Path("/usr/share/wordlists/passwords")


def default_recent_years(span: int = 10) -> List[str]:
    """Return the most recent `span` years ordered newest-first."""
    current_year = date.today().year
    return [str(y) for y in range(current_year, current_year - span, -1)]

TIER_FILES = {
    "none": [],
    "100": ["common-100.txt", "ssh-top20.txt", "default-passwords.txt"],
    "1k": [
        "common-100.txt",
        "ssh-top20.txt",
        "default-passwords.txt",
        "../ctf-micro/passwords.txt",
        "common-1k.txt",
        "chinese-top1k.txt",
        "pwdb-top1k.txt",
        "corporate.txt",
    ],
    "10k": [
        "common-100.txt",
        "../ctf-micro/passwords.txt",
        "common-1k.txt",
        "chinese-top1k.txt",
        "pwdb-top1k.txt",
        "corporate.txt",
        "common-10k.txt",
        "chinese-top10k.txt",
    ],
}

# Small seed files loaded completely ahead of round-robin interleaving across 1k/10k corpora.
TIER_HEAD_FILES = {"common-100.txt", "ssh-top20.txt", "default-passwords.txt"}

CORE_COMMON_SEEDS = [
    "123456",
    "password",
    "12345678",
    "123456789",
    "12345",
    "qwerty",
    "abc123",
    "admin",
    "admin123",
    "root",
    "root123",
    "111111",
    "123123",
    "666666",
    "888888",
    "000000",
    "1qaz2wsx",
    "1qaz@WSX",
    "qwer1234",
    "Qwer@1234",
    "P@ssw0rd",
    "P@ssword",
    "Pass@123",
    "Passw0rd",
    "Password1",
    "Password123",
    "Password@123",
    "Aa123456",
    "Aa123456!",
    "Aa@123456",
    "Admin@123",
    "Admin@123456",
    "Admin123!",
    "Root@123",
    "Root@123456",
    "Welcome1",
    "Welcome@123",
    "Test@123",
    "Changeme",
    "Changeme123",
    "changeit",
]

COMMON_SUFFIXES = [
    "123",
    "1234",
    "12345",
    "123456",
    "888",
    "666",
    "01",
    "001",
    "1",
    "!",
    "123!",
    "123456!",
]

SEPARATORS = ["@", "#", "_", ".", "!", ""]


def split_items(values: Sequence[str], file_path: str | None = None) -> List[str]:
    result: List[str] = []
    seen: Set[str] = set()
    raw_tokens: List[str] = []
    for val in values:
        for part in re.split(r"[,;\s]+", val.strip()):
            if part:
                raw_tokens.append(part)
    if file_path:
        p = Path(file_path)
        if p.is_file():
            for line in p.read_text(encoding="utf-8", errors="ignore").splitlines():
                t = line.strip()
                if t and not t.startswith("#"):
                    raw_tokens.append(t)
    for token in raw_tokens:
        if token not in seen:
            seen.add(token)
            result.append(token)
    return result


def case_variants(token: str) -> List[str]:
    t = token.strip()
    if not t:
        return []
    variants = [t.lower(), t.capitalize(), t.upper(), t]
    out: List[str] = []
    for v in variants:
        if v and v not in out:
            out.append(v)
    return out


def generate_product_passwords(products: Sequence[str], years: Sequence[str]) -> List[str]:
    """
    Generate product/brand passwords interleaved across ALL products so an early
    or unrecognized product seed (e.g. from challenge origin) is never buried
    behind hundreds of mutations of the first product.
    """
    cleaned: List[Tuple[str, List[str], str]] = []
    for prod in products:
        clean = re.sub(r"[^a-zA-Z0-9_-]", "", prod)
        if not clean:
            continue
        cleaned.append((clean, case_variants(clean), clean.upper()))
    if not cleaned:
        return []

    out: List[str] = []
    # Tier 1: bare tokens + `@123` / `123` / `@123456` / `123456` across all products
    for _, c_variants, _ in cleaned:
        for v in c_variants:
            out.append(v)
            out.append(f"{v}!")
        for v in c_variants[:2]:
            for sep in ("@", "", "_"):
                out.append(f"{v}{sep}123")
                out.append(f"{v}{sep}123456")
                if sep == "@":
                    out.append(f"{v}{sep}123!")

    # Tier 2: `@year` first across all years/products, then `@year!`, `year`, `_`, `#`
    for sep_fmt in ("{v}@{y}", "{v}@{y}!", "{v}{y}", "{v}_{y}", "{v}#{y}"):
        for year in years:
            for _, c_variants, _ in cleaned:
                for v in c_variants[:2]:
                    out.append(sep_fmt.format(v=v, y=year))
    for year in years:
        for _, _, upper in cleaned:
            out.append(f"{upper}@{year}")

    # Tier 3: remaining suffixes & separators per product
    secondary_suffixes = ["1234", "888", "666", "01", "001", "admin", "root", "pass", "pwd"]
    for sfx in secondary_suffixes:
        for _, c_variants, _ in cleaned:
            for v in c_variants[:2]:
                for sep in ["@", "#", "_", "!", ""]:
                    out.append(f"{v}{sep}{sfx}")
                    if sep in ("@", "#"):
                        out.append(f"{v}{sep}{sfx}!")
    for _, _, upper in cleaned:
        for sfx in ["123", "123456", *years]:
            out.append(f"{upper}@{sfx}")
            out.append(f"{upper}_{sfx}")
    return out


def generate_user_passwords(user: str, products: Sequence[str], years: Sequence[str]) -> List[str]:
    """Generate person-name / username specific mutations (`user123`, `User@123`, `user@product`)."""
    out: List[str] = []
    base = user.split("@")[0].strip()
    if not base:
        return out
    # Also extract alpha-only root if username has trailing digits (e.g. zhangsan01 -> zhangsan)
    alpha_root = re.sub(r"\d+$", "", base)
    seeds = [base]
    if alpha_root and alpha_root != base and len(alpha_root) >= 2:
        seeds.append(alpha_root)

    for seed in seeds:
        variants = case_variants(seed)[:2]
        # High-priority tier first across both lowercase and Capitalized (`zhangsan123`, `Zhangsan@2025`, `zhangsan@dify`)
        for v in variants:
            out.append(v)
            out.append(f"{v}123")
            out.append(f"{v}123456")
            out.append(f"{v}@123")
            out.append(f"{v}@123456")
        for y in years:
            for v in variants:
                out.append(f"{v}@{y}")
                out.append(f"{v}@{y}!")
                out.append(f"{v}{y}")
        for v in variants:
            for prod in products:
                p_clean = re.sub(r"[^a-zA-Z0-9]", "", prod)
                if p_clean:
                    out.append(f"{v}@{p_clean.lower()}")
                    out.append(f"{v}@{p_clean.capitalize()}")
                    out.append(f"{p_clean.capitalize()}@{v}")
        # Secondary tier
        for v in variants:
            out.append(f"{v}{v}")
            for sfx in COMMON_SUFFIXES:
                out.append(f"{v}{sfx}")
            for sep in ["@", "#", "_", "."]:
                for sfx in ["123", "1234", "123456", "888", "666", "01", *years]:
                    out.append(f"{v}{sep}{sfx}")
                    if sep == "@":
                        out.append(f"{v}{sep}{sfx}!")
    return out


def transfer_known_password_templates(
    known_passwords: Sequence[str],
    users: Sequence[str],
    products: Sequence[str],
) -> List[str]:
    """
    If we already cracked or leaked a password like `Alice@2025!` or `Dify_admin_2025`,
    apply its prefix/separator/suffix skeleton to all other usernames and product names.
    """
    out: List[str] = list(known_passwords)
    candidate_tokens = [*users, *products, "admin", "root", "test", "user", "dev", "ops"]
    for pw in known_passwords:
        pw = pw.strip()
        if not pw:
            continue
        # Match leading alpha word + non-alpha/digit tail (e.g., `Alice` + `@2025!`)
        m = re.match(r"^([A-Za-z]+)(.+)$", pw)
        if m:
            head, tail = m.group(1), m.group(2)
            is_cap = head[0].isupper() and head[1:].islower()
            is_upper = head.isupper()
            for tok in candidate_tokens:
                clean = re.sub(r"[^A-Za-z0-9]", "", tok.split("@")[0])
                if not clean:
                    continue
                if is_cap:
                    rep = clean.capitalize()
                elif is_upper:
                    rep = clean.upper()
                else:
                    rep = clean.lower()
                out.append(f"{rep}{tail}")
    return out


def load_tier_passwords(tier: str, extra_wordlists: Sequence[str], limit: int) -> List[str]:
    """
    Load small seed files first, then round-robin interleave larger tier corpora
    (e.g. `common-1k.txt`, `chinese-top1k.txt`, `pwdb-top1k.txt`) so a finite
    `--max-passwords` cap never silently drops `common-1k.txt`.
    """
    head_files: List[Path] = []
    corpus_files: List[Path] = []
    for name in TIER_FILES.get(tier, []):
        path = WORDLIST_DIR / name
        if name in TIER_HEAD_FILES:
            head_files.append(path)
        else:
            corpus_files.append(path)
    corpus_files.extend(Path(p) for p in extra_wordlists)

    out: List[str] = []
    for path in head_files:
        if not path.is_file():
            continue
        for line in path.read_text(encoding="utf-8", errors="ignore").splitlines():
            pw = line.strip()
            if pw:
                out.append(pw)
                if limit > 0 and len(out) >= limit:
                    return out

    corpora: List[List[str]] = []
    for path in corpus_files:
        if not path.is_file():
            continue
        lines = [
            line.strip()
            for line in path.read_text(encoding="utf-8", errors="ignore").splitlines()
            if line.strip()
        ]
        if lines:
            corpora.append(lines)

    if corpora:
        max_len = max(len(c) for c in corpora)
        for idx in range(max_len):
            for lines in corpora:
                if idx < len(lines):
                    out.append(lines[idx])
                    if limit > 0 and len(out) >= limit:
                        return out
    return out


def dedup_preserve_order(items: Iterable[str]) -> List[str]:
    seen: Set[str] = set()
    out: List[str] = []
    for item in items:
        if item and item not in seen:
            seen.add(item)
            out.append(item)
    return out


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Generate context-driven password fuzz lists and spray-ordered user:pass pairs."
    )
    parser.add_argument(
        "--users",
        nargs="*",
        default=[],
        help="Comma or space separated usernames / person names (e.g. admin,zhangsan,alice)",
    )
    parser.add_argument("--users-file", help="Path to a file containing 1 username per line")
    parser.add_argument(
        "--products",
        nargs="*",
        default=[],
        help="Product/brand/company/challenge keywords (e.g. dify,ofbiz,tsec,oa)",
    )
    default_years = default_recent_years(10)
    parser.add_argument(
        "--years",
        nargs="*",
        default=default_years,
        help="Years to combine into Product@year and User@year patterns (default: last 10 years, newest first)",
    )
    parser.add_argument(
        "--known-passwords",
        nargs="*",
        default=[],
        help="Already discovered passwords to clone structural templates from",
    )
    parser.add_argument(
        "--tier",
        choices=["none", "100", "1k", "10k"],
        default="1k",
        help="Base password wordlist tier from /usr/share/wordlists/passwords/ (default: 1k)",
    )
    parser.add_argument(
        "--extra-wordlist",
        nargs="*",
        default=[],
        help="Optional extra wordlist paths to merge",
    )
    parser.add_argument(
        "--max-passwords",
        type=int,
        default=3500,
        help="Maximum unique global passwords to emit (default: 3500)",
    )
    parser.add_argument(
        "--max-pairs",
        type=int,
        default=25000,
        help="Maximum spray-ordered user:pass pairs to emit when --out-pairs is set (default: 25000)",
    )
    parser.add_argument(
        "--out-passwords",
        help="Write deduplicated password list (1 per line) to this path",
    )
    parser.add_argument(
        "--out-pairs",
        help="Write spray-ordered `user:password` pairs (1 per line, for hydra -C or custom scripts) to this path",
    )
    args = parser.parse_args()

    users = split_items(args.users, args.users_file)
    products = split_items(args.products)
    years = split_items(args.years) or default_years
    known_pws = split_items(args.known_passwords)

    # 1. Build global prioritized password list:
    #    Template transfers -> Product@xxx -> Top common seeds -> User mutations -> SecLists tier
    #    Reserve a guaranteed share of `--max-passwords` for `--tier` so large
    #    product/user sets never silently starve `common-100.txt` / `common-1k.txt`.
    template_pws = transfer_known_password_templates(known_pws, users, products)
    product_pws = generate_product_passwords(products, years)
    user_pws_all: List[str] = []
    per_user_pws = {u: dedup_preserve_order(generate_user_passwords(u, products, years)) for u in users}
    for u in users:
        user_pws_all.extend(per_user_pws[u][:80])

    tier_pws = load_tier_passwords(args.tier, args.extra_wordlist, limit=args.max_passwords)
    ctx_passwords = dedup_preserve_order(
        [
            *template_pws,
            *CORE_COMMON_SEEDS,
            *product_pws,
            *user_pws_all,
        ]
    )
    if args.max_passwords > 0 and tier_pws:
        tier_reserve = min(len(tier_pws), max(400, args.max_passwords // 2))
        ctx_cap = max(0, args.max_passwords - tier_reserve)
        if len(ctx_passwords) > ctx_cap:
            # Always keep template transfers and CORE_COMMON_SEEDS ahead of trimmed tail mutations.
            must_keep = dedup_preserve_order([*template_pws, *CORE_COMMON_SEEDS])
            ctx_passwords = dedup_preserve_order([*must_keep, *ctx_passwords])[:ctx_cap]
        global_passwords = dedup_preserve_order([*ctx_passwords, *tier_pws])[: args.max_passwords]
    else:
        global_passwords = dedup_preserve_order([*ctx_passwords, *tier_pws])
        if args.max_passwords > 0:
            global_passwords = global_passwords[: args.max_passwords]

    if args.out_passwords:
        out_pw_path = Path(args.out_passwords)
        out_pw_path.parent.mkdir(parents=True, exist_ok=True)
        out_pw_path.write_text("\n".join(global_passwords) + "\n", encoding="utf-8")

    # 2. Build spray-ordered `user:password` pairs (Password-outer, User-inner!)
    #    Phase A: Top 18 personal mutations per user (`zhangsan:zhangsan123`, `zhangsan:Zhangsan@2025`)
    #    Phase B: Horizontal spray of Product@xxx + template passwords + CORE_COMMON_SEEDS + Tier 1k
    #    Phase C: Secondary personal mutations (remaining `per_user_pws`)
    pairs: List[str] = []
    seen_pairs: Set[Tuple[str, str]] = set()

    def add_pair(u: str, p: str) -> bool:
        if not u or not p:
            return False
        key = (u, p)
        if key in seen_pairs:
            return False
        seen_pairs.add(key)
        pairs.append(f"{u}:{p}")
        return True

    if users:
        phase_a_limit = 18
        max_user_mut_len = max((len(per_user_pws[u]) for u in users), default=0)
        for idx in range(min(phase_a_limit, max_user_mut_len)):
            for u in users:
                u_list = per_user_pws[u]
                if idx < len(u_list):
                    add_pair(u, u_list[idx])
                    if 0 < args.max_pairs <= len(pairs):
                        break
            if 0 < args.max_pairs <= len(pairs):
                break

        if args.max_pairs <= 0 or len(pairs) < args.max_pairs:
            for pw in global_passwords:
                for u in users:
                    add_pair(u, pw)
                    if 0 < args.max_pairs <= len(pairs):
                        break
                if 0 < args.max_pairs <= len(pairs):
                    break

        if args.max_pairs <= 0 or len(pairs) < args.max_pairs:
            for idx in range(phase_a_limit, max_user_mut_len):
                for u in users:
                    u_list = per_user_pws[u]
                    if idx < len(u_list):
                        add_pair(u, u_list[idx])
                        if 0 < args.max_pairs <= len(pairs):
                            break
                if 0 < args.max_pairs <= len(pairs):
                    break

    if args.out_pairs:
        out_pairs_path = Path(args.out_pairs)
        out_pairs_path.parent.mkdir(parents=True, exist_ok=True)
        out_pairs_path.write_text("\n".join(pairs) + "\n", encoding="utf-8")

    print(
        f"[cred_fuzz_gen] users={len(users)} products={len(products)} tier={args.tier} "
        f"-> unique_passwords={len(global_passwords)} spray_pairs={len(pairs)}"
    )
    if args.out_passwords:
        print(f"[cred_fuzz_gen] passwords written to: {args.out_passwords}")
    if args.out_pairs:
        print(f"[cred_fuzz_gen] spray pairs written to: {args.out_pairs}")


if __name__ == "__main__":
    main()
