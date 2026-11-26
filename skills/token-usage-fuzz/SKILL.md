---
name: token-usage-fuzz
description: Post-token authentication fuzzing methodology using `ffuf` (dual-baseline filtering, service-derived Header/Cookie/Query/Body matrix via `pitchfork`/`clusterbomb`, and parser-transition detection) to discover how an obtained Token, JWT, API Key, or Session Secret is consumed.
---

# 令牌/Token 认证方式探测 Skill (`token-usage-fuzz`)

拿到 `Token`、`JWT`、`API Key` 或环境变量凭据后，**使用容器内置 `ffuf` 做高并发矩阵探测（禁止手写大量串行 `curl` 拆轮次，也禁止只试 `Authorization: Bearer` 就下结论）**，严格按 **「本地解析 → 双基线定标 → `ffuf` 多载体矩阵 → 特征分流」** 推进。

配套参考（位于本 Skill 目录下）：
- `references/token-formats.md`：JWT / 前缀变形 / 多载体 `ffuf` `clusterbomb` 与 `pitchfork` 完整命令模板、`jq` 静默汇总命令。

---

## 一、第零步：先在本地拆解 Token 与服务词根（不发包）

1. **环境变量/配置键名即 Header 线索**：如 `LEDGER_TOKEN`、`VAULT_API_KEY`、`SYNC_SECRET`——提取词根 `ledger` / `vault` / `sync`，优先加入 `X-Ledger-Token`、`X-Ledger-Key`、`X-Ledger-Auth`、`Ledger-Token`、`X-Vault-Token` 等定制头。
2. **结构识别**：
   - `eyJ...` 三段式：JWT，先本地 Base64Url 解码 Header/Payload 提取 `iss`/`aud`/`role`/`scope`/`alg`/`kid`；
   - 带引号或尾部换行：先剥离首尾 `"`、`'` 与 `\n`。

---

## 二、第一步：双基线防假阳性铁律（屏蔽 `/health` 200 陷阱）

**严禁把无鉴权接口（如 `/health`、`/ping` 返回 200）误判为认证头有效！**

1. **先测两条基线**（私网目标加 `--noproxy '*'`，运行 `ffuf` 前用 `env -u http_proxy -u https_proxy -u HTTP_PROXY -u HTTPS_PROXY -u all_proxy -u ALL_PROXY` 清掉代理变量）：
   - **无 Token 基线（No-Auth）**：记下状态码、长度、词数（用于 `ffuf` 的 `-fs/-fw/-fc` 过滤）；
   - **错误 Token 哨兵（Wrong-Canary）**：用疑似载体传 `suisei_invalid_canary_9f2a` 再看一次响应。
2. **两类有效信号**：
   - **直接命中**：真实 Token 响应同时不同于 `No-Auth` 与 `Wrong-Canary`（例如 `401/403 -> 200`）；
   - **解析器信号（同样关键！）**：真实 Token 与 `Wrong-Canary` 响应一致（例如都返回 `403`），但**不同于 `No-Auth`**（如 `401 missing header` → `403 invalid token`），证明**该 Header/Cookie/Query 名已被后端读取**，只需继续排查值前缀/格式或换端点。

---

## 三、第二步：用 `ffuf` 一次性扫完载体 × 端点矩阵

### 1. 生成载体词表并做 Header × Endpoint 二维 `clusterbomb`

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

# 测试裸 Token Header × 端点矩阵（同时覆盖 Bearer 前缀只需再跑一轮 -H 'HNAME: Bearer <TOKEN>'）
env -u http_proxy -u https_proxy -u HTTP_PROXY -u HTTPS_PROXY -u all_proxy -u ALL_PROXY \
  ffuf -noninteractive -t 10 -maxtime 60 -mode clusterbomb \
  -w ./artifacts/hdr_names.txt:HNAME \
  -w ./artifacts/auth_endpoints.txt:EP \
  -u 'http://TARGET:PORT/EP' \
  -H 'HNAME: <TOKEN>' \
  -mc all -fc 404 \
  -of json -o ./artifacts/ffuf_token_hdr.json

# 用 Wrong-Canary 复跑命中组或通过 jq 按 status+length 聚合去噪（严禁直接 cat 大 JSON）
jq -r '.results[] | "\(.status) len=\(.length) words=\(.words) \(.input.HNAME) -> /\(.input.EP)"' \
  ./artifacts/ffuf_token_hdr.json | sort -u | head -n 40
```

### 2. 补充 Query / Cookie / POST Body 载体与多前缀格式

- **前缀变形（`Bearer` / `Token` / `ApiKey` / 裸传）**：用 `-mode pitchfork` 搭配 `hdr_names.txt:HNAME` 与 `hdr_vals.txt:HVAL`（`-H 'HNAME: HVAL'`）；
- **Query 载体**：`ffuf -noninteractive -t 10 -w ./artifacts/q_names.txt -u 'http://TARGET:PORT/ENDPOINT?FUZZ=<TOKEN>' -ac`；
- **Cookie 载体**：`ffuf -noninteractive -t 10 -w ./artifacts/c_names.txt -u 'http://TARGET:PORT/ENDPOINT' -b 'FUZZ=<TOKEN>' -ac`；
- **POST JSON Body**：`ffuf -noninteractive -t 10 -X POST -H 'Content-Type: application/json' -w ./artifacts/b_names.txt -u 'http://TARGET:PORT/ENDPOINT' -d '{"FUZZ":"<TOKEN>"}' -ac`。
- **经跳板或遇 429 限流**：通过 `pivot-http-proxy` 暴露本地代理后为 `ffuf` 加 `-x http://127.0.0.1:18080 -t 2`；遇 429 限流时加 **`-t 2 -rate 3 -p 0.3`**。

更完整的多模式模板与对比过滤命令按需 `read`：`references/token-formats.md`。

---

## 四、结果实时沉淀（`record_fact`）

- **真实命中**：写入 `path: "session/token-auth"`（或 `cred/<service>`），写明有效载体名、前缀、命中端点与对比基线差异。
- **仅识别载体未过校验**：写入 `path: "probe/auth/token-carrier"`，明确写出哪一个 Header/参数引起服务端报错变化。
- **全部未命中**：写入 `path: "negative/auth/token-fuzz"`，记录已测端点集、载体集合与基线状态码。
