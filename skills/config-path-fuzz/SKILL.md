---
name: config-path-fuzz
description: Locating local configuration and credential files when directory listing is unavailable — `/proc` runtime anchors, existence-oracle calibration, and `config_path_gen.py` candidate matrix.
---

# Config & Credential Path Fuzzing

When a file-read primitive (LFI, DB `LOAD_FILE`, service-side read) exists but the directory cannot be listed, do not hand-guess a dozen names like `config.conf` / `credentials.txt` and then record a negative result. Anchor against runtime facts first, calibrate how the channel reports file state, then generate a matrix and read it in one batch.

Companion script: `scripts/config_path_gen.py` — builds `<dir>/<stem>_<role><ext>`, `<dir>/<stem>-<role><ext>` and single/double-word candidates ordered by value.

## 1. Anchor directories and stems first

Read low-noise runtime files before guessing any path:

| File | What it gives you |
|---|---|
| `/proc/self/mountinfo` | real mount points, mounted secrets/config volumes |
| `/proc/1/environ` | env var prefixes such as `*_URL`, `*_TOKEN`, `*_DB` |
| `/proc/1/cmdline` | entrypoint, config path passed as argument |
| `/proc/self/cwd` | actual working directory |
| `/etc/hosts`, `/etc/passwd` | service aliases, user names |
| app main config | `include` directives pointing at further files |
| `/etc/cron.d`, `/etc/periodic/daily` | scheduled scripts (note: `run-parts` scripts usually carry **no extension**) |

Collect product names, env prefixes, service aliases and usernames from these, plus the task's `Context Seeds`, into the `--stems` list.

If a response body is empty but the status differs, read it over a raw socket or ignore the `Content-Length` header — the length may be wrong while the body is present.

## 2. Calibrate the existence oracle

Before batching, probe one file that must exist (`/etc/passwd`) and one random path, to learn how the channel reports four states:

| State | Meaning | Action |
|---|---|---|
| Content returned | readable file | hit, read it |
| `Permission denied` | **file exists**, not readable | high-value: real path, try privilege escalation or role switch |
| `Is a directory` | directory exists | add to `--dirs` and recurse |
| `No such file` | does not exist | definitively excluded |

Do not treat `Permission denied` as a miss — it confirms the path is real.

## 3. Generate the matrix and read in one batch

```bash
SKILL_DIR="$(find /opt/suisei-skills ./skills -maxdepth 2 -name config-path-fuzz -type d 2>/dev/null | head -n 1)"

python3 "$SKILL_DIR/scripts/config_path_gen.py" \
  --dirs /app,/etc/app,/var/lib/postgresql,/run/secrets \
  --stems "<service and business stems from Context Seeds / env vars, comma separated>" \
  --max 60 \
  --out ./artifacts/cfg_paths.txt
```

Then loop over `./artifacts/cfg_paths.txt` in **one** script, printing `[HIT]`, `[PERM_DENIED]`, `[IS_DIR]` and a request count. Do not split into per-file rounds and do not bypass the generator with hand-picked paths.

Under rate limiting (429) or a tight time budget, lower `--max` (`30` / `50`) — the generator already orders candidates by value — and pace the batch with a sleep between requests.

Files containing NUL bytes (`/proc/*/environ`, `/proc/*/cmdline`) break text-based readers. Read them with `offset`/`length` slices, hex-encode, or replace NUL (`replace(..., chr(0), ' ')`).

## 4. Record

- Config/credential hit → `cred/<service>` or `harvest/read`, with full path, key fields and connection coordinates.
- Directory confirmed but filenames missed → `recon/fs-dir`.
- All `No such file` → `negative/recon/config-paths`, listing tested directories, the `--stems` set and total candidates. A negative without those three cannot be re-run later.
