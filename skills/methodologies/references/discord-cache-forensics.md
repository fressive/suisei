# Discord Desktop Cache Forensics (Chromium Disk Cache)

## Scope and preconditions

- **Target artifact:** Discord Desktop (Electron) Chromium disk cache, containing `index`, `data_#`, and `f_######` files.
- **Required access:** Read access to the live user profile, or an acquired copy of the whole Discord cache directory. Parsing `f_*` bodies and carving media requires local execution against the copy.
- **Backend confirmation:** The `index` + `data_#` + `f_######` layout indicates Chromium's **blockfile** disk-cache backend. Do not report "Simple Cache" artifacts without confirming the backend — Chromium ships distinct cache implementations.
- **Path caveat:** Electron allows an app to override the `sessionData` directory. Confirm the actual profile path during acquisition rather than assuming the default.
- **Integrity caveat:** Chromium may evict or recreate cache files at any time. Deleting a message/channel/server on the server side does not destroy already-cached local bytes, but surviving artifacts are opportunistic evidence, not proof of exfiltration.

## Cache locations

| OS | Default path |
|---|---|
| Windows | `%AppData%\discord\Cache\Cache_Data` |
| macOS | `~/Library/Application Support/discord/Cache/Cache_Data` |
| Linux | `~/.config/discord/Cache/Cache_Data` |

| Structure | Role |
|---|---|
| `index` | Blockfile cache index; locates entries |
| `data_#` | Fixed-size block files; hold cache metadata, HTTP headers, response data |
| `f_######` | Standalone data streams for payloads larger than the block-file limit; stored without block-file headers |

Sibling caches worth collecting in the same acquisition: `Code Cache`, `GPUCache`.

## Acquisition

- **When to use:** Before eviction, cache recreation, or remote wipe — the cache is volatile.

```bash
# Linux/macOS: copy the entire cache tree, preserving timestamps
cp -a ~/.config/discord/Cache ~/case/discord-cache

# Windows PowerShell: copy cache plus siblings
Copy-Item "$env:AppData\discord\Cache" -Destination "C:\IR\discord-cache" -Recurse
```

- **When to use:** To fix an acquisition timeline and detect gaps.

```bash
# Linux/macOS: modification times of all cache files
find ~/case/discord-cache -type f -printf '%TY-%Tm-%Td %TH:%TM:%TS %p\n' | sort

# Windows PowerShell: sorted by LastWriteTime
Get-ChildItem "$env:AppData\discord\Cache\Cache_Data" -File -Recurse | Sort-Object LastWriteTime | Select-Object LastWriteTime, FullName
```

- Treat mtime as a rough local-write signal only. It must be correlated with user/attacker activity windows and independent telemetry (EDR, DNS, proxy, firewall).

## Manual triage: high-signal artifact search

- **When to use:** First pass over an unparsed cache directory to establish scope before any tooling.

```bash
# Webhook endpoints
strings -a Cache_Data/* | grep -i "https://discord.com/api/webhooks/"

# Attachment / CDN URLs
strings -a Cache_Data/* | grep -Ei "https://(cdn|media).discordapp.com/attachments/"

# Discord API calls
strings -a Cache_Data/* | grep -Ei "https://discord(app)?.com/api/v[0-9]+/"
```

```powershell
# Windows: webhook endpoints
findstr /S /I /C:"https://discord.com/api/webhooks/" "%AppData%\discord\Cache\Cache_Data*"
```

- These are triage filters, not exhaustive indicators. They mirror the patterns used by public cache parsers.

| Artifact class | Where it typically surfaces | Value |
|---|---|---|
| Webhook URL | `f_*` / `data_*` response bodies | Treat as a live credential |
| CDN attachment URL | `f_*` bodies | Recovered filename/attachment metadata |
| API call URL | `f_*` / `data_*` bodies | Endpoint + resource ID |
| Media bytes | `f_*` body after header split | Attachments, images, GIFs, video |
| SHA-256 of media | Computed from recovered bytes | Set/dataset comparison |

## Recoverable content

- Attachments and thumbnails referenced by Discord CDN URLs.
- Images, GIFs, video (`.jpg`, `.png`, `.gif`, `.webp`, `.mp4`, `.webm`).
- Webhook endpoints of the form `https://discord.com/api/webhooks/...`.
- Discord API calls of the form `https://discord.com/api/vX/...`.
- SHA-256 hashes of recovered media for correlation with known-bad or exfiltration datasets.

