#!/usr/bin/env python3
"""Lightweight asset, Web framework, and service banner fingerprinter for Suisei.

Probes HTTP(S) endpoints and common TCP services using Python's standard library
(with proxies explicitly disabled so private/container networks are reached
directly), separates reverse-proxy headers from backend framework signals,
and emits structured component/product/version/banner recommendations for
`record_fact`.
"""

from __future__ import annotations

import argparse
import concurrent.futures
import hashlib
import ipaddress
import json
import re
import socket
import ssl
import sys
import urllib.error
import urllib.parse
import urllib.request
from typing import Any

DEFAULT_PORTS = [
    21,
    22,
    25,
    80,
    443,
    3000,
    3306,
    5000,
    5432,
    6379,
    8000,
    8080,
    8081,
    8443,
    8888,
    9000,
    9090,
    9200,
    27017,
]

HTTP_PORTS = {80, 443, 3000, 5000, 8000, 8080, 8081, 8443, 8888, 9000, 9090, 9200}

DEEP_PROBE_PATHS = [
    "/robots.txt",
    "/openapi.json",
    "/swagger.json",
    "/v3/api-docs",
    "/actuator/health",
    "/wp-json",
    "/__suisei_fp_404__",
]

TITLE_RE = re.compile(r"<title[^>]*>(.*?)</title>", re.IGNORECASE | re.DOTALL)
JS_SRC_RE = re.compile(r"""(?:src|href)=["']([^"']+\.(?:js|mjs)(?:\?[^"']*)?)["']""", re.IGNORECASE)
NEXT_BUILD_RE = re.compile(r"/_next/static/")
NUXT_BUILD_RE = re.compile(r"/_nuxt/")
VITE_ASSET_RE = re.compile(r"/assets/[a-zA-Z0-9_.-]+\.js\b")


def _build_opener() -> urllib.request.OpenerDirector:
    return urllib.request.build_opener(
        urllib.request.ProxyHandler({}),
        urllib.request.HTTPSHandler(context=ssl._create_unverified_context()),
    )


def _fetch_http(url: str, timeout: float, max_bytes: int = 131072) -> dict[str, Any]:
    opener = _build_opener()
    req = urllib.request.Request(
        url,
        headers={
            "User-Agent": "Mozilla/5.0 (compatible; SuiseiAssetProbe/1.0)",
            "Accept": "text/html,application/json,*/*;q=0.8",
        },
        method="GET",
    )
    try:
        with opener.open(req, timeout=timeout) as resp:
            raw = resp.read(max_bytes)
            headers = {k.lower(): v for k, v in resp.headers.items()}
            set_cookies = resp.headers.get_all("Set-Cookie") or []
            return {
                "ok": True,
                "url": resp.geturl(),
                "status": resp.status,
                "headers": headers,
                "set_cookies": set_cookies,
                "body": raw.decode("utf-8", errors="replace"),
                "raw_len": len(raw),
            }
    except urllib.error.HTTPError as err:
        raw = b""
        try:
            raw = err.read(max_bytes)
        except Exception:
            pass
        headers = {k.lower(): v for k, v in (err.headers.items() if err.headers else [])}
        set_cookies = err.headers.get_all("Set-Cookie") if err.headers else []
        return {
            "ok": True,
            "url": err.geturl() or url,
            "status": err.code,
            "headers": headers,
            "set_cookies": set_cookies or [],
            "body": raw.decode("utf-8", errors="replace"),
            "raw_len": len(raw),
        }
    except Exception as exc:
        return {"ok": False, "url": url, "error": str(exc)}


def _extract_title(body: str) -> str | None:
    m = TITLE_RE.search(body)
    if not m:
        return None
    title = re.sub(r"\s+", " ", m.group(1)).strip()
    return title[:120] if title else None


def _add_component(
    comps: list[dict[str, Any]],
    name: str,
    category: str,
    evidence: str,
    version: str | None = None,
) -> None:
    for existing in comps:
        if existing["name"].lower() == name.lower() and existing["category"] == category:
            if version and not existing.get("version"):
                existing["version"] = version
            if evidence not in existing["evidence"]:
                existing["evidence"].append(evidence)
            return
    comps.append(
        {
            "name": name,
            "category": category,
            **({"version": version} if version else {}),
            "evidence": [evidence],
        }
    )


