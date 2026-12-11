---
name: password-spray-fuzz
description: Contextual password spraying and credential fuzzing — seed harvesting, template-derived candidate generation, and horizontal spraying across Web, SSH, DB and pivot services.
---

# Password Spraying & Credential Fuzzing

For a Web login, admin panel, SSH pivot, database or internal move, do not start with a 100k-entry generic wordlist against a single account. Derive candidates from context and spray horizontally.

- `scripts/cred_fuzz_gen.py` — builds the custom password list and `user:pass` spray pairs.
- `scripts/ssh_spray.py` — SSH/SFTP spray executor: single-connection reuse, automatic backoff on banner/EOF, `admin` and `root` always ordered first, `--threads 2` by default.

Progress: harvest seeds → synthesize rules → spray horizontally → expand by tier.

## 1. Harvest four kinds of seed before sending a byte

1. **Names / accounts** — staff pages, comments, `/api/users`, `git log`, `/etc/passwd`. When you already hold a small user set (≤ 15), spray **all** of them; this stops `admin` from acting as a decoy.
2. **Product / component / brand words** — `<title>`, banner, component names (`dify`, `ofbiz`, `gitlab`). Even when the live fingerprint differs, still pass the original brand word from the task `__origin__` into `--products`.
3. **Year and suffix** — last 10 years (`2026..2017`) plus `123/1234/123456/888/666/01`.
4. **Known password templates** — from any recovered password (e.g. `Alice@2025!`), extract the case + separator + suffix skeleton and transfer it to other accounts.

Two logins worth checking before any spray: usernames enumerated from an error message that distinguishes `User does not exist` from `Invalid password` let you harvest valid users with a single-password spray first.

## 2. Synthesis priority

`P0` same-structure template transfer → `P1` `product@xxx` → `P2` name mutations → `P3` corporate complexity / keyboard walks → `P4` vendor default credentials (`/usr/share/wordlists/default-creds/all.txt`) → `P5` `name × Password1k`.

```bash
SKILL_DIR="$(find /opt/suisei-skills ./skills -maxdepth 2 -name password-spray-fuzz -type d 2>/dev/null | head -n 1)"
python3 "$SKILL_DIR/scripts/cred_fuzz_gen.py" \
  --users admin,zhangsan,lisi,dev \
  --products dify,oa \
  --known-passwords "Alice@2025" \
  --tier 1k \
  --max-passwords 3500 \
  --max-pairs 25000 \
  --out-passwords ./artifacts/custom_passwords.txt \
  --out-pairs ./artifacts/spray_pairs.txt
```

`--tier 1k` interleaves `common-1k.txt` / `chinese-top1k.txt` / `pwdb-top1k.txt` / `corporate.txt` and keeps half the quota for base wordlists. `--out-pairs` orders Password-Outer, User-Inner so the first candidates already spread across users.

## 3. Spray wide first, then deepen

```bash
# fast horizontal pass (<15s): high-value pairs across all users
python3 "$SKILL_DIR/scripts/cred_fuzz_gen.py" --users <...> --tier 100 --out-pairs ./artifacts/spray_pairs.txt
```

Tiers, never skip one:

| Tier | Wordlists |
|---|---|
| 1 (`1k`) | `pwdb-top1k.txt`, `chinese-top1k.txt`, `common-1k.txt`, `ctf-micro/passwords.txt` |
| 2 (`10k`) | `common-10k.txt`, `chinese-top10k.txt`, `darkweb-top10k.txt` |
| 3 (`100k`, only with no other entry point and no lockout) | `common-100k.txt`, `chinese-top100k.txt`, `ncsc-100k.txt` |

Changing tier means changing pace: before the next tier, reread the previous `[SUMMARY]` and the `probe/cred/<service>` facts. If latency rose or you are near a penalty window, drop a tier or pause.

### Do not stop early when a verified sink is blocked on this credential

A few hundred pairs returning 401 is **not** evidence that the spray failed — it only proves that tier. Before recording `negative/cred/<service>`, answer all four:

1. **Is every account covered?** Spray the *whole* known user set, never just the high-privilege ones you happened to enumerate first. Low-privilege or default-created accounts are frequently the ones left with stale credentials, and a tier-1 pass over one account says nothing about the others — track coverage per user, not as a global count.
2. **Did any account get a tier change?** A real hit may sit at tier 2–3 for one specific user. Track pairs-per-user, not just a global count.
3. **Is the credential the actual blocker?** If a confirmed, reachable sink (an unauthenticated password-change endpoint, a signed-token issuer, an admin-only renderer) is waiting on *any* valid session, then the session is the critical path and the spray budget is justified. Escalate the tier instead of closing the line.
4. **Are other acquisition routes open?** Self-registration, invitation codes, default/vendor credentials, password reset, remembered tokens in JS or source. Route around rather than giving up.

Only record `negative/cred/<service>` once the user set is fully covered *and* the tiers you were allowed to run are exhausted. State explicitly which users and which tier range were covered, so a later round can resume instead of redoing it.

## 4. Per protocol

```bash
# Web login (JSON/Form/CSRF): measure one baseline failure first; silent output only
# full concurrent template: references/web-spray.md

python3 "$SKILL_DIR/scripts/ssh_spray.py" 10.0.0.5 --pairs ./artifacts/spray_pairs.txt
python3 "$SKILL_DIR/scripts/ssh_spray.py" 10.0.0.5:2222 --service ftp \
  --users admin,root,zhangsan --password Dify@2025 --stop-on-hit --out-hits ./artifacts/ssh_hits.txt
```

For SSH / FTP / DB / pivot: prefer `scripts/ssh_spray.py` — `admin`/`root` first, and banner/EOF/timeouts back off and requeue rather than counting as a wrong password. **Probe the target's rate-limit characteristics before committing to a tier** (e.g. `ssh-keyscan` plus a 20–30 pair timing sample); slow is better than banned. Sampling commands, signal diagnostics and `hydra` fallback: `references/ssh-pacing.md`.

## 5. Record

- Probe characteristics → `probe/cred/<service>` (single-pair latency, rate-limit/penalty signature, stable concurrency) so later rounds reuse it directly.
- Hit → `cred/<service>` (target, user, password, verification) and reuse it across services immediately.
- Tier exhausted → `negative/cred/<service>` stating tested interface, user set, wordlists and range. `UNANSWERED` entries do not count as excluded.
