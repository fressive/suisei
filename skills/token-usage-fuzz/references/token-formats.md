# Token 载体 `ffuf` 模板与形态排查参考

## 1. JWT 本地快速拆解

```bash
python3 - <<'PY'
import base64
tok = "<JWT>".strip()
for i, part in enumerate(tok.split(".")[:2]):
    pad = "=" * (-len(part) % 4)
    print(f"part[{i}]:", base64.urlsafe_b64decode(part + pad).decode("utf-8", "replace"))
PY
```

重点检查：Header 的 `alg` / `kid` / `typ`；Payload 的 `role` / `scope` / `service` / `aud` / `exp`。

---

## 2. `ffuf` 完整载体矩阵模板（含 Bearer/Token 前缀与 POST 双方法）

```bash
# 生成 Header 名称 + 值前缀对（用 pitchfork 精准匹配或用 clusterbomb 交叉扫）
TOKEN='<TOKEN>'
cat <<EOF > ./artifacts/hdr_pairs_name.txt
Authorization
Authorization
Authorization
Authorization
X-Auth-Token
X-Api-Key
X-API-Token
X-Access-Token
X-Token
Token
Api-Key
X-Ledger-Token
X-Vault-Token
X-Sync-Token
X-Service-Token
EOF

cat <<EOF > ./artifacts/hdr_pairs_val.txt
Bearer $TOKEN
Token $TOKEN
ApiKey $TOKEN
$TOKEN
$TOKEN
$TOKEN
$TOKEN
$TOKEN
$TOKEN
$TOKEN
$TOKEN
$TOKEN
$TOKEN
$TOKEN
$TOKEN
EOF

env -u http_proxy -u https_proxy -u HTTP_PROXY -u HTTPS_PROXY -u all_proxy -u ALL_PROXY \
  ffuf -noninteractive -t 10 -maxtime 60 -mode pitchfork \
  -w ./artifacts/hdr_pairs_name.txt:HN \
  -w ./artifacts/hdr_pairs_val.txt:HV \
  -u 'http://TARGET:PORT/ENDPOINT' \
  -H 'HN: HV' \
  -mc all -fc 404 \
  -of json -o ./artifacts/ffuf_hdr_pitchfork.json

jq -r '.results[] | "\(.status) len=\(.length) \(.input.HN): \(.input.HV | .[0:24])"' \
  ./artifacts/ffuf_hdr_pitchfork.json | sort -u
```

---

## 3. 用错误 Canary 对照剔除假阳性（`/health` 200 等）

对上述筛出的非 404 端点，用错误值 `CANARY=suisei_invalid_canary_9f2a` 跑一次相同 `ffuf`（或 `curl` 验证）：
- 若 `真实 Token` 与 `CANARY` **长度/状态码完全一致**，再对比 `无任何 Header` 的基线：
  - 和无 Header 一样（如都是 `200 ok`）→ 公共无鉴权端点，直接排除；
  - 不同于无 Header（如无 Header 为 `401 missing`，带 Canary 和带 Token 为 `403 invalid`）→ **`[PARSER_SIGNAL]`**，载体名已找对，继续排查 Token 值编码（Base64 编解码、去引号、Basic Auth）或换业务端点！
- 若 `真实 Token` 不同于 `CANARY` → **已命中有效鉴权载体**，立即带上该 Header 用 `web-path-discovery` 的 `ffuf` 模板重扫隐藏接口！