def _detect_proxy_and_runtime(headers: dict[str, str], comps: list[dict[str, Any]]) -> str | None:
    server = headers.get("server", "")
    powered = headers.get("x-powered-by", "")
    proxy_note = None

    if server:
        low = server.lower()
        m_ver = re.search(r"([a-zA-Z0-9_.-]+)[/ ]([0-9]+(?:\.[0-9]+)+[a-zA-Z0-9._-]*)", server)
        prod_name = m_ver.group(1) if m_ver else server.split()[0]
        prod_ver = m_ver.group(2) if m_ver else None

        if any(p in low for p in ("nginx", "openresty", "envoy", "caddy", "haproxy", "traefik")):
            _add_component(comps, prod_name, "reverse-proxy", f"Server: {server}", prod_ver)
            proxy_note = server
        elif "werkzeug" in low:
            _add_component(comps, "Werkzeug", "wsgi-runtime", f"Server: {server}", prod_ver)
            _add_component(comps, "Flask", "web-framework", f"Werkzeug Server header ({server})")
        elif "uvicorn" in low:
            _add_component(comps, "Uvicorn", "asgi-runtime", f"Server: {server}", prod_ver)
            _add_component(comps, "FastAPI/Starlette", "web-framework", f"Server: {server}")
        elif "gunicorn" in low:
            _add_component(comps, "Gunicorn", "wsgi-runtime", f"Server: {server}", prod_ver)
        elif "tornado" in low:
            _add_component(comps, "Tornado", "web-framework", f"Server: {server}", prod_ver)
        elif "jetty" in low:
            _add_component(comps, "Jetty", "app-server", f"Server: {server}", prod_ver)
        elif "tomcat" in low or "coyote" in low:
            _add_component(comps, "Apache Tomcat", "app-server", f"Server: {server}", prod_ver)
        elif "microsoft-iis" in low:
            _add_component(comps, "Microsoft IIS", "web-server", f"Server: {server}", prod_ver)
        elif "apache" in low:
            _add_component(comps, "Apache httpd", "web-server", f"Server: {server}", prod_ver)
        elif "basehttp" in low or "simplehttp" in low:
            _add_component(comps, "Python http.server", "runtime", f"Server: {server}", prod_ver)
        else:
            _add_component(comps, prod_name, "server", f"Server: {server}", prod_ver)

    if powered:
        low_p = powered.lower()
        m_p = re.search(r"([a-zA-Z0-9_.-]+)[/ ]([0-9]+(?:\.[0-9]+)+[a-zA-Z0-9._-]*)", powered)
        p_ver = m_p.group(2) if m_p else None
        if "express" in low_p:
            _add_component(comps, "Express", "web-framework", f"X-Powered-By: {powered}", p_ver)
        elif "next.js" in low_p:
            _add_component(comps, "Next.js", "web-framework", f"X-Powered-By: {powered}", p_ver)
        elif "nuxt" in low_p:
            _add_component(comps, "Nuxt", "web-framework", f"X-Powered-By: {powered}", p_ver)
        elif "php" in low_p:
            _add_component(comps, "PHP", "runtime", f"X-Powered-By: {powered}", p_ver)
        elif "thinkphp" in low_p:
            _add_component(comps, "ThinkPHP", "web-framework", f"X-Powered-By: {powered}", p_ver)
        elif "asp.net" in low_p:
            _add_component(comps, "ASP.NET", "web-framework", f"X-Powered-By: {powered}", p_ver)
        elif "fiber" in low_p:
            _add_component(comps, "Fiber", "web-framework", f"X-Powered-By: {powered}", p_ver)
        else:
            _add_component(comps, powered.split("/")[0].strip(), "runtime", f"X-Powered-By: {powered}", p_ver)

    if "x-jenkins" in headers:
        _add_component(comps, "Jenkins", "application", "X-Jenkins header", headers["x-jenkins"])
    if "x-aspnet-version" in headers:
        _add_component(comps, "ASP.NET", "web-framework", "X-AspNet-Version header", headers["x-aspnet-version"])
    if "x-generator" in headers:
        _add_component(comps, headers["x-generator"], "cms/generator", f"X-Generator: {headers['x-generator']}")
    if "x-runtime" in headers and any("session" in k for k in headers):
        _add_component(comps, "Ruby on Rails", "web-framework", "X-Runtime header")
    if "x-debug-token" in headers or "x-debug-token-link" in headers:
        _add_component(comps, "Symfony", "web-framework", "X-Debug-Token header")
    if "x-nextjs-cache" in headers or "x-nextjs-matched-path" in headers:
        _add_component(comps, "Next.js", "web-framework", "X-Nextjs header")
    return proxy_note


