---
name: token-usage-fuzz
description: Discovering how an obtained Token, JWT, API Key or session secret is consumed — dual-baseline filtering plus a Header/Cookie/Query/Body matrix swept with `ffuf`.
---

# Token Usage Discovery

You hold a `Token`, `JWT`, `API Key` or a secret pulled from the environment; the question is which header/parameter/endpoint consumes it. Sweep the matrix with the container's `ffuf` — never a pile of serial `curl` rounds, and never conclude from `Authorization: Bearer` alone.

`references/token-formats.md` — JWT structure, prefix variants, full `clusterbomb` / `pitchfork` templates, `jq` summarisers.

## 1. Parse locally first — send nothing

1. **Env var / config key names are header hints.** `LEDGER_TOKEN`, `VAULT_API_KEY`, `SYNC_SECRET` give stems `ledger` / `vault` / `sync`; try `X-Ledger-Token`, `X-Ledger-Key`, `X-Ledger-Auth`, `Ledger-Token`, `X-Vault-Token`.
2. **Identify the shape.** Three dot-separated `eyJ...` segments is a JWT: Base64Url-decode header and payload for `iss` / `aud` / `role` / `scope` / `alg` / `kid`. Strip surrounding `"`, `'` and trailing `\n` before sending.

## 2. Two baselines, or every 200 is a false positive

An unauthenticated endpoint returning 200 (`/health`, `/ping`) must never be read as "the auth header works".

1. **No-Auth baseline** — record status, length, word count (they become `ffuf`'s `-fs` / `-fw` / `-fc` filters).
2. **Wrong-Canary sentinel** — send `suisei_invalid_canary_9f2a` through the suspected carrier and record the response again.

Two signals are valid:

- **Direct hit** — the real token differs from *both* baselines (e.g. `401/403 → 200`).
- **Parser signal** — equally important: the real token matches the Wrong-Canary response but differs from **No-Auth** (`401 missing header` → `403 invalid token`). This proves the header/cookie/query name *is* read by the backend; only the value format or endpoint is still wrong.

## 3. Sweep the matrix

```bash
cat <<'EOF' > ./artifacts/hdr_names.txt
Authorization
X-Auth-Token
X-Api-Key
X-API-Token
X-Access-Token
X-Token
Token
Api-Key
X-Service-Token
X-Internal-Token
X-Ledger-Token
X-Ledger-Key
X-Vault-Token
EOF

cat <<'EOF' > ./artifacts/auth_endpoints.txt
flag
entry/flag
api/flag
me
whoami
admin
api/admin
internal
entries
EOF

# bare-token Header × Endpoint (add a 'Bearer <TOKEN>' round to cover prefix variants)
env -u http_proxy -u https_proxy -u HTTP_PROXY -u HTTPS_PROXY -u all_proxy -u ALL_PROXY \
  ffuf -noninteractive -t 10 -maxtime 60 -mode clusterbomb \
  -w ./artifacts/hdr_names.txt:HNAME \
  -w ./artifacts/auth_endpoints.txt:EP \
  -u 'http://TARGET:PORT/EP' \
  -H 'HNAME: <TOKEN>' \
  -mc all -fc 404 \
  -of json -o ./artifacts/ffuf_token_hdr.json

jq -r '.results[] | "\(.status) len=\(.length) words=\(.words) \(.input.HNAME) -> /\(.input.EP)"' \
  ./artifacts/ffuf_token_hdr.json | sort -u | head -n 40
```

Never `cat` the raw JSON — aggregate by status+length with `jq`.

Other carriers:

```bash
# prefix variants: -mode pitchfork with hdr_names.txt:HNAME + hdr_vals.txt:HVAL, -H 'HNAME: HVAL'
ffuf -noninteractive -t 10 -w ./artifacts/q_names.txt -u 'http://TARGET:PORT/ENDPOINT?FUZZ=<TOKEN>' -ac
ffuf -noninteractive -t 10 -w ./artifacts/c_names.txt -u 'http://TARGET:PORT/ENDPOINT' -b 'FUZZ=<TOKEN>' -ac
ffuf -noninteractive -t 10 -X POST -H 'Content-Type: application/json' -w ./artifacts/b_names.txt \
  -u 'http://TARGET:PORT/ENDPOINT' -d '{"FUZZ":"<TOKEN>"}' -ac

# through a pivot proxy, or against 429 rate limiting
ffuf ... -x http://127.0.0.1:18080 -t 2
ffuf ... -t 2 -rate 3 -p 0.3
```

More mode templates and comparison filters: `references/token-formats.md`.

## 4. Record

- Real hit → `session/token-auth` (or `cred/<service>`): carrier name, prefix, hit endpoint, and how it differed from each baseline.
- Carrier identified but validation failed → `probe/auth/token-carrier`, naming exactly which header/parameter changed the server's error behaviour.
- Nothing hit → `negative/auth/token-fuzz` with the tested endpoint set, carrier set and baseline status codes.
