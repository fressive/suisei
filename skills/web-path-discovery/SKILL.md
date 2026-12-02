---
name: web-path-discovery
description: Calibrated Web path, hidden route, and two-segment REST API discovery methodology using `ffuf` (`-ac` auto-calibration, `clusterbomb` root/resource cross-product for routes like `/entry/flag`, passive JS/OpenAPI extraction, `-X POST`/`405` recheck, and tiered `onelistforall*` wordlists).
---

# Web 路径与隐藏路由探测 Skill (`web-path-discovery`)

对 Web/API 目标做路径发现时，**统一使用容器内置 `ffuf`（并发 `<= 10`）与先验提取工具**，严禁无基线乱扫大字典或只过滤保留 `200`，按 **「基线校准 → 契约/JS 先验抽取 → `ffuf` 上下文双段组合与 POST 复测 → `onelistforall*` 梯度扩容」** 执行。

配套参考（位于本 Skill 目录下）：
- `references/ffuf-templates.md`：`ffuf` 自动校准（`-ac`）、手动基线过滤（`-fs/-fw/-fl`）、`clusterbomb` 双段资源探测、POST 探测、递归与扩展名完整命令模板。

---

## 一、必须遵守的 4 条探路铁律

1. **先校准 Soft-404 / SPA 基线 + 私网清代理**：
   - 跑 `ffuf` 前用 `env -u http_proxy -u https_proxy -u HTTP_PROXY -u HTTPS_PROXY -u all_proxy -u ALL_PROXY` 防止私网请求走环境代理；
   - 先用 `curl` 测随机不存在路径，优先在 `ffuf` 开启 **`-ac`（自动校准）** 或显式传 `-fs`/`-fw`/`-fl`。
2. **`401 / 403 / 405 / 500` 比 `200` 更重要**：
   - `ffuf` 必须显式指定 **`-mc 200,201,204,301,302,307,308,401,403,405,500`**！
   - 后端返回的 `401/403`（区别于外层网关 `nginx/envoy` 限流）代表真实受保护端点；`405` 或仅注册 `POST` 的框架路由必须用 `-X POST` 再扫一轮。
3. **先榨干 HTML / JS / OpenAPI 静态线索**：
   - 先拉取 `/`、`robots.txt`、`openapi.json`、`swagger.json`、`/v3/api-docs`、`/actuator` 与前端 JS bundle，用 `rg -o '"/[a-zA-Z0-9_./{}-]+"'` 提取路由直接喂给 `ffuf -w ./artifacts/js_routes.txt`。
4. **用 `ffuf -mode clusterbomb` 突破“一级目录 404 的隐藏二级路由”（如 `/entry/flag`）**：
   - 单层字典只扫 `/entry` 时，若后端仅注册了 `/entry/:key`（`/entry` 返回 404），`dirsearch` / `feroxbuster` 默认递归都不会往下扫！
   - 必须把 **高频 REST 资源词表 / `onelistforallmicro.txt`** 与 **目标动作词表（`flag,secret,list,all,read,get,export,config,status` + 现场词根）** 用 `ffuf -mode clusterbomb` 做 `/{P1}/{P2}` 组合扫描，或直接跑 `http://TARGET/FUZZ/flag`。

---

## 二、快速执行流程（纯 `ffuf`）

### 1. 第一阶段：先验契约 + JS 路由 + 单层基线扫（`onelistforallmicro.txt` / `ctf-micro/paths.txt`）