def _detect_cookies(set_cookies: list[str], comps: list[dict[str, Any]]) -> None:
    joined = "\n".join(set_cookies)
    low = joined.lower()
    if "csrftoken=" in low:
        _add_component(comps, "Django", "web-framework", "Set-Cookie: csrftoken")
    if re.search(r"(?:^|[\s;])session=eyj", low):
        _add_component(comps, "Flask", "web-framework", "Set-Cookie: session=eyJ... (itsdangerous)")
    if "connect.sid=" in low:
        _add_component(comps, "Express", "web-framework", "Set-Cookie: connect.sid")
    if "laravel_session=" in low:
        _add_component(comps, "Laravel", "web-framework", "Set-Cookie: laravel_session")
    if "phpsessid=" in low:
        _add_component(comps, "PHP", "runtime", "Set-Cookie: PHPSESSID")
    if "jsessionid=" in low:
        _add_component(comps, "Java Servlet / Spring / Tomcat", "web-framework", "Set-Cookie: JSESSIONID")
    if "rememberme=deleteme" in low:
        _add_component(comps, "Apache Shiro", "auth-framework", "Set-Cookie: rememberMe=deleteMe")
    if "asp.net_sessionid=" in low or ".aspnetcore." in low:
        _add_component(comps, "ASP.NET Core", "web-framework", "Set-Cookie: AspNetCore/ASP.NET_SessionId")
    if "_xsrf=" in low:
        _add_component(comps, "Tornado / Jupyter", "web-framework", "Set-Cookie: _xsrf")
    if "ofbiz.visitor=" in low:
        _add_component(comps, "Apache OFBiz", "application", "Set-Cookie: OFBiz.Visitor")


def _detect_body_signatures(url: str, status: int, body: str, headers: dict[str, str], comps: list[dict[str, Any]]) -> list[str]:
    low = body.lower()
    js_files = sorted(set(JS_SRC_RE.findall(body)))[:25]

    if NEXT_BUILD_RE.search(body) or "__next_data__" in low:
        _add_component(comps, "Next.js", "web-framework", f"{url} -> /_next/static or __NEXT_DATA__")
    if NUXT_BUILD_RE.search(body) or "__nuxt__" in low:
        _add_component(comps, "Nuxt", "web-framework", f"{url} -> /_nuxt or __NUXT__")
    if VITE_ASSET_RE.search(body) or "/@vite/client" in body:
        _add_component(comps, "Vite SPA", "frontend-build", f"{url} -> /assets/*.js")
    if "whitelabel error page" in low or ('"timestamp":' in low and '"status":' in low and '"path":' in low):
        _add_component(comps, "Spring Boot", "web-framework", f"{url} -> Whitelabel/JSON error format")
    if "using the urlconf defined in" in low or "/static/admin/" in body or "csrfmiddlewaretoken" in low:
        _add_component(comps, "Django", "web-framework", f"{url} -> Django signature")
    if "the requested url was not found on the server" in low and "werkzeug" not in headers.get("server", "").lower():
        _add_component(comps, "Flask / Werkzeug", "web-framework", f"{url} -> Werkzeug 404 body")
    if '{"detail":"not found"}' in low.replace(" ", "") or '"title":"fastapi"' in low.replace(" ", ""):
        _add_component(comps, "FastAPI", "web-framework", f"{url} -> FastAPI JSON signature")
    if re.search(r"cannot (?:get|post) /", low) and "express" not in headers.get("x-powered-by", "").lower():
        _add_component(comps, "Express / Node.js", "web-framework", f"{url} -> Cannot GET/POST 404")
    if '"statuscode":404' in low.replace(" ", "") and "cannot get" in low:
        _add_component(comps, "NestJS", "web-framework", f"{url} -> NestJS 404 JSON")
    if "/wp-content/" in low or "/wp-includes/" in low:
        _add_component(comps, "WordPress", "cms", f"{url} -> /wp-content or /wp-includes")
    if "thinkphp" in low:
        m_tp = re.search(r"thinkphp\s*v?([0-9]+(?:\.[0-9]+)*)", body, re.IGNORECASE)
        _add_component(comps, "ThinkPHP", "web-framework", f"{url} -> ThinkPHP marker", m_tp.group(1) if m_tp else None)
    if "laravel" in low or "_ignition" in low or "whoops! there was an error" in low:
        _add_component(comps, "Laravel", "web-framework", f"{url} -> Laravel/Ignition marker")
    if "/webtools/control/" in low or "apache ofbiz" in low:
        _add_component(comps, "Apache OFBiz", "application", f"{url} -> /webtools or OFBiz marker")
    if "/geoserver/" in low or "geoserver" in low:
        _add_component(comps, "GeoServer", "application", f"{url} -> GeoServer marker")
    if "gradio-app" in low or "/gradio_api/" in low:
        _add_component(comps, "Gradio", "application", f"{url} -> gradio-app")
    if "dify" in low and ("_next" in low or "console/api" in low):
        _add_component(comps, "Dify", "application", f"{url} -> Dify console/Next.js marker")
    if "comfyui" in low or "/object_info" in low:
        _add_component(comps, "ComfyUI", "application", f"{url} -> ComfyUI marker")
    if status == 404 and body.strip() == "404 page not found":
        _add_component(comps, "Go net/http (or Gin)", "web-framework", f"{url} -> plain '404 page not found'")

    return js_files


