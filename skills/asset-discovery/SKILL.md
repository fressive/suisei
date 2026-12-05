---
name: asset-discovery
description: Comprehensive asset discovery, service/port enumeration, reverse-proxy isolation, gateway decoy filtering, and Web framework/component fingerprinting workflow (`asset_fingerprint.py` + `nmap` + `ffuf`), populating structured `asset`, `product`, `version`, and `banner` facts for `vollection` CVE lookup.
---

# 资产探测与组件识别 Skill (`asset-discovery`)

对入口或内网目标进行资产探测时，**统一使用本 Skill 的分层探测流程**，确保一次完成 **「端口/协议测活 → 组件与 Web 框架识别 → 反代隔跳与诱饵过滤 → 路由发现 → 结构化沉淀（`asset`/`product`/`version`/`banner`）」**，避免只记“开放 80 端口”而漏掉关键框架指纹或误扫宿主机网关。

配套文件（位于本 Skill 目录下）：
- `scripts/asset_fingerprint.py`：内置无代理 HTTP/TCP 指纹与 Web 框架探测脚本（支持 `--deep`、`--subnet`、`--json`）。
- `scripts/nuclei_probe.py`：轻量沙箱安全 Nuclei 包装脚本（内置完整 `/usr/share/nuclei-templates`，自动禁用更新与 OAST、无代理直连、限流防打挂），支持 `tech` / `panels` / `exposures` / `vulns` / `misconfig` / `default-logins` / `network` / `cve` 模式做指纹补充与定向 CVE 验证。
- `references/fingerprints.md`：常见 Web 框架（Flask/Django/FastAPI/Next.js/Nuxt/Express/NestJS/Spring/Laravel/ThinkPHP/Rails/ASP.NET/Go）、CMS 与数据库服务指纹表及反代隔跳判断规则。

---

## 一、必须遵守的探测边界

1. **私网直连禁用代理**：探测 `10.x`、`172.16-31.x`、`192.168.x` 时禁用环境代理（`curl --noproxy '*'`、`requests` 设 `trust_env=False`；`asset_fingerprint.py` 默认已禁用代理）。
2. **网络范围与并发控制**：
   - **严禁从攻击机侧扫描入口同网段 `/24` 相邻 IP**（兄弟靶机）；仅在已控入口容器内部，经跳板对目标内网做 `/24` 服务发现。
   - 并发严格 `<= 10`（经跳板中继时 `<= 2`），单次请求带超时（`--max-time 8`）。
3. **过滤 `.1` 宿主机网关诱饵**：`172.x.0.1` / `10.x.0.1` 返回 `404 page not found`、`/api/v1/ranges` 或 `/dashboard` 401 属于平台/宿主机设施，禁止在其上耗时枚举，优先推进 `.2+` 节点。
4. **容器重启与 IP/指纹漂移识别**：若已定位的服务突发 `Connection refused` 或同一 IP 骤变为完全不同的服务，优先判定为容器重启/IP 漂移，立即重扫内网 `/24` 按服务指纹重新定位，勿误当新攻击面深挖。
5. **外层网关 403/429 隔离**：仅命中外层 `nginx`/`envoy` 限流拦截时记为 `blocked/edge` 或 `infra/rate-limit`，**严禁写入 `negative/*`**。

---

## 二、标准探测流程

### 1. 入口 / 目标组件与 Web 框架一键识别（必做）

```bash
python3 /opt/suisei-skills/asset-discovery/scripts/asset_fingerprint.py "http://TARGET:PORT/" --deep --out ./artifacts/asset_fp.json
```

脚本会一次性完成：
- 抓首页响应、状态码、`<title>`、`Server` / `X-Powered-By` / `X-*` 头与 `Set-Cookie`；
- 探测 `/robots.txt`、`/openapi.json`、`/swagger.json`、`/v3/api-docs`、`/actuator/health`、`/wp-json` 及故意触发框架默认 404 页（`/__suisei_fp_404__`）；
- 自动拆解**外层反代（`nginx`/`envoy`/`caddy`）**与**后端 Web 框架/运行时**（如 `Next.js`、`FastAPI`、`Flask/Werkzeug`、`Django`、`Express`、`Spring Boot`、`Laravel`、`ThinkPHP`、`OFBiz`、`GeoServer` 等）并给出 `js_bundles` 列表。

若目标存在前端 JS bundle（`/assets/*.js`、`/_next/static/*.js`），立即结合 `rg -o` 提取硬编码路由与内部接口线索；需要深入特征比对时按需 `read`：`references/fingerprints.md`。

**补充轻量 Nuclei 指纹与暴露面快筛**（当 `asset_fingerprint.py` 未能认出具体开源产品/版本，或需要快速排查常见后台面板、敏感信息暴露时执行）：