## Parsing f_* entries (HTTP body + headers)

- **When to use:** When a recovered `f_######` file appears to hold an HTTP response and you need the original URL, media type, and body.
- **Precondition:** `f_*` files are separate data streams and are **not** guaranteed to begin with a complete HTTP response. Only proceed if serialized headers followed by `\r\n\r\n` are present.
- **Actions:**
  1. Split at the **first** `\r\n\r\n` delimiter.
  2. Read `Content-Type` to infer media type.
  3. Read `Content-Location` or `X-Original-URL` for the original remote URL.
  4. Read `Content-Encoding` — expect `gzip`, `deflate`, or `br` (Brotli).
  5. Decompress the body according to `Content-Encoding`.
  6. If `Content-Type` is missing, fall back to magic-byte sniffing (heuristic only).

## Automated parsing: Discord Forensic Suite

- **When to use:** You need repeatable extraction, media carving, reporting, and a chronological timeline across a large cache tree.
- **Function:** Recursively scans the cache folder; extracts webhook/API/attachment URLs; parses `f_*` bodies; optionally carves media; emits HTML and CSV reports plus an optional chronological timeline with SHA-256 hashes.

```powershell
# Acquire a copy of the cache for offline parsing, then run on Windows:
python discord_forensic_suite_cli `
--cache "$env:APPDATA\discord\Cache\Cache_Data" `
--outdir "C:\IR\discord-cache" `
--output discord_cache_report `
--format both `
--timeline `
--extra `
--carve `
--verbose
```

| Option | Effect |
|---|---|
| `--cache` | Path to the Discord `Cache_Data` directory |
| `--format html\|csv\|both` | Report format(s) |
| `--timeline` | Emit ordered CSV timeline (by modified time) |
| `--extra` | Also scan sibling `Code Cache` and `GPUCache` |
| `--carve` | Carve media from raw cache bytes using recognized media signatures (images/video) |
| `--verbose` | Verbose progress output |

| Output | Content |
|---|---|
| `.html` | Report |
| `.csv` | Report (machine-readable) |
| `_timeline.csv` | Chronological timeline by modified time |
| `_media/` | Extracted or carved media files |

## Hashing recovered media

- **When to use:** After extraction/carving, to compare against known-bad samples or exfiltration datasets.

```bash
# Hash all carved media
sha256sum ~/case/discord-cache/_media/* 2>/dev/null | sort -k2

# Or from the timeline CSV, if it carries a hash column
cut -d, -f1-6 ~/case/discord-cache/discord_cache_report_timeline.csv
```

## Webhook handling

- **When to use:** Whenever a webhook URL is recovered from cache.

| Do | Do not |
|---|---|
| Preserve the URL verbatim as evidence | Invoke it to test liveness |
| Treat it as a credential: restrict access, log it, hand to the credential owner | Post test messages or probe it from the analysis host |
| Coordinate revocation/rotation with the target owner | Include it in outbound scanning from production systems |
| Use network telemetry (proxy/DNS/EDR) to retro-hunt for prior use | Reuse it in any report or ticket beyond the minimum needed |

## Reporting

| Field | Content |
|---|---|
| Cache path acquired | Actual `sessionData` path confirmed, not the assumed default |
| Acquisition time | UTC, with tool/version and hash of the acquired image |
| Backend | Blockfile vs. Simple, with the basis for the determination |
| Recovered artifacts | Counts by class: webhooks, API URLs, attachments, media |
| Media hashes | SHA-256 per recovered file |
| Timeline | mtime-ordered, explicitly labelled as filesystem mtime, not server-side event time |
| Confidence caveats | Eviction/recreation possible; cache presence does not prove exfiltration |
| Credential handling | Recovered webhook URLs redacted in the report; referenced by hash/ID only |

## Pitfalls

- Do not claim a deleted message "was sent" or "was exfiltrated" solely because bytes exist in cache.
- Do not assume `f_*` begins with an HTTP header block; verify the `\r\n\r\n` delimiter first.
- Do not rely on mtime as an event timestamp — it records local write, not Discord-side creation or send time.
- Do not skip `Code Cache` / `GPUCache`; they may hold additional URL and response fragments.
- Do not parse the live cache while Discord is running if you need a consistent snapshot; prefer the acquired copy.
- Do not delete or modify the acquired copy; work read-only and hash before and after.