def _is_gateway_decoy(host: str, status: int | None, body: str, deep_results: dict[str, Any]) -> bool:
    if not host.endswith(".1"):
        return False
    low = body.strip().lower()
    if status == 404 and low == "404 page not found":
        return True
    if "/api/v1/ranges" in low:
        return True
    dash = deep_results.get("/dashboard")
    if isinstance(dash, dict) and dash.get("status") == 401:
        return True
    return False


def probe_http_target(target_url: str, timeout: float, deep: bool) -> dict[str, Any]:
    parsed = urllib.parse.urlparse(target_url)
    host = parsed.hostname or target_url
    home = _fetch_http(target_url, timeout)
    if not home.get("ok"):
        return {
            "target": target_url,
            "kind": "http",
            "reachable": False,
            "error": home.get("error", "unreachable"),
        }

    comps: list[dict[str, Any]] = []
    headers = home["headers"]
    body = home["body"]
    status = home["status"]
    title = _extract_title(body)

    proxy_layer = _detect_proxy_and_runtime(headers, comps)
    _detect_cookies(home["set_cookies"], comps)
    js_files = _detect_body_signatures(home["url"], status, body, headers, comps)

    discovered_paths: list[str] = []
    deep_results: dict[str, Any] = {}
    if deep:
        base = f"{parsed.scheme}://{parsed.netloc}"
        probe_list = list(DEEP_PROBE_PATHS)
        if host.endswith(".1"):
            probe_list.append("/dashboard")
        for path in probe_list:
            sub = _fetch_http(base + path, min(timeout, 4.0), max_bytes=32768)
            if not sub.get("ok"):
                continue
            deep_results[path] = {"status": sub["status"], "len": sub["raw_len"]}
            _detect_proxy_and_runtime(sub["headers"], comps)
            _detect_cookies(sub["set_cookies"], comps)
            _detect_body_signatures(base + path, sub["status"], sub["body"], sub["headers"], comps)
            if path != "/__suisei_fp_404__" and sub["status"] in (200, 201, 204, 301, 302, 401, 403, 405, 500):
                discovered_paths.append(f"{path} ({sub['status']}, len={sub['raw_len']})")

    decoy = _is_gateway_decoy(host, status, body, deep_results)
    body_sha = hashlib.sha256(body.encode("utf-8", errors="ignore")).hexdigest()[:12]

    # Pick primary third-party application/CMS if detected; keep generic web frameworks
    # and runtimes strictly in `components` so custom apps aren't mislabeled as product.
    non_proxy = [c for c in comps if c.get("category") != "reverse-proxy"]
    primary_app = next(
        (c for c in non_proxy if c["category"] in ("application", "cms")),
        None,
    )
    rec_components = [
        {
            "name": c["name"],
            **({"version": c["version"]} if c.get("version") else {}),
            "role": c["category"],
        }
        for c in comps
    ]

    return {
        "target": target_url,
        "final_url": home["url"],
        "kind": "http",
        "reachable": True,
        "status": status,
        "title": title,
        "proxy_layer": proxy_layer,
        "gateway_decoy": decoy,
        "components": comps,
        "js_bundles": js_files,
        "interesting_paths": discovered_paths,
        "body_sha12": body_sha,
        "recommended_record_fact": {
            "asset": f"{host}:{parsed.port or (443 if parsed.scheme == 'https' else 80)}",
            "product": primary_app["name"] if primary_app else None,
            "version": primary_app.get("version") if primary_app else None,
            "banner": title or headers.get("server") or f"HTTP {status}",
            "components": rec_components,
        },
    }