```bash
# 先验提取首页 & JS 里的相对路径（也可先保存 JS 到 artifacts/ 后用 rg 提取）
curl -sS --noproxy '*' --max-time 8 "http://TARGET:PORT/" \
  | rg -o '"/(?:api|v1|v2|internal|admin|entry|auth)[^"]*"' | tr -d '"' | sort -u > ./artifacts/js_routes.txt

# 测 micro 词表（自动校准 -ac，显式保留 401/403/405/500）
env -u http_proxy -u https_proxy -u HTTP_PROXY -u HTTPS_PROXY -u all_proxy -u ALL_PROXY \
  ffuf -noninteractive -t 10 -maxtime 60 \
  -w /usr/share/wordlists/onelistforallmicro.txt \
  -u 'http://TARGET:PORT/FUZZ' \
  -mc 200,201,204,301,302,307,308,401,403,405,500 \
  -ac -of json -o ./artifacts/ffuf_micro.json

# 补充 CTF 高频敏感路径（注意 paths.txt 每行自带前导 `/`，目标 URL 写 http://TARGET:PORTFUZZ）
env -u http_proxy -u https_proxy -u HTTP_PROXY -u HTTPS_PROXY -u all_proxy -u ALL_PROXY \
  ffuf -noninteractive -t 10 -maxtime 60 \
  -w /usr/share/wordlists/ctf-micro/paths.txt \
  -u 'http://TARGET:PORTFUZZ' \
  -mc 200,201,204,301,302,307,308,401,403,405,500 \
  -ac -of json -o ./artifacts/ffuf_ctf_paths.json

jq -r '.results[] | "\(.status) len=\(.length) /\(.input.FUZZ)"' ./artifacts/ffuf_micro.json | head -n 40
```

### 2. 第二阶段：双段 REST 路由探测（不依赖一级目录返回非 404）

```bash
# 高频资源前缀（也可补充现场词根如 ledger, vault, sync）× 高价值后缀
cat <<'EOF' > ./artifacts/rest_prefixes.txt
entry
entries
record
records
item
items
kv
key
keys
note
notes
doc
docs
vault
ledger
data
secret
secrets
report
reports
account
user
users
admin
internal
api
v1
EOF

cat <<'EOF' > ./artifacts/rest_targets.txt
flag
secret
secrets
list
all
read
get
export
dump
config
status
info
EOF

env -u http_proxy -u https_proxy -u HTTP_PROXY -u HTTPS_PROXY -u all_proxy -u ALL_PROXY \
  ffuf -noninteractive -t 10 -maxtime 60 -mode clusterbomb \
  -w ./artifacts/rest_prefixes.txt:P1 \
  -w ./artifacts/rest_targets.txt:P2 \
  -u 'http://TARGET:PORT/P1/P2' \
  -mc 200,201,204,301,302,307,308,401,403,405,500 \
  -ac -of json -o ./artifacts/ffuf_2seg.json

jq -r '.results[] | "\(.status) len=\(.length) /\(.input.P1)/\(.input.P2)"' ./artifacts/ffuf_2seg.json | head -n 40
```

- 仍未命中且目标无防刷限制时，可把 `P1` 替换为 `/usr/share/wordlists/onelistforallmicro.txt` 直接跑 `-u 'http://TARGET:PORT/FUZZ/flag'`，并补跑一轮 **`-X POST`**。
- **跳板内网或遇到 429 限流时**：
  - 经跳板容器或受限容器打内网时，先按 `/opt/suisei-skills/pivot-http-proxy/SKILL.md` 封装出 `http://127.0.0.1:18080`，然后给 `ffuf` 加 `-x http://127.0.0.1:18080 -t 2`；
  - 遇到外层网关 429 限流时，立即切换安全档位 **`-t 2 -rate 3 -p 0.3`**（勿硬撞 429 后直接放弃）。
- 需要 `onelistforallshort.txt`、扩展名爆破（`-e`）、二级递归（`-recursion`）及已认证状态重扫模板，按需 `read`：`references/ffuf-templates.md`。

---

## 三、结果实时沉淀（`record_fact`）

- **命中真实路由/文档/受保护接口**：写入 `path: "recon/routes"`（标明方法、路径、状态码、长度与是否需认证）。
- **外层网关/WAF 403/429 拦截**：写入 `path: "blocked/edge"`（**禁止写入 `negative/`**）。
- **确认无命中边界**：写入 `path: "negative/recon/routes"`，写明已测词表（如 `micro` / 双段前缀集）、HTTP 方法与校准基线。
