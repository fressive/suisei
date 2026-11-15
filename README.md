# Suisei

自动化渗透测试框架。

Suisei 用一张**只增不改的 Fact 图**组织整个渗透过程：Agent 的每一步探索都落成一条 Fact，
Fact 之间的因果关系由 Possibility 记录，完成判定交给独立的 checker。

设计意图见 [`docs/intent.md`](docs/intent.md)，实现规格见 [`docs/spec.md`](docs/spec.md)。

## 与 Cairn 的核心差异

Suisei 借鉴 Cairn 的 Fact 图模型，但把**完成判定从图内移到了图外**：

|          | Cairn                           | Suisei                                          |
| -------- | ------------------------------- | ----------------------------------------------- |
| 完成判定 | Agent 自己判断后调用 `complete` | 独立的 checker 判定（程序化 / LLM 评判 / 人工） |
| 判定失败 | ——                              | 记为 Fact，排除该方向，继续探索                 |
| 任务划分 | 按 Project 分区                 | 按 Task 分区，一道题一个作用域                  |
| 资产维度 | 无                              | Fact 显式引用 Asset                             |
| 上下文   | ——                              | 作用域 + 增量 + 三级裁剪，Agent 不读全图        |

**checker 的结论权威，Agent 的判断不权威。** 评判者不能是自证者 —— LLM 评判必须用独立的
session、不同的 model/provider，并且必须显式给出判定标准。

## 快速开始

```bash
pnpm install

# 创建项目和任务
pnpm -C packages/cli exec node --experimental-strip-types src/bin.ts project create "CTF 2026"
pnpm -C packages/cli exec node --experimental-strip-types src/bin.ts task create <project-id> "web 挑战" \
    --goal "拿到 flag" --kind llm --criteria "存在一条包含 flag{...} 的事实"

# 跑一轮主 Agent 循环
pnpm -C packages/cli exec node --experimental-strip-types src/bin.ts task run <task-id>

# 启动 API + Web
pnpm -C packages/cli exec node --experimental-strip-types src/bin.ts serve
```

Web 前端在 <http://127.0.0.1:4317>。

### 环境变量

| 变量                                                                 | 说明                                             |
| -------------------------------------------------------------------- | ------------------------------------------------ |
| `SUISEI_HOME`                                                        | 数据目录，默认 `~/.suisei`（数据库 + workspace） |
| `SUISEI_DB`                                                          | 数据库文件路径                                   |
| `SUISEI_AGENT_MODEL` / `SUISEI_PLANNER_MODEL` / `SUISEI_JUDGE_MODEL` | 各角色使用的 model                               |
| `SUISEI_PORT` / `SUISEI_HOST`                                        | API 监听地址                                     |

## 开发者文档

- [`docs/intent.md`](docs/intent.md) —— 设计意图
- [`docs/spec.md`](docs/spec.md) —— 实现规格
- [`docs/deployment.md`](docs/deployment.md) —— **部署**（systemd / Docker / CTF 托管环境）
- [`docs/skills/suisei-platform-plugin/`](docs/skills/suisei-platform-plugin/) ——
  **写平台插件的手册**（平台连接、任务拉取、资产发现、结果提交、checker 实现、平台测试），
  附带可复制的插件与测试模板

这些是给人读的。运行时的 agent 看不到它们 —— 所有 agent 都跑在各自的 Task
workspace（`<data_root>/tasks/<id>/workspace`，在仓库之外），仓库的文件对它们不存在。

### 部署速览

```bash
pnpm install --frozen-lockfile
pnpm -C packages/web build

export SUISEI_HOME=/var/lib/suisei
export OPENAI_API_KEY=sk-...
node packages/cli/src/bin.ts serve      # API + Web 同一进程
```

核心依赖就一个 Node 进程 + 一个 SQLite 文件，没有常驻中间件。

> ⚠️ **API 没有鉴权**（spec §9 的明确非目标）。默认绑 `127.0.0.1` 是唯一防线，
> 不要直接暴露到公网 —— 反代加 basic auth，且 SSE 需要 `proxy_buffering off`。
> 详见 [`docs/deployment.md`](docs/deployment.md) §5。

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

三条边界规则：

1. **主 Agent 是 Fact 图的唯一写入者。** Subagent 只产出候选。
2. **Subagent 之间不直接通信。** 协调一律通过 Fact 图。
3. **Checker 是完成判定的唯一权威。** Agent 的判断不封口。

## 包结构

| 包              | 内容                                         |
| --------------- | -------------------------------------------- |
| `packages/core` | Fact 图、checker、编排、上下文机制、HTTP API |
| `packages/cli`  | `suisei` 命令行                              |
| `packages/web`  | shadcn + React 前端，Cytoscape 图可视化      |

### core 内部

```
src/
  db/            SQLite schema 与连接（node:sqlite，无 ORM）
  repositories/  存储接口 + SQLite 实现
  graph/         GraphService —— 唯一写入者，不变量在此强制
  context/       作用域筛选、增量计算、三级裁剪
  agent/         Pi session 封装、结构化输出解析、进度工具
  checker/       程序化 / LLM 评判 / 人工 checker
  orchestrator/  主 Agent 循环、planner、并发限制、workspace
  supervisor/    方向重合检测、停滞检测
  api/           HTTP API + SSE
  plugins/       输入侧 / 输出侧 / checker 插件接口
```

## 核心概念

**Fact** —— 已确认的客观结论，不可变、只增。id 是内容哈希
`sha256(task_id + "\0" + content)`，天然去重、身份不可伪造。

**Possibility** —— 一个探索方向，同时是"计划"和"因果边"。声明时是计划，结案时成为图上
的一条边。两者共用同一条记录，所以计划与事实不会失配。

**Goal** —— Task 要达成的终点，一个 Task 可有多个 Goal，各自独立判定与封口。Goal 自带
checker：程序化、LLM 评判或人工。

**Fact.path** —— 分类标签（如 `recon/host-a`），由发现者显式指定，**不从因果推导**。
多父超边没有唯一的路径归属，推导会让两层结构互相污染。

**探索线与 ref** —— 一条 Possibility 链构成一条探索线，Task 上的 ref 指向当前活跃的线。
ref 移动记入 reflog，"哪条线被放弃、为什么"永远可回溯。

## 测试

```bash
pnpm -C packages/core exec vitest run
pnpm -C packages/cli exec vitest run
```

只测"失败时说明代码真的坏了"的部分：Fact id 哈希、结构化输出解析的鲁棒性、超边与 ref
的不变量、checker 的判定逻辑、上下文裁剪策略、并发限制、supervisor 判重。

代码检查（格式 + lint + 类型）：

```bash
vp check
```

端到端验证（需要凭据，会调用真实模型）：

```bash
cd packages/core
node --experimental-strip-types src/__tests__/e2e.script.ts       # 单次派发
node --experimental-strip-types src/__tests__/e2e-loop.script.ts  # 完整闭环
```

## 技术栈

TypeScript · Node ≥ 22.19 · [Pi](https://github.com/earendil-works/pi-coding-agent) SDK
（进程内，非 CLI 子进程）· SQLite（`node:sqlite` 内置）· vp (vite-plus) · shadcn + React ·
Cytoscape.js

## 非目标

- 不做多用户认证与权限系统
- 不做分布式调度
- 不做 PostgreSQL 后端（存储访问已抽象为 repository 接口）
- 不做 Pi 之外的 Agent 框架