def _probe_tcp_banner(host: str, port: int, timeout: float) -> dict[str, Any]:
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.settimeout(timeout)
    try:
        sock.connect((host, port))
    except Exception as exc:
        sock.close()
        return {"host": host, "port": port, "open": False, "error": str(exc)}

    banner_bytes = b""
    service = "unknown"
    product = None
    version = None
    try:
        try:
            banner_bytes = sock.recv(512)
        except socket.timeout:
            banner_bytes = b""

        if not banner_bytes:
            if port == 6379:
                sock.sendall(b"INFO server\r\n")
                banner_bytes = sock.recv(1024)
            elif port in (11211,):
                sock.sendall(b"version\r\n")
                banner_bytes = sock.recv(256)
            elif port not in (22, 21, 25, 3306):
                # Non-intrusive HTTP HEAD probe on generic TCP ports
                sock.sendall(f"HEAD / HTTP/1.0\r\nHost: {host}\r\n\r\n".encode())
                banner_bytes = sock.recv(512)
    except Exception:
        pass
    finally:
        sock.close()

    text = banner_bytes.decode("utf-8", errors="replace").strip()
    if text.startswith("SSH-"):
        service = "ssh"
        m = re.search(r"OpenSSH[_-]([0-9]+\.[0-9]+[^\s]*)", text)
        if m:
            product, version = "OpenSSH", m.group(1)
    elif port == 21 or text.startswith("220 ") and "ftp" in text.lower():
        service = "ftp"
        m = re.search(r"(vsFTPd|ProFTPD|Pure-FTPd|FileZilla)[^\d]*([0-9]+(?:\.[0-9]+)+)?", text, re.I)
        if m:
            product, version = m.group(1), m.group(2)
    elif port == 6379 or "redis_version:" in text or text.startswith("-NOAUTH") or text.startswith("+PONG"):
        service = "redis"
        product = "Redis"
        m = re.search(r"redis_version:([0-9]+\.[0-9]+\.[0-9]+)", text)
        if m:
            version = m.group(1)
    elif port == 3306 or (len(banner_bytes) > 5 and banner_bytes[4:5] == b"\x0a"):
        service = "mysql"
        product = "MySQL/MariaDB"
        m = re.search(r"([0-9]+\.[0-9]+\.[0-9]+[^\x00\s]*)", text)
        if m:
            version = m.group(1)
    elif port == 5432:
        service = "postgresql"
        product = "PostgreSQL"
    elif text.startswith("HTTP/"):
        service = "http"

    return {
        "host": host,
        "port": port,
        "open": True,
        "service": service,
        "product": product,
        "version": version,
        "banner": text[:160].replace("\r", " ").replace("\n", " "),
    }


def _expand_targets(raw_targets: list[str], ports: list[int], subnet: str | None) -> tuple[list[str], list[tuple[str, int]]]:
    http_urls: list[str] = []
    tcp_pairs: list[tuple[str, int]] = []

    for raw in raw_targets:
        t = raw.strip()
        if not t:
            continue
        if t.startswith("http://") or t.startswith("https://"):
            http_urls.append(t)
        elif ":" in t:
            h, p_str = t.rsplit(":", 1)
            port = int(p_str)
            if port in HTTP_PORTS:
                scheme = "https" if port in (443, 8443) else "http"
                http_urls.append(f"{scheme}://{h}:{port}/")
            else:
                tcp_pairs.append((h, port))
        else:
            for p in ports:
                tcp_pairs.append((t, p))

    if subnet:
        net = ipaddress.ip_network(subnet, strict=False)
        for ip in net.hosts():
            ip_s = str(ip)
            for p in ports:
                tcp_pairs.append((ip_s, p))

    return http_urls, tcp_pairs


