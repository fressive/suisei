#!/usr/bin/env python3
"""Safe, bounded Nuclei wrapper for lightweight fingerprinting and targeted CVE checks.

Enforces sandbox-safe temporary HOME/config dirs, disables outbound update/OAST
checks (-duc -ni), clears proxy env vars for direct private container targets
unless --proxy is passed, restricts templates to curated subdirectories under
/usr/share/nuclei-templates, and refuses blind full http/cves scans.
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Any

DEFAULT_TEMPLATES_DIR = "/usr/share/nuclei-templates"
DEFAULT_MAX_FINDINGS = 40
DEFAULT_TIMEOUT_SEC = 5
DEFAULT_RATE_LIMIT = 10
DEFAULT_CONCURRENCY = 10
DEFAULT_BULK_SIZE = 5
DEFAULT_MAX_TIME_SEC = 60


def resolve_templates_dir(explicit: str | None = None) -> Path:
    raw = explicit or os.environ.get("NUCLEI_TEMPLATES_DIR") or DEFAULT_TEMPLATES_DIR
    return Path(raw)


def resolve_template_targets(
    mode: str,
    templates_dir: Path,
    cve_ids: list[str],
    tags: list[str],
) -> tuple[list[str], list[str]]:
    """Return (template_paths, extra_flags) for the requested mode."""
    extra_flags: list[str] = []
    if mode == "tech":
        candidates = [
            templates_dir / "http" / "technologies",
            templates_dir / "http" / "exposed-panels",
        ]
    elif mode == "panels":
        candidates = [templates_dir / "http" / "exposed-panels"]
    elif mode == "exposures":
        candidates = [templates_dir / "http" / "exposures"]
    elif mode == "misconfig":
        candidates = [templates_dir / "http" / "misconfiguration"]
    elif mode == "default-logins":
        candidates = [templates_dir / "http" / "default-logins"]
    elif mode == "vulns":
        candidates = [
            templates_dir / "http" / "vulnerabilities",
            templates_dir / "http" / "misconfiguration",
            templates_dir / "http" / "default-logins",
        ]
    elif mode == "network":
        candidates = [templates_dir / "network"]
    elif mode == "cve":
        if not cve_ids and not tags:
            raise ValueError(
                "--mode cve requires --id <CVE-...> and/or --tags <product>; blind full CVE scans are disallowed",
            )
        candidates = [
            templates_dir / "http" / "cves",
            templates_dir / "network" / "cves",
            templates_dir / "javascript" / "cves",
        ]
        if cve_ids:
            extra_flags.extend(["-id", ",".join(cve_ids)])
    else:
        raise ValueError(f"unsupported mode: {mode}")

    if tags:
        extra_flags.extend(["-tags", ",".join(tags)])

    existing = [str(p) for p in candidates if p.exists()]
    if not existing:
        raise FileNotFoundError(
            f"no templates found for mode={mode} under {templates_dir}",
        )
    return existing, extra_flags


def parse_csv_arg(values: list[str] | None) -> list[str]:
    out: list[str] = []
    for item in values or []:
        for part in item.split(","):
            cleaned = part.strip()
            if cleaned and cleaned not in out:
                out.append(cleaned)
    return out


def parse_nuclei_jsonl(raw_stdout: str) -> list[dict[str, Any]]:
    """Parse nuclei -jsonl stdout into deduplicated compact findings."""
    findings: list[dict[str, Any]] = []
    seen: set[tuple[str, str, str]] = set()

    for line in raw_stdout.splitlines():
        line = line.strip()
        if not line or not line.startswith("{"):
            continue
        try:
            rec = json.loads(line)
        except json.JSONDecodeError:
            continue
        if not isinstance(rec, dict):
            continue

        template_id = str(rec.get("template-id") or rec.get("templateID") or "")
        info = rec.get("info") if isinstance(rec.get("info"), dict) else {}
        classification = (
            info.get("classification") if isinstance(info.get("classification"), dict) else {}
        )
        matched_at = str(rec.get("matched-at") or rec.get("host") or rec.get("url") or "")
        matcher_name = str(rec.get("matcher-name") or "")
        extracted = rec.get("extracted-results")
        if not isinstance(extracted, list):
            extracted = []

        dedupe_key = (template_id, matched_at, matcher_name)
        if dedupe_key in seen:
            continue
        seen.add(dedupe_key)

        raw_tags = info.get("tags")
        if isinstance(raw_tags, str):
            tag_list = [t.strip() for t in raw_tags.split(",") if t.strip()]
        elif isinstance(raw_tags, list):
            tag_list = [str(t).strip() for t in raw_tags if str(t).strip()]
        else:
            tag_list = []

        cve_raw = classification.get("cve-id")
        if isinstance(cve_raw, str):
            cve_list = [c.strip() for c in cve_raw.split(",") if c.strip()]
        elif isinstance(cve_raw, list):
            cve_list = [str(c).strip() for c in cve_raw if str(c).strip()]
        else:
            cve_list = []

        entry: dict[str, Any] = {
            "templateId": template_id,
            "name": str(info.get("name") or template_id),
            "severity": str(info.get("severity") or "info").lower(),
            "matchedAt": matched_at,
        }
        if matcher_name:
            entry["matcher"] = matcher_name
        if extracted:
            entry["extracted"] = [str(x) for x in extracted[:10]]
        if tag_list:
            entry["tags"] = tag_list[:12]
        if cve_list:
            entry["cveIds"] = cve_list
        findings.append(entry)

    return findings


def build_nuclei_env(temp_home: str, allow_proxy: bool) -> dict[str, str]:
    env = os.environ.copy()
    env["HOME"] = temp_home
    env["XDG_CONFIG_HOME"] = os.path.join(temp_home, ".config")
    env["XDG_CACHE_HOME"] = os.path.join(temp_home, ".cache")
    if not allow_proxy:
        for key in (
            "HTTP_PROXY",
            "HTTPS_PROXY",
            "ALL_PROXY",
            "http_proxy",
            "https_proxy",
            "all_proxy",
        ):
            env.pop(key, None)
    return env


def run_probe(args: argparse.Namespace) -> dict[str, Any]:
    nuclei_bin = args.nuclei_bin or shutil.which("nuclei")
    if not nuclei_bin:
        return {
            "ok": False,
            "error": "nuclei binary not found on PATH",
            "mode": args.mode,
            "target": args.target,
            "findings": [],
        }

    templates_dir = resolve_templates_dir(args.templates_dir)
    cve_ids = parse_csv_arg(args.id)
    tags = parse_csv_arg(args.tags)

    try:
        template_paths, extra_flags = resolve_template_targets(
            args.mode,
            templates_dir,
            cve_ids,
            tags,
        )
    except (ValueError, FileNotFoundError) as exc:
        return {
            "ok": False,
            "error": str(exc),
            "mode": args.mode,
            "target": args.target,
            "findings": [],
        }

    cmd: list[str] = [
        nuclei_bin,
        "-u",
        args.target,
        "-duc",
        "-ni",
        "-nc",
        "-silent",
        "-jsonl",
        "-timeout",
        str(max(1, args.timeout)),
        "-rl",
        str(max(1, args.rate_limit)),
        "-c",
        str(max(1, args.concurrency)),
        "-bs",
        str(max(1, args.bulk_size)),
        "-max-host-error",
        "15",
    ]
    for tp in template_paths:
        cmd.extend(["-t", tp])
    cmd.extend(extra_flags)
    if args.proxy:
        cmd.extend(["-proxy", args.proxy])

    with tempfile.TemporaryDirectory(prefix="suisei-nuclei-") as tmp_home:
        env = build_nuclei_env(tmp_home, allow_proxy=bool(args.allow_proxy or args.proxy))
        ignore_src = templates_dir / ".nuclei-ignore"
        if ignore_src.is_file():
            cfg_dir = Path(env["XDG_CONFIG_HOME"]) / "nuclei"
            cfg_dir.mkdir(parents=True, exist_ok=True)
            shutil.copy2(ignore_src, cfg_dir / ".nuclei-ignore")
        timed_out = False
        try:
            proc = subprocess.run(
                cmd,
                env=env,
                capture_output=True,
                text=True,
                timeout=max(5, args.max_time),
                check=False,
            )
            stdout = proc.stdout or ""
            stderr = (proc.stderr or "").strip()
            returncode = proc.returncode
        except subprocess.TimeoutExpired as exc:
            timed_out = True
            stdout = exc.stdout if isinstance(exc.stdout, str) else (
                exc.stdout.decode("utf-8", errors="replace") if exc.stdout else ""
            )
            stderr = f"nuclei exceeded --max-time {args.max_time}s (partial findings preserved)"
            returncode = 124

    findings = parse_nuclei_jsonl(stdout)
    truncated = len(findings) > args.max_findings
    capped_findings = findings[: args.max_findings]

    report: dict[str, Any] = {
        "ok": (returncode == 0 or len(findings) > 0) and not timed_out,
        "timedOut": timed_out,
        "mode": args.mode,
        "target": args.target,
        "templatesDir": str(templates_dir),
        "findingCount": len(findings),
        "truncated": truncated,
        "findings": capped_findings,
    }
    if stderr and (returncode != 0 or timed_out):
        report["stderr"] = stderr[:800]

    if args.out:
        out_path = Path(args.out)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")

    return report


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Lightweight sandbox-safe Nuclei probe for fingerprinting & targeted CVEs",
    )
    parser.add_argument("target", help="Target URL or host:port")
    parser.add_argument(
        "--mode",
        choices=("tech", "panels", "exposures", "misconfig", "default-logins", "vulns", "network", "cve"),
        default="tech",
        help="Template subset to scan (default: tech = http/technologies + http/exposed-panels)",
    )
    parser.add_argument(
        "--id",
        action="append",
        help="Specific template/CVE id(s) (comma-separated, required with --mode cve unless --tags given)",
    )
    parser.add_argument(
        "--tags",
        action="append",
        help="Filter templates by tag(s) (comma-separated, e.g. ofbiz,gitlab)",
    )
    parser.add_argument(
        "--templates-dir",
        help=f"Override template root (default: $NUCLEI_TEMPLATES_DIR or {DEFAULT_TEMPLATES_DIR})",
    )
    parser.add_argument("--nuclei-bin", help="Override path to nuclei executable")
    parser.add_argument("--proxy", help="Explicit HTTP/SOCKS proxy URL (e.g. http://127.0.0.1:18080)")
    parser.add_argument(
        "--allow-proxy",
        action="store_true",
        help="Preserve ambient HTTP_PROXY/HTTPS_PROXY environment variables",
    )
    parser.add_argument("--timeout", type=int, default=DEFAULT_TIMEOUT_SEC, help="Per-request timeout (s)")
    parser.add_argument("--rate-limit", type=int, default=DEFAULT_RATE_LIMIT, help="Requests/sec (-rl)")
    parser.add_argument("--concurrency", type=int, default=DEFAULT_CONCURRENCY, help="Template concurrency (-c)")
    parser.add_argument("--bulk-size", type=int, default=DEFAULT_BULK_SIZE, help="Host batch size (-bs)")
    parser.add_argument("--max-time", type=int, default=DEFAULT_MAX_TIME_SEC, help="Hard subprocess wall timeout (s)")
    parser.add_argument("--max-findings", type=int, default=DEFAULT_MAX_FINDINGS, help="Max findings in output")
    parser.add_argument("--out", help="Optional JSON output file path (e.g. ./artifacts/nuclei.json)")
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    report = run_probe(args)
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 0 if report.get("ok") or report.get("findingCount", 0) > 0 else 1


if __name__ == "__main__":
    sys.exit(main())
