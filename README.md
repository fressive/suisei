<div align="center">

# 🌠 Suisei

**面向 LLM Agent 的自动化渗透测试框架**

用一张只增不改的 **Fact 因果图**组织整场渗透，把域内探索交给多 Agent 编排，
把完成判定交给独立的 Checker —— 评判者不能是自证者。

[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Node](https://img.shields.io/badge/Node-%E2%89%A522.19-339933?logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![React](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=white)](https://react.dev/)
[![Docker](https://img.shields.io/badge/Docker-multi--stage-2496ED?logo=docker&logoColor=white)](docs/deployment.md)
[![Tests](https://img.shields.io/badge/tests-Vitest-6E9F18?logo=vitest&logoColor=white)](packages/core/src/__tests__)
[![License](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

[设计意图](docs/intent.md) · [实现规格](docs/spec.md) · [部署指南](docs/deployment.md) · [写平台插件](docs/skills/suisei-platform-plugin/)

</div>

---

## 目录

- [为什么是 Suisei](#为什么是-suisei)
- [核心特性](#核心特性)
- [架构](#架构)
- [核心概念](#核心概念)
- [快速开始](#快速开始)
- [内置技能](#内置技能)
- [命令行](#命令行)
- [部署](#部署)
- [包结构](#包结构)
- [开发与测试](#开发与测试)
- [安全须知](#安全须知)
- [非目标](#非目标)
- [许可证](#许可证)

---

## 为什么是 Suisei

Suisei 借鉴了 Cairn 的 Fact 图模型，但做了一个关键调整：**把完成判定从图内移到了图外**。

| | Cairn | Suisei |
| --- | --- | --- |
| 完成判定 | Agent 自己判断后调用 `complete` | 独立的 checker 判定（程序化 / LLM 评判 / 人工） |
| 判定失败 | —— | 记为 Fact，排除该方向，继续探索 |
| 任务划分 | 按 Project 分区 | 按 Task 分区，一道题一个作用域 |
| 资产维度 | 无 | Fact 显式引用 Asset（product / version / banner） |
| 上下文 | —— | 作用域 + 增量 + 三级裁剪，Agent 不读全图 |

> **Checker 的结论权威，Agent 的判断不权威。** LLM 评判必须使用独立的 session、
> 不同的 model/provider，并且必须显式给出判定标准 —— 否则就是自证通关。

三条不可逾越的边界：

1. **主 Agent 是 Fact 图的唯一写入者**，Subagent 只产出候选。
2. **Subagent 之间不直接通信**，协调一律通过 Fact 图完成。
3. **Checker 是完成判定的唯一权威**，Agent 的判断不封口。

---

## 核心特性

- 🧠 **多 Agent 编排** —— `Orchestrator` / `Planner` / `Supervisor` / `TaskRunner` 分层协作：
  混合 BFS+DFS 并行探索、A\* 最小成本方向选择、动态子 Agent 预算、停滞淘汰与恢复交接。
- 🗺️ **只增不改的 Fact 图** —— 每一步探索落为一条内容哈希去重的不可变 Fact，
  Possibility 同时充当"计划"与"因果边"，计划与事实不会失配。
- 💰 **软/硬双层预算** —— 时间 / 成本 / Token 各有软（轮转重置）与硬（累计止损）两档，
  配合突破事实剪枝（Breakthrough Pruning）只保留有效求解路径。
- 🧩 **按需挂载的技能库** —— 9 个专项解题 Skill（反序列化、PHP 利用链、密码喷洒、OCR…），
  由 orchestrator 按攻击面信号自动挂载，不污染无关任务的上下文。
- 📦 **按任务 Docker 沙盒** —— 每个 Task 独立容器 + workspace 挂载，叠加
  `bwrap` / `Landlock` 内核级文件系统隔离；本地与容器后端可无缝切换。
- 🧪 **基准评测** —— 内置 TSecBench 平台插件，支持批量跑分、账号切换与自动判分。
- 📊 **可视化** —— React + Cytoscape 交互式攻击路径图、任务时间线、指标对比。

---

## 架构

```
┌──────────────────────────────────────────────────────────────┐
│                      Suisei Core                              │
│                                                              │
│  ┌────────────┐   声明/认领   ┌──────────────────────────┐  │
│  │  主 Agent  │◄─────────────►│    Fact 图 (SQLite)      │  │
│  │Orchestrator│              │      唯一真相源            │  │
│  └─────┬──────┘               └───────────▲──────────────┘  │
│        │ 派发任务                            │ 增量读取        │
│        ▼                                    │                │
│  ┌─────────────────────────────┐           │                │
│  │      Subagent Runtime       │           │                │
│  │  ├─ discovery-agent (Pi)    │───────────┘                │
│  │  └─ supervisor-agent        │                            │
│  └─────────────────────────────┘                            │
│                                                              │
│  ┌────────────────────────────────────────────────────────┐  │
│  │ Plugins: 输入侧(题目/资产) │ 输出侧(提交/编排) │ Checker│  │
│  └────────────────────────────────────────────────────────┘  │
└──────────────────────────────────────────────────────────────┘
```

---

## 核心概念

**Fact** — 已确认的客观结论，不可变、只增。id 是内容哈希
`sha256(task_id + "\0" + content)`，天然去重、身份不可伪造。

**Possibility** — 一个探索方向，同时是"计划"和"因果边"。声明时是计划，结案时成为图上的一条边。
两者共用同一条记录，所以计划与事实不会失配。

**Goal** — Task 要达成的终点，一个 Task 可有多个 Goal，各自独立判定与封口。Goal 自带 checker。

**Fact.path** — 分类标签（如 `recon/host-a`），由发现者显式指定，**不从因果推导**。
多父超边没有唯一的路径归属，推导会让两层结构互相污染。

**探索线与 ref** — 一条 Possibility 链构成一条探索线，Task 上的 ref 指向当前活跃的线。
ref 移动记入 reflog，"哪条线被放弃、为什么"永远可回溯。

---

## 快速开始

**环境要求**：Node.js ≥ 22.19、pnpm 12

```bash
# 1. 安装依赖
pnpm install

# 2. 创建项目与任务
vp -C packages/cli exec node src/bin.ts project create "CTF 2026"
vp -C packages/cli exec node src/bin.ts task create <project-id> "web 挑战" \
    --goal "拿到 flag" --kind llm --criteria "存在一条包含 flag{...} 的事实"

# 3. 跑一轮主 Agent 循环
vp -C packages/cli exec node src/bin.ts task run <task-id>

# 4. 启动 API + Web
vp -C packages/cli exec node src/bin.ts serve
```

打开 <http://127.0.0.1:4317> 即可看到 Web 界面。

### 环境变量

| 变量 | 说明 |
| --- | --- |
| `SUISEI_HOME` | 数据目录，默认 `~/.suisei`（数据库 + workspace） |
| `SUISEI_DB` | 数据库文件路径 |
| `SUISEI_AGENT_MODEL` / `SUISEI_PLANNER_MODEL` / `SUISEI_JUDGE_MODEL` | 各角色使用的 model |
| `SUISEI_PORT` / `SUISEI_HOST` | API 监听地址 |

---

## 内置技能

技能按攻击面信号自动挂载，也可由 Agent 通过 `load_skill` 按需读取。

| 技能 | 场景 |
| --- | --- |
| `asset-discovery` | 资产发现、服务枚举、框架指纹 → 结构化 `asset/product/version/banner` |
| `config-path-fuzz` | LFI/文件读取下的本地配置与凭据路径爆破 |
| `password-spray-fuzz` | 口令喷洒与凭据模糊（Web / SSH / DB / 内网横向） |
| `token-usage-fuzz` | 获得 Token/JWT/API Key 后的载体探测 |
| `java-deserialization` | `ysoserial` / `java-chains` / JNDI 反序列化利用 |
| `php-exploits` | CNEXT、php://filter 链、LFI-to-RCE、Roundcube 等 |
| `linux-exploit-suggester` | 本地提权枚举与离线 PoC 构建 |
| `ocr` | 验证码与图片文字识别（`ddddocr` + `tesseract`） |
| `ghost-bits-cast-attack` | Ghost Bits 类型转换绕过 |

> 镜像内置 Kali 风格工具链（nmap / nuclei+templates / ffuf / sqlmap / hydra / john /
> subfinder / naabu / katana / httpx / dalfox / chisel / gitleaks / jwt_tool /
> enum4linux-ng / bloodyad / kerbrute / cloudfox / ysoserial-net 等），版本与 SHA256 全量校验。

---

## 命令行

```
suisei project create|list|export|import|metrics
suisei task    create|run|list|...
suisei goal    ...
suisei platform ...          # 平台插件（如 TSecBench）
suisei tsec     ...          # TSecBench 跑分
suisei vollection / nekozuki # 漏洞库与技巧库
suisei serve                 # 启动 API + Web
```

---

## 部署

```bash
pnpm install --frozen-lockfile
vp -C packages/web build

export SUISEI_HOME=/var/lib/suisei
export OPENAI_API_KEY=sk-...
node packages/cli/src/bin.ts serve      # API + Web 同一进程
```

核心依赖只有一个 Node 进程 + 一个 SQLite 文件，没有常驻中间件。

也支持 Docker 多阶段构建（`base` / `runtime` / `sandbox`）与一键构建部署脚本，
详见 [`docs/deployment.md`](docs/deployment.md)。

---

## 包结构

| 包 | 内容 |
| --- | --- |
| `packages/core` | Fact 图、checker、编排、上下文机制、HTTP API |
| `packages/cli` | `suisei` 命令行 |
| `packages/web` | React + Tailwind 前端，Cytoscape 图可视化 |

### core 内部

```
src/
  db/            SQLite schema 与连接（node:sqlite，无 ORM）
  repositories/  存储接口 + SQLite 实现
  graph/         GraphService —— 唯一写入者，不变量在此强制
  context/       作用域筛选、增量计算、三级裁剪
  agent/         Pi session 封装、结构化输出解析、Docker 沙盒、进度工具
  checker/       程序化 / LLM 评判 / 人工 checker
  orchestrator/  主 Agent 循环、planner、调度、预算、技能挂载
  supervisor/    方向重合检测、停滞检测
  api/           HTTP API + SSE
  plugins/       输入侧 / 输出侧 / checker 插件接口
```

---

## 开发与测试

```bash
vp test              # 全部包
vp -C packages/core test

vp check             # 格式 + lint + 类型
vp build             # 构建所有包（web 前端）
```

只测"失败时说明代码真的坏了"的部分：Fact id 哈希、结构化输出解析的鲁棒性、超边与 ref
的不变量、checker 的判定逻辑、上下文裁剪策略、并发限制、supervisor 判重。

端到端验证（需要凭据，会调用真实模型）：

```bash
cd packages/core
node src/__tests__/e2e.script.ts       # 单次派发
node src/__tests__/e2e-loop.script.ts  # 完整闭环
```

### 技术栈

TypeScript · Node ≥ 22.19 · [Pi](https://github.com/earendil-works/pi-coding-agent) SDK
（进程内，非 CLI 子进程）· SQLite（`node:sqlite` 内置）· vp (vite-plus) · React 19 ·
Tailwind CSS 4 · Cytoscape.js

---

## 安全须知

> ⚠️ **API 没有鉴权**（spec §9 的明确非目标）。默认绑 `127.0.0.1` 是唯一防线，
> 不要直接暴露到公网 —— 反代加 basic auth，且 SSE 需 `proxy_buffering off`。
> 详见 [`docs/deployment.md`](docs/deployment.md) §5。

- 请仅在**合法授权**的目标与环境中使用本项目。作者不对任何滥用行为负责。
- 运行时 Agent 运行在各自的 Task workspace（`<data_root>/tasks/<id>/workspace`，位于仓库之外），
  看不到仓库源码与开发者文档。

---

## 非目标

- 不做多用户认证与权限系统
- 不做分布式调度
- 不做 PostgreSQL 后端（存储访问已抽象为 repository 接口）
- 不做 Pi 之外的 Agent 框架

---

## 许可证

本项目基于 [MIT License](LICENSE) 发布。

<div align="center"><sub>Made with ❤️ for offensive-security research.</sub></div>