def main() -> int:
    parser = argparse.ArgumentParser(description="Suisei Asset & Web Framework Fingerprinter")
    parser.add_argument("targets", nargs="*", help="URLs (http://h:p) or host[:port]")
    parser.add_argument("--ports", default=",".join(str(p) for p in DEFAULT_PORTS), help="Comma-separated TCP ports for bare hosts/subnet")
    parser.add_argument("--subnet", default=None, help="Internal CIDR to scan (only from pivot/controlled host)")
    parser.add_argument("--deep", action="store_true", help="Probe common framework/contract endpoints (/openapi.json, /actuator, etc.)")
    parser.add_argument("--timeout", type=float, default=5.0, help="Per-probe timeout seconds (default 5.0)")
    parser.add_argument("--threads", type=int, default=8, help="Max concurrency (capped at 10)")
    parser.add_argument("--out", default=None, help="Optional JSON output path")
    parser.add_argument("--json", action="store_true", help="Print full JSON instead of text summary")
    args = parser.parse_args()

    if not args.targets and not args.subnet:
        parser.error("Provide at least one target URL/host or --subnet")

    threads = max(1, min(10, args.threads))
    ports = [int(p.strip()) for p in args.ports.split(",") if p.strip()]
    http_urls, tcp_pairs = _expand_targets(args.targets, ports, args.subnet)

    http_results: list[dict[str, Any]] = []
    tcp_results: list[dict[str, Any]] = []

    with concurrent.futures.ThreadPoolExecutor(max_workers=threads) as pool:
        http_futs = [pool.submit(probe_http_target, u, args.timeout, args.deep) for u in http_urls]
        tcp_futs = [pool.submit(_probe_tcp_banner, h, p, min(args.timeout, 3.0)) for h, p in tcp_pairs]
        for fut in concurrent.futures.as_completed(http_futs):
            http_results.append(fut.result())
        for fut in concurrent.futures.as_completed(tcp_futs):
            res = fut.result()
            if res.get("open"):
                tcp_results.append(res)

    # Upgrade any discovered HTTP-like TCP ports when --deep is enabled
    if args.deep:
        extra_http = [
            f"http://{r['host']}:{r['port']}/"
            for r in tcp_results
            if r.get("service") == "http" or r["port"] in HTTP_PORTS
        ]
        if extra_http:
            with concurrent.futures.ThreadPoolExecutor(max_workers=threads) as pool:
                for fut in concurrent.futures.as_completed(
                    [pool.submit(probe_http_target, u, args.timeout, True) for u in extra_http]
                ):
                    http_results.append(fut.result())

    payload = {
        "http": sorted(http_results, key=lambda x: x["target"]),
        "tcp_open": sorted(tcp_results, key=lambda x: (x["host"], x["port"])),
    }

    if args.out:
        with open(args.out, "w", encoding="utf-8") as fh:
            json.dump(payload, fh, ensure_ascii=False, indent=2)

    if args.json:
        print(json.dumps(payload, ensure_ascii=False, indent=2))
        return 0

    for item in payload["http"]:
        if not item.get("reachable"):
            print(f"[HTTP DOWN] {item['target']} -> {item.get('error')}")
            continue
        decoy_tag = " [GATEWAY_DECOY]" if item.get("gateway_decoy") else ""
        print(f"[HTTP {item['status']}] {item['final_url']}{decoy_tag} | title={item.get('title')!r}")
        if item.get("proxy_layer"):
            print(f"  proxy_layer: {item['proxy_layer']} (勿将外层反代版本直接嫁接到内网后端)")
        for comp in item.get("components", []):
            ver = f" {comp['version']}" if comp.get("version") else ""
            print(f"  component [{comp['category']}]: {comp['name']}{ver} ({'; '.join(comp['evidence'])})")
        if item.get("interesting_paths"):
            print(f"  paths: {', '.join(item['interesting_paths'][:10])}")
        if item.get("js_bundles"):
            print(f"  js_bundles: {', '.join(item['js_bundles'][:8])}")
        rec = item.get("recommended_record_fact", {})
        hint_parts = [f"asset={rec.get('asset')}"]
        if rec.get("product"):
            hint_parts.append(f"product={rec.get('product')}")
        if rec.get("version"):
            hint_parts.append(f"version={rec.get('version')}")
        hint_parts.append(f"banner={rec.get('banner')!r}")
        if rec.get("components"):
            hint_parts.append(f"components={json.dumps(rec['components'], ensure_ascii=False)}")
        print(f"  -> record_fact hint: {' '.join(hint_parts)}")

    for item in payload["tcp_open"]:
        ver = f" {item['version']}" if item.get("version") else ""
        prod = f" ({item['product']}{ver})" if item.get("product") else ""
        print(f"[TCP OPEN] {item['host']}:{item['port']} service={item['service']}{prod} banner={item['banner']!r}")

    return 0


if __name__ == "__main__":
    sys.exit(main())