```bash
# 1) 技术栈与后台面板识别（仅跑 technologies + exposed-panels，禁 OAST/更新检查）
python3 /opt/suisei-skills/asset-discovery/scripts/nuclei_probe.py "http://TARGET:PORT/" --mode tech --out ./artifacts/nuclei_tech.json

# 2) 敏感路径/配置/接口文档轻量暴露检测（exposures）
python3 /opt/suisei-skills/asset-discovery/scripts/nuclei_probe.py "http://TARGET:PORT/" --mode exposures --out ./artifacts/nuclei_exp.json

# 3) 仅在已识别产品或明确 CVE 时定向复验（禁止不带 --id/--tags 全库盲扫 CVE）
python3 /opt/suisei-skills/asset-discovery/scripts/nuclei_probe.py "http://TARGET:PORT/" --mode cve --tags PRODUCT --out ./artifacts/nuclei_cve.json
```

> 若目标经跳板代理中转，给 `nuclei_probe.py` 加 `--proxy http://127.0.0.1:18080 --rate-limit 2 --concurrency 2`。

### 2. 内网服务发现与非 HTTP Banner 抓取（仅经已控容器/跳板）

```bash
# 内网关键网段 TCP 端口与服务 Banner 快筛（并发 <= 8）
python3 /opt/suisei-skills/asset-discovery/scripts/asset_fingerprint.py --subnet 172.20.0.0/24 --threads 8 --deep --out ./artifacts/internal_assets.json

# 或针对特定已知内网主机做 top-1000 端口补充扫描
nmap -sT -Pn --top-ports 1000 --max-retries 2 172.20.0.3 -oN ./artifacts/nmap_host.txt
```

对发现的非 HTTP 端口（`21/22/3306/5432/6379/9200` 等），确认精确版本 Banner（如 `OpenSSH_8.9p1`、`Redis 7.0.15`）及认证状态，防止与 HTTP 端口混淆。

### 3. 联动路由探测、配置文件生成与已知漏洞库

- **需要进一步枚举隐藏 Web 路由 / 双段 REST API（如 `/entry/flag`）时**：直接使用 `ffuf -ac`（配合双段 `-mode clusterbomb` 与 405 `POST` 复核）推进，勿手写低效目录爆破脚本。
- **后续获得文件读取原语且目录不可列举时**：用 `read` 读取 `/opt/suisei-skills/config-path-fuzz/SKILL.md` 用 `config_path_gen.py` 生成标准路径矩阵。
- **识别到明确产品名 / 插件 / 版本号后**：调用 `vollection` 查 CVE（如嵌套栈则分别查上层产品与底层核心包，例如 `dify` + `next.js`、`gradio`；用核心短名而非带斜杠的复合运行时串）。通用 Web 框架/运行时（`fastapi`、`starlette`、`gunicorn`、`flask`、`uvicorn`、`apache httpd`、`nginx`）无准确版本时不应作为查库重点，占位版本（`0.1.0`、`9.5 (Alpha)`）直接忽略。

---

## 三、结构化沉淀规范（`record_fact`）

每确认一个服务或组件指纹，立即调用 `record_fact`：
- **必须填写 `asset`、`product`（若已知主应用）、`version`（已知时）、`components`（分层组件）与 `banner`**：
  - HTTP 服务：`banner` 优先取首页 `<title>`（无 `<title>` 时取 `Server`/特征摘要；**严禁**将 `403 Forbidden`/`404 Not Found`/`429 Too Many Requests` 等拦截错误页写入 `banner`）；`product` 仅填该资产**自身运行且具独立应用身份的第三方软件、CMS 或中间件产品名**（**严禁**把 `Flask`/`Werkzeug`/`Gunicorn`/`Express`/`Django`/`Spring` 等通用 Web 开发框架或 WSGI 运行时填成主 `product`，**严禁**只填无版本号的外层反代 `nginx`、**严禁**把页面虚构站点名如 `XYZ portal` 当成 `product`，也**严禁**把经 SQLi 间接探测到的后端数据库如 `PostgreSQL`/`MySQL` 写到 `:80`/`:443` Web 资产的 `product` 上）；所有检测到的栈组件、通用 Web 框架、运行时与中间件（如 `{"name":"Flask","role":"web-framework"}`、`{"name":"Gunicorn","role":"wsgi-runtime"}`、`{"name":"nginx","role":"reverse-proxy"}`、`{"name":"PostgreSQL","role":"database"}`）请统一写入 `components` 数组（并在 `content`/`recon/db` Fact 中说明详情）。
  - 非 HTTP 服务：`banner` 填原始服务响应（如 `SSH-2.0-OpenSSH_8.9p1`），`product` 填真实守护进程/服务名（如 `OpenSSH`、`Redis`、`PostgreSQL`）。
- **分类 `path` 约定**：
  - 服务/端口与组件框架指纹：`recon/fingerprint` 或 `recon/host-<name>`；
  - 发现的路由/API 文档：`recon/routes`；
  - 已排除网关诱饵/无开放端口范围：`negative/recon/ports`（外层 403/429 用 `blocked/edge`）。
