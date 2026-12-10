---
name: asset-discovery
description: Asset discovery and component fingerprinting — port/service probing, Web framework identification, reverse-proxy isolation, decoy filtering, structured `asset`/`product`/`version`/`banner` facts for `vollection` CVE lookup.
---

# Asset Discovery & Fingerprinting

Probing an entry point or internal target in one pass: liveness → component/framework fingerprint → reverse-proxy isolation and decoy filtering → route discovery → structured facts. Recording "port 80 open" and stopping loses the framework fingerprint; sweeping the host gateway wastes rounds.

- `scripts/asset_fingerprint.py` — proxy-free HTTP/TCP fingerprinting and framework detection (`--deep`, `--subnet`, `--json`).
- `scripts/nuclei_probe.py` — sandbox-safe Nuclei wrapper over the full `/usr/share/nuclei-templates`, updates and OAST disabled, direct connection, rate-limited. Modes: `tech` / `panels` / `exposures` / `vulns` / `misconfig` / `default-logins` / `network` / `cve`.
- `references/fingerprints.md` — framework/CMS/database fingerprint tables (Flask/Django/FastAPI/Next.js/Nuxt/Express/NestJS/Spring/Laravel/ThinkPHP/Rails/ASP.NET/Go) and the multi-hop reverse-proxy decomposition rules.

## 1. Boundaries

1. **No proxy on private ranges** — for `10.x`, `172.16-31.x`, `192.168.x` disable env proxies (`curl --noproxy '*'`, `requests` with `trust_env=False`; `asset_fingerprint.py` already does).
2. **Scope and concurrency** — never scan the `/24` neighbours of the entry point from the attacker side (sibling targets). Only sweep a target `/24` from inside a container you already control. Concurrency ≤ 10 (≤ 2 when relaying through a pivot), always with a timeout (`--max-time 8`).
3. **Skip `.1` gateway decoys** — `172.x.0.1` / `10.x.0.1` answering with a host-gateway 404 or admin-plane 401 is platform infrastructure, not the target. Move on to `.2+`.
4. **Container restart / IP drift** — a located service suddenly returning `Connection refused`, or an IP now serving something entirely different, means restart or IP reuse. Re-sweep the `/24` and relocate by fingerprint instead of digging into the new surface.
5. **Outer gateway 403/429 isolation** — an outer `nginx`/`envoy` rate limit is recorded as `blocked/edge` or `infra/rate-limit`, never as `negative/*`.

## 2. Fingerprint

```bash
python3 /opt/suisei-skills/asset-discovery/scripts/asset_fingerprint.py "http://TARGET:PORT/" --deep --out ./artifacts/asset_fp.json
```

One call covers: home page status, `<title>`, `Server` / `X-Powered-By` / `X-*` / `Set-Cookie`; probes for `/robots.txt`, `/openapi.json`, `/swagger.json`, `/v3/api-docs`, `/actuator/health`, `/wp-json`, plus a forced framework 404 (`/__suisei_fp_404__`); and it separates the **outer proxy** (`nginx`/`envoy`/`caddy`) from the **backend framework/runtime** (Next.js, FastAPI, Flask/Werkzeug, Django, Express, Spring Boot, Laravel, ThinkPHP, OFBiz, GeoServer, …), emitting a `js_bundles` list.

When an `asset_fingerprint.py` signal is ambiguous, work through the tables in `references/fingerprints.md` §1–§2 — including multi-hop proxy cases where two fingerprints must be decomposed rather than averaged.

If the target ships a frontend bundle (`/assets/*.js`, `/_next/static/*.js`), extract hardcoded routes and internal endpoints immediately with `rg -o`.

Supplement with Nuclei when the specific product/version is still unknown, or to sweep common admin panels and exposure:

```bash
python3 .../nuclei_probe.py "http://TARGET:PORT/" --mode tech      --out ./artifacts/nuclei_tech.json
python3 .../nuclei_probe.py "http://TARGET:PORT/" --mode exposures --out ./artifacts/nuclei_exp.json
python3 .../nuclei_probe.py "http://TARGET:PORT/" --mode cve --tags PRODUCT --out ./artifacts/nuclei_cve.json
```

Never run `--mode cve` against the whole template set without `--id`/`--tags` — only against an identified product or a specific CVE. Through a pivot add `--proxy http://127.0.0.1:18080 --rate-limit 2 --concurrency 2`.

## 3. Internal discovery and non-HTTP banners

Only from a controlled container or pivot:

```bash
python3 .../asset_fingerprint.py --subnet 172.20.0.0/24 --threads 8 --deep --out ./artifacts/internal_assets.json
nmap -sT -Pn --top-ports 1000 --max-retries 2 172.20.0.3 -oN ./artifacts/nmap_host.txt
```

For non-HTTP ports (`21/22/3306/5432/6379/9200`) capture the exact version banner (`OpenSSH_8.9p1`, `Redis 7.0.15`) and auth state; do not fold them into an HTTP fingerprint.

## 4. Follow-on routing

- Hidden Web routes and two-segment REST APIs (`/entry/flag`) → `ffuf -ac` with `-mode clusterbomb` and a 405 `POST` re-check. Do not hand-write a directory brute-forcer.
- A file-read primitive with no directory listing → `read` the `config-path-fuzz` skill and use `config_path_gen.py`.
- Product/plugin/version identified → query `vollection`. For nested stacks query both layers (`dify` + `next.js`, `gradio`), using the short core name rather than a slash-joined runtime string. Generic frameworks/runtimes (`fastapi`, `starlette`, `gunicorn`, `flask`, `uvicorn`, `apache httpd`, `nginx`) with no precise version are not worth querying; placeholder versions (`0.1.0`, `9.5 (Alpha)`) are ignored.

## 5. Record (`record_fact`)

Always fill `asset`, `product` when the primary app is known, `version` when known, `components` for the layered stack, and `banner`.

- HTTP: `banner` prefers the home page `<title>` (fall back to `Server` or a feature summary; never a `403 Forbidden` / `404 Not Found` / `429 Too Many Requests` interception page). `product` holds only third-party software, CMS or middleware that runs as its own application identity — not generic frameworks (`Flask`/`Werkzeug`/`Gunicorn`/`Express`/`Django`/`Spring`), not a versionless outer `nginx`, not a site name invented from the page (`XYZ portal`), and not a backend database reached via SQLi (`PostgreSQL`/`MySQL`) attributed to the `:80`/`:443` asset. Everything layered goes into `components`, e.g. `{"name":"Flask","role":"web-framework"}`, `{"name":"Gunicorn","role":"wsgi-runtime"}`, `{"name":"nginx","role":"reverse-proxy"}`, `{"name":"PostgreSQL","role":"database"}`.
- Non-HTTP: `banner` is the raw service response (`SSH-2.0-OpenSSH_8.9p1`), `product` the real daemon (`OpenSSH`, `Redis`, `PostgreSQL`).
- Paths: service/framework fingerprint → `recon/fingerprint` or `recon/host-<name>`; discovered routes/API docs → `recon/routes`; excluded gateway/closed-range → `negative/recon/ports`, outer 403/429 → `blocked/edge`.
