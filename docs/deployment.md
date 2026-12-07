# 部署 Suisei

Suisei 的部署目标是 `intent.md` 里那条约束：**核心依赖保持在一个可执行文件 + 一个数据库文件内，不引入常驻中间件。**

实际落地就是：

- 一个 Node 进程（`suisei serve`），同时提供 API 和 Web 前端
- 一个数据目录，里面是 SQLite 数据库 + 各 Task 的 workspace
- 凭据从环境变量读

没有 Redis、没有 Postgres、没有消息队列、没有守护进程。

---

## 1. 前置条件

| 项     | 要求                                                                                                |
| ------ | --------------------------------------------------------------------------------------------------- |
| Node   | **≥ 22.19**（`node:sqlite` + 类型剥离都需要；Node 22.18+/23.6+ 起默认剥离 TS 类型）                 |
| 包管理 | pnpm ≥ 10（构建用；运行时不需要）                                                                   |
| 工具链 | [vp](https://viteplus.dev)（vite-plus）：`vp build` / `vp check` / `vp test` / `vp run` / `vp exec` |
| 凭据   | 至少一个 provider 的 API key，或 Pi 的 `~/.pi/agent/auth.json`                                      |
| 端口   | 默认 4317                                                                                           |

> **为什么不需要 `tsx` / `ts-node`**：CLI 的入口是 `.ts` 文件，靠 Node 内置的类型剥离直接跑。
> Node 22.19 以下需要显式加 `--experimental-strip-types`。

---

## 2. 构建

```bash
git clone <repo> suisei && cd suisei
pnpm install --frozen-lockfile

# 构建 Web 前端（CLI 会自动 serve 它）
vp build              # 等价于 vp run -r build，跑所有有 build 脚本的包
# 或者只构建 web：
vp -C packages/web build
```

产物：

```
packages/web/dist/          ← 静态前端
packages/core/src/          ← TS 源码，直接由 Node 剥离执行
packages/cli/src/bin.ts     ← 入口
```

**不提交构建产物**（`.gitignore` 已排除 `dist/`），部署时现构建。

---

## 3. 配置

全部通过环境变量，没有配置文件。

### 必需

```bash
export OPENAI_API_KEY=sk-...        # 或其他 provider，见下表
# 或 ANTHROPIC_API_KEY / DEEPSEEK_API_KEY / ...
```

Pi 支持的 provider 与对应环境变量：

| provider   | 环境变量                                  |
| ---------- | ----------------------------------------- |
| openai     | `OPENAI_API_KEY`                          |
| anthropic  | `ANTHROPIC_API_KEY`                       |
| deepseek   | `DEEPSEEK_API_KEY`                        |
| google     | `GEMINI_API_KEY` / `GOOGLE_CLOUD_API_KEY` |
| groq       | `GROQ_API_KEY`                            |
| mistral    | `MISTRAL_API_KEY`                         |
| openrouter | `OPENROUTER_API_KEY`                      |
| xai        | `XAI_API_KEY`                             |
| …          | 见 `pi-ai` 包内各 provider 定义           |

也可以用 OAuth：把 `~/.pi/agent/auth.json` 挂进容器即可。

### 建议

```bash
export SUISEI_HOME=/var/lib/suisei          # 数据目录：数据库 + workspace
export SUISEI_PORT=4317
export SUISEI_HOST=127.0.0.1                # 默认只听本机，见下方"安全"
```

### 按角色分模型（推荐）

不同角色用不同 model，可以省钱也能避免同质化：

```bash
export SUISEI_AGENT_MODEL=openai/gpt-5-mini      # 探索 agent：量大
export SUISEI_PLANNER_MODEL=openai/gpt-5          # planner：决策，要准
export SUISEI_JUDGE_MODEL=anthropic/claude-opus-4-8   # judge：独立评判
```

**judge 建议用不同 provider。** spec §6.2 要求"评判者不能是自证者"—— judge 和探索
agent 用同一个 model 时，judge 倾向于附和。不同 provider 更稳妥。

### 全部环境变量

| 变量                            | 默认                      | 说明                           |
| ------------------------------- | ------------------------- | ------------------------------ |
| `SUISEI_HOME`                   | `~/.suisei`               | 数据目录（数据库 + workspace） |
| `SUISEI_DB`                     | `<SUISEI_HOME>/suisei.db` | 数据库文件路径                 |
| `SUISEI_WEB_ROOT`               | 自动探测                  | Web 前端目录                   |
| `SUISEI_AGENT_MODEL`            | Pi 默认                   | 探索 agent 的 model            |
| `SUISEI_PLANNER_MODEL`          | Pi 默认                   | planner 的 model               |
| `SUISEI_JUDGE_MODEL`            | Pi 默认                   | judge 的 model                 |
| `SUISEI_PROVIDER`               | —                         | provider 级并发限制的分组键    |
| `SUISEI_PORT`                   | `4317`                    | API 端口                       |
| `SUISEI_HOST`                   | `127.0.0.1`               | 监听地址                       |
| `SUISEI_TOOLS_FILE`             | `/tools.txt`              | 单文件工具参考手册（注入系统提示词） |
| `SUISEI_TOOLS_DIR`              | —                         | 可选：分场景工具手册目录覆盖   |
| `CTF_API_URL` / `CTF_API_TOKEN` | —                         | 平台插件（示例实现）           |

---

## 4. 启动

```bash
# 通过 vp（开发/测试环境）
vp -C packages/cli run serve

# 生产环境直接用 node —— 入口是 .ts，靠 Node 的类型剥离执行，
# 不需要 tsx/ts-node
node packages/cli/src/bin.ts serve
```

启动后：

- API：<http://127.0.0.1:4317/api/...>
- Web：<http://127.0.0.1:4317/>

一次进程同时提供两者，不需要分别部署。

### 常用命令

```bash
suisei project list                       # 列项目
suisei task create <prj-id> "题目名" \
    --goal "拿到 flag" --kind programmatic --checker ctf-submit
suisei task run <task-id> --rounds 5      # 跑主 Agent 循环
suisei task show <task-id>                # 看图的现状
suisei goal check <task-id> <goal-id> --result "flag{...}"
suisei platform fetch                     # 从 CTF 平台拉题
```

---

## 5. 安全

### API 没有鉴权

**这一点必须知道**：Suisei 的 API 没有任何鉴权 —— 没有 token、没有 session、没有 CORS
白名单。默认绑 `127.0.0.1` 是唯一防线。

这不是疏忽，是 spec §9 的明确非目标："不做多用户认证与权限系统"。但它意味着：

> **绝对不要把 `SUISEI_HOST=0.0.0.0` 直接暴露到公网。**

任何能访问该端口的人都能创建任务、读取全部 Fact 图、调用 checker。数据图里含有渗透过程的
全部中间产物（目标地址、凭据、漏洞细节）。

### 正确做法：反代 + 基本认证

```nginx
server {
    listen 443 ssl;
    server_name suisei.example.com;

    auth_basic           "Suisei";
    auth_basic_user_file /etc/nginx/suisei.htpasswd;

    location / {
        proxy_pass http://127.0.0.1:4317;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;

        # SSE 需要关闭缓冲，否则事件流会被攒着不发
        proxy_buffering off;
        proxy_read_timeout 3600s;
    }
}
```

`proxy_buffering off` 很重要 —— SSE 增量推送（`/api/tasks/:id/events`）靠它实时到达前端。

### 数据目录

`SUISEI_HOME` 里含全部敏感数据（数据库 + workspace 里的扫描结果、dump 文件、凭据）。
目录权限建议 `0700`。

---

## 6. systemd

```ini
# /etc/systemd/system/suisei.service
[Unit]
Description=Suisei
After=network-online.target

[Service]
Type=simple
User=suisei
Group=suisei
WorkingDirectory=/opt/suisei

Environment=SUISEI_HOME=/var/lib/suisei
Environment=SUISEI_HOST=127.0.0.1
Environment=SUISEI_PORT=4317
Environment=SUISEI_AGENT_MODEL=openai/gpt-5-mini
Environment=SUISEI_PLANNER_MODEL=openai/gpt-5
# 凭据单独放，不要写进 unit 文件
EnvironmentFile=/etc/suisei/env

ExecStart=/usr/bin/node packages/cli/src/bin.ts serve

Restart=on-failure
RestartSec=5
# agent 跑长时间任务，给足时间
TimeoutStopSec=60
KillSignal=SIGINT

# 加固
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=/var/lib/suisei

[Install]
WantedBy=multi-user.target
```

```bash
# 凭据文件
install -m 600 /dev/null /etc/suisei/env
echo 'OPENAI_API_KEY=sk-...' >> /etc/suisei/env

# 数据目录
install -d -m 700 -o suisei -g suisei /var/lib/suisei

systemctl daemon-reload
systemctl enable --now suisei
journalctl -u suisei -f
```

---

## 7. Docker

```dockerfile
# Dockerfile
FROM node:22-alpine AS build
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY packages/core/package.json packages/core/
COPY packages/cli/package.json packages/cli/
COPY packages/web/package.json packages/web/
RUN pnpm install --frozen-lockfile
COPY . .
RUN vp -C packages/web build

FROM node:22-alpine
WORKDIR /app
COPY --from=build /app ./
ENV SUISEI_HOME=/data
EXPOSE 4317
VOLUME ["/data"]
# 只听容器内，靠端口映射对外
ENV SUISEI_HOST=0.0.0.0
CMD ["node", "packages/cli/src/bin.ts", "serve"]
```

```yaml
# docker-compose.yml
services:
  suisei:
    build: .
    ports:
      - "127.0.0.1:4317:4317" # 注意绑本机，不要 0.0.0.0
    volumes:
      - suisei-data:/data
    environment:
      OPENAI_API_KEY: ${OPENAI_API_KEY}
      SUISEI_AGENT_MODEL: openai/gpt-5-mini
      SUISEI_PLANNER_MODEL: openai/gpt-5
    restart: unless-stopped

volumes:
  suisei-data:
```

```bash
docker compose up -d
```

### 一键构建与远程部署

`scripts/build-and-deploy.sh` 负责构建镜像、传到远端并重启远端服务：

```bash
# 流式传输（无 registry）
scripts/build-and-deploy.sh --remote user@host

# registry 模式：只传发生变化的层
scripts/build-and-deploy.sh --remote user@host --registry registry.example.com/suisei
```

两种模式的差别：

| 模式 | 传输方式 | 一次代码改动的传输量 |
| --- | --- | --- |
| 流式（默认） | `docker save \| zstd \| ssh docker load` | 整个镜像（runtime 约 2 GB） |
| registry | `docker push` + 远端 `docker pull` | 只有变化的层（约 130 MB） |

registry 按内容寻址存储层，未变化的层远端已有，不会重复下载。发布时同时打两个 tag：
`<tag>`（默认取 git 短 SHA）与 `latest`，远端按 `<tag>` 精确拉取。

镜像 ref 可用 `SUISEI_IMAGE_REF` / `SUISEI_SANDBOX_IMAGE` 覆盖，部署脚本会自动传入。

### 在远端自建 registry

如果远端没有可用的 registry，可以在远端起一个只监听回环地址的私有 registry，
再通过 SSH 隧道推送。两边用的 ref 完全一致（都是 `localhost:5000/...`），
registry 不暴露到网络：

```bash
# 在远端启动 registry（幂等）
scripts/registry-up.sh --remote user@host

# 用这个地址发布（脚本会自动开 SSH 隧道）
scripts/build-and-deploy.sh --remote user@host --registry localhost:5000/suisei
```

`registry-up.sh` 做的事：

- 在远端跑一个 `registry:2` 容器，`-p 127.0.0.1:5000:5000`，`--restart unless-stopped`
- 存储落在具名卷 `suisei-registry`，registry 重启后镜像仍在
- 轮询 `/v2/` 直到 registry 响应，并打印可用的发布命令

引用 registry 时如果地址以 `localhost` 或 `127.0.0.1` 开头，部署脚本会自动建立
SSH 隧道（`ssh -N -L`）把本地端口转发到远端回环地址，推送结束后关闭隧道。
用远端 IP 或域名时则直连，不需要隧道。

registry 里会累积历史镜像层，需要定期清理：

```bash
ssh user@host 'docker exec suisei-registry \
  bin/registry garbage-collect /etc/docker/registry/config.yml'
```

### 数据卷

| 卷 | 内容 |
| --- | --- |
| `suisei-data` | SQLite 数据库与 Task workspace |
| `suisei-pi` | Pi 的配置与凭据 |
| `suisei-vollection` | 离线漏洞库（首次启动时从镜像内压缩包解出，之后一直复用） |

`suisei-vollection` 让 1.2 GB 的漏洞库不必随每次部署重传：镜像里只放压缩包，
首次启动解到卷里，之后重建容器都不影响。

### 容器里跑 agent 的注意事项

agent 要执行渗透命令（nmap、curl、python），所以：

- 基础镜像里需要相应工具。`node:22-alpine` 没有，建议换 `debian:bookworm-slim` 并自行安装
- **不要用 `--privileged`** —— 需要的是普通容器 + 必要的工具，不是特权
- 任务间隔离由 Suisei 在内核层保证（每个 Task 独立 workspace，见 spec §4.2），不需要额外的容器隔离
- spec §4.2 明确不做 Docker Sandboxes / OpenShell / Gondolin —— 那些需要常驻守护进程

#### Subagent 沙箱需要的容器权限

Subagent 的 Shell 命令跑在内核隔离层里（spec §4.2）。两层防护按强度依次探测：
`bubblewrap`（挂载命名空间）→ `landlock-exec`（Landlock LSM）。要让第一层可用，容器需要：

```yaml
security_opt:
  - seccomp=unconfined
  - apparmor=unconfined
  - systempaths=unconfined
```

- `seccomp` / `apparmor`：`bwrap` 需要创建 user + mount 命名空间，默认的 Docker seccomp 与
  AppArmor profile 会拦掉 `clone(CLONE_NEWUSER)`
- `systempaths=unconfined`：让 `bwrap` 能挂载**私有** procfs。缺这一项时只能绑定宿主
  `/proc`，那样 Subagent 能读到平台进程的 `/proc/1/environ`（含模型凭据），不可接受

`compose.yml` 已包含以上配置。镜像里同时预装了 `landlock-exec`，作为受限容器下的兜底：
它不需要命名空间，因此在这三项权限缺失时仍能保证跨 Task 与凭据不可读。

验证当前生效的隔离层：

```bash
docker exec suisei bwrap --unshare-user --bind / / --proc /proc --dev /dev \
  --unshare-pid --die-with-parent -- true && echo "bwrap 可用"
docker exec suisei /usr/local/bin/landlock-exec --selftest
```

### 密码字典（credential wordlists）

镜像自带一套分层的口令/用户名/设备默认凭据字典，agent 可直接用于 `john` 离线破解与
`hydra` 在线定向验证：

```
/usr/share/wordlists/
├── onelistforall*.txt          # Web 路径词表（仅供 ffuf，勿用于爆破）
├── passwords/                  # 每行一个口令
├── usernames/                  # 每行一个用户名
├── default-creds/              # `user:pass` 设备与厂商默认凭据
└── ctf-micro/                  # 轻量 CTF 专项词表（paths/passwords/usernames/sqli/lfi/flag_hunting）
```

对应的环境变量：`PASSWORD_WORDLISTS`、`USERNAME_WORDLISTS`、`DEFAULT_CREDS_LIST`、`CTF_MICRO_WORDLISTS`。

词表由 `scripts/install-wordlists.sh` 从 SecLists 与 `FishCodeTech/muteki`（`ctf-micro`）拉取，**按 commit + 每个文件自身的
sha256 双重固定**，上游改写会让构建直接失败而不是悄悄换内容。

默认不装完整 rockyou（1430 万条 / 约 53MB），因为它与平台「无依据不爆破、限定词表规模」
的约束相冲突。需要时按构建参数开启：

```bash
docker build --build-arg WITH_FULL_ROCKYOU=1 -t suisei:latest .
```

更新上游 pin（SecLists 变了时）：

```bash
SECLISTS_COMMIT=<new-sha> sh scripts/install-wordlists.sh --refresh
# 把输出的 manifest 贴回 scripts/install-wordlists.sh 的 MANIFEST
```

### 工具参考手册（`tools.txt`）

运行时内置工具与词表清单合并保存在仓库根目录的 `tools.txt` 中，容器构建时通过
`COPY tools.txt /tools.txt` 拷入并设置 `SUISEI_TOOLS_FILE=/tools.txt`。

主进程在启动 Subagent 时直接将其注入静态 System Prompt 前缀（走跨任务 KV 缓存），
Subagent 无需额外花费 `read` 工具调用轮次去按需读取手册。如需自定义，可通过
`SUISEI_TOOLS_FILE` 指向替换文件。

---

## 8. CTF 托管环境

`intent.md` 提到托管场景需要"简单的部署，可能不需要沙箱和 heavy 的数据库后端"。
这个场景下最小部署是：

```bash
# 单进程 + 单文件
export SUISEI_HOME=/tmp/suisei
export OPENAI_API_KEY=sk-...
node packages/cli/src/bin.ts serve
```

SQLite 单文件、不需要独立数据库服务，符合"不引入常驻中间件"。

如果托管环境需要每个 Task 独立容器（题目之间隔离），用**输入侧插件**下发目标，
不要在插件里做容器编排 —— spec §7 的边界是：插件只暴露平台差异，容器编排属于输出侧
插件的职责，核心模型不感知。

---

## 9. 备份

数据目录里只有两类东西：

```
<SUISEI_HOME>/
  suisei.db          ← Fact 图（唯一真相源）
  suisei.db-wal      ← WAL 附属文件
  suisei.db-shm
  tasks/<id>/         ← workspace + 进度文件 + artifacts
```

备份数据库用 SQLite 的在线备份，不要直接 `cp`（WAL 模式下会拿到不一致的快照）：

```bash
# 需要 sqlite3 CLI
sqlite3 /var/lib/suisei/suisei.db ".backup '/backup/suisei-$(date +%F).db'"
```

> `node:sqlite` 目前没有 `backup()` 方法，所以用 Node 做备份要走
> `VACUUM INTO`（同样是 SQLite 原生的在线快照）：
>
> ```bash
> node -e "new (require('node:sqlite').DatabaseSync)('/var/lib/suisei/suisei.db').exec(\"VACUUM INTO '/backup/suisei.db'\")"
> ```
>
> 容器里如果没有 `sqlite3` CLI，用这个。

workspace 里的 artifacts 是原始输出，通常体积大且可重新生成，按需备份。

---

## 10. 排查

| 现象                                    | 原因                                                                  |
| --------------------------------------- | --------------------------------------------------------------------- |
| `Cannot find module 'node:sqlite'`      | Node < 22.5，升级                                                     |
| `ERR_UNKNOWN_FILE_EXTENSION` / 语法错误 | Node < 22.18，加 `--experimental-strip-types` 或升级                  |
| API 返回 404                            | `SUISEI_WEB_ROOT` 指向了不存在的目录；确认 `packages/web/dist` 已构建 |
| Web 页面空白                            | 前端 JS 404，检查 `packages/web/dist/assets/` 是否完整                |
| agent 报 "model not found"              | 没设 `SUISEI_AGENT_MODEL`，且 Pi 凭据里没有可用 model                 |
| 判定一直不通过                          | `criteria` 为空 —— LLM judge 没有判定标准就会偏向附和（spec §6.2）    |
| SSE 收不到事件                          | 反代开了 `proxy_buffering`，关掉                                      |
| 数据目录权限错误                        | `SUISEI_HOME` 不可写                                                  |

看日志：

```bash
journalctl -u suisei -f          # systemd
docker compose logs -f suisei   # docker
```
