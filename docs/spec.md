# SPEC

Suisei 的实现规格。设计意图见 `intent.md`；本文只回答"怎么建"。

## 1. 技术栈

| 项       | 选择                                    | 约束                                        |
| -------- | --------------------------------------- | ------------------------------------------- |
| 语言     | TypeScript                              | Node ≥ 22.19（Pi 的最低要求）；Bun 可选     |
| 构建     | vp（vite-plus）                         | monorepo，`vp` 负责 workspace / 构建 / 任务 |
| LLM 框架 | Pi（`@earendil-works/pi-coding-agent`） | 用 SDK，不用 CLI 子进程                     |
| 前端     | shadcn + React                          | 单页应用                                    |
| 数据库   | SQLite                                  | 单文件、零运维，见 §1.2                     |
| 版本控制 | Git                                     | 小步 commit，见 §1.3                        |

**Pi 的版本约束**：Pi 明确不提供 sub-agents 与 plan mode（"Pi ships with powerful defaults but skips
features like sub-agents and plan
mode"）。**Subagent 编排层完全由 Suisei 自建**，这是既定前提而非技术选型。

### 1.1 为什么用 Pi SDK 而不是 CLI

Pi 有三种集成面，Suisei 只用第一种：

| 方式                              | 进程边界 | 结论                                                                         |
| --------------------------------- | -------- | ---------------------------------------------------------------------------- |
| **SDK**（`createAgentSession()`） | 进程内   | ✅ 采用。Suisei 本身是 TS/Node，进程内可直接拿事件流、工具回调、session 控制 |
| RPC（`--mode rpc`）               | 子进程   | 备选。仅当需要跨语言或强进程隔离时启用                                       |
| CLI（`-p` / `--mode json`）       | 子进程   | 不采用。需自行解析输出、无法拿到结构化事件                                   |

### 1.2 数据库

`intent.md`
强调轻量化：核心依赖保持在一个可执行文件 + 一个数据库文件内，不引入常驻中间件。因此**只实现 SQLite**。

- 存储访问全部经由 `repositories/` 目录下的接口定义，便于将来替换，但**现在只有一个实现**。
- 不引入 ORM。用手写 SQL + 轻量映射层，避免 ORM 的隐式行为干扰 append-only 语义。
- 结构化字段（如 `assets.meta`）存 JSON 字符串而非 JSONB。

### 1.3 版本控制

- 单一仓库，monorepo 结构（`packages/core`、`packages/cli`、`packages/web`）。
- 每个功能 / fix 小步 commit，commit message 遵循 Conventional Commits。
- 不提交构建产物；数据库文件、`dispatch` 配置、凭据一律进 `.gitignore`。

### 1.4 测试策略

**只做必要的单元测试，不做 unit test abuse。**

| 该测                                 | 不该测                               |
| ------------------------------------ | ------------------------------------ |
| Fact id 哈希计算                     | Pydantic 式的字段校验                |
| 结构化输出解析（鲁棒性是真实风险点） | TypeScript 的类型检查（交给 tsc）    |
| 超边操作、ref 移动的不变量           | 简单的 getter / 映射函数             |
| checker 的判定逻辑                   | SQLite 的 CRUD（用真实库跑集成测试） |
| 上下文裁剪策略                       | 第三方库本身                         |

判断标准：**这个测试失败时，说明代码真的坏了**。不测"实现细节正确"，只测"行为契约正确"。

## 2. 系统边界

```
┌──────────────────────────────────────────────────────────────┐
│                         Suisei Core                          │
│                                                              │
│  ┌────────────┐   声明/认领   ┌──────────────────────────┐  │
│  │ 主 Agent   │◄─────────────►│   Fact 图 (DB)          │  │
│  │ Orchestrator│              │   唯一真相源              │  │
│  └─────┬──────┘               └───────────▲──────────────┘  │
│        │ 派发任务                            │ 增量读取        │
│        ▼                                    │                │
│  ┌─────────────────────────────┐           │                │
│  │ Subagent Runtime            │           │                │
│  │  ├─ discovery-agent (Pi)    │───────────┘                │
│  │  └─ supervisor-agent (Pi)   │                            │
│  └─────────────────────────────┘                            │
│                                                              │
│  ┌────────────────────────────────────────────────────────┐  │
│  │ Plugins: 输入侧(题目/资产) │ 输出侧(提交/编排) │ Checker│  │
│  └────────────────────────────────────────────────────────┘  │
└──────────────────────────────────────────────────────────────┘
```

**三条边界规则**（来自 `intent.md`）：

1. **主 Agent 是 Fact 图的唯一写入者。** Subagent 只产出候选。
2. **Subagent 之间不直接通信。** 协调一律通过 Fact 图。
3. **Checker 是完成判定的唯一权威。** Agent 的判断不封口。

## 3. 核心数据模型

### 3.1 表结构

以下以 SQLite 语法书写。

```sql
-- 项目：一场比赛 / 一次渗透
CREATE TABLE projects (
    id            TEXT PRIMARY KEY,
    title         TEXT NOT NULL,
    created_at    TEXT NOT NULL
);

-- 任务：一道题 / 一条资产线。Fact 图的作用域。
CREATE TABLE tasks (
    id            TEXT PRIMARY KEY,
    project_id    TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    title         TEXT NOT NULL,
    status        TEXT NOT NULL DEFAULT 'active',   -- active | stopped | completed
    created_at    TEXT NOT NULL
);

-- 目标：Task 要达成的终点。一个 Task 可有多个 Goal，各自独立判定与封口。
CREATE TABLE goals (
    id            TEXT PRIMARY KEY,
    task_id       TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    description   TEXT NOT NULL,                     -- Goal 的人类可读描述
    checker_kind  TEXT NOT NULL,                     -- programmatic | llm | manual
    checker_name  TEXT,                              -- programmatic: 插件注册的验证器名；llm: 评判配置名
    criteria      TEXT NOT NULL DEFAULT '',          -- LLM 评判的判定标准（见 §6.3）
    satisfied     INTEGER NOT NULL DEFAULT 0,        -- 0/1
    satisfied_at  TEXT,
    satisfied_by_fact_id TEXT REFERENCES facts(id),   -- 封口这条 Goal 的 Fact（判定结论本身）
    created_at    TEXT NOT NULL
);

-- 资产：渗透目标。可被多个 Task 共享。
CREATE TABLE assets (
    id            TEXT PRIMARY KEY,
    project_id    TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    kind          TEXT NOT NULL,                      -- host | domain | url | service | credential
    name          TEXT NOT NULL,                      -- 1.2.3.4 / example.com
    meta          TEXT NOT NULL DEFAULT '{}',          -- JSON 字符串（非 JSONB，见 §1.2）
    state         TEXT NOT NULL DEFAULT 'unknown'     -- unknown | alive | suspicious | compromised
);

-- 事实：已确认的客观结论。不可变，只增。
CREATE TABLE facts (
    id            TEXT PRIMARY KEY,                   -- 内容哈希（见 §3.2）
    task_id       TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    content       TEXT NOT NULL,
    path          TEXT NOT NULL,                      -- 命名空间，如 recon/host-a
    asset_id      TEXT REFERENCES assets(id),
    origin        TEXT NOT NULL,                      -- 'agent' | 'external' | 'system'
    discovered_by TEXT,                               -- 发现者标识
    created_at    TEXT NOT NULL
);

-- 可能性：探索方向。同时是计划与因果边。
CREATE TABLE possibilities (
    id            TEXT PRIMARY KEY,
    task_id       TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    description   TEXT NOT NULL,
    creator       TEXT NOT NULL,                      -- 'main-agent' | 'supervisor' | ...
    owner         TEXT,                               -- NULL = 未认领
    claimed_at    TEXT,
    last_seen_at  TEXT,                               -- 保活时间戳
    to_fact_id    TEXT REFERENCES facts(id),           -- 结案后指向产出的 Fact
    created_at    TEXT NOT NULL,
    concluded_at  TEXT
);

-- 超边：一个 Possibility 可由多条 Fact 共同支撑。
CREATE TABLE possibility_sources (
    possibility_id TEXT NOT NULL REFERENCES possibilities(id) ON DELETE CASCADE,
    task_id        TEXT NOT NULL,
    fact_id        TEXT NOT NULL REFERENCES facts(id) ON DELETE CASCADE,
    PRIMARY KEY (possibility_id, fact_id)
);

-- 探索线：一条 Possibility 链构成一条线。
CREATE TABLE branches (
    id            TEXT PRIMARY KEY,
    task_id       TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    name          TEXT NOT NULL,
    head_fact_id  TEXT REFERENCES facts(id),           -- 当前前沿
    state         TEXT NOT NULL DEFAULT 'active',      -- active | abandoned | done
    created_at    TEXT NOT NULL,
    updated_at    TEXT NOT NULL
);

-- ref：当前活跃的探索线。显式的"在推哪条线"。
CREATE TABLE refs (
    task_id       TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    name          TEXT NOT NULL,                      -- 'frontier' | 'alt-xxx'
    branch_id     TEXT NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
    updated_at    TEXT NOT NULL,
    PRIMARY KEY (task_id, name)
);

-- reflog：ref 移动记录。撤销与审计。
CREATE TABLE reflog (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id       TEXT NOT NULL,
    ref_name      TEXT NOT NULL,
    from_branch   TEXT,
    to_branch     TEXT NOT NULL,
    reason        TEXT,
    at            TEXT NOT NULL
);
```

### 3.2 Fact 的 id 是内容哈希

```
id = sha256(task_id + "\0" + content)
```

**为什么**：

- **天然去重** —— 两个 Subagent 独立得出字面相同的结论，落为同一条 Fact，而不是两条噪声。
- **身份不可伪造** —— id 即内容，可校验。
- **天然不可变** —— 内容变了 id 就变了，等于换了一条 Fact。

**边界**：内容哈希只能识别**字面完全相同**的结论。语义等价（"host-A 有 root" vs
"host-A 已被提权"）识别不了，交给主 Agent 落图时的语义判重兜底（见 §5.3）。

**`task_id` 参与哈希**：不同 Task 里内容相同的结论应当是两条独立的 Fact，不应跨任务去重。

**Goal 的特殊之处**：每个 Goal 的保留 Fact 是 Task 创建时写入的，`content`
即 Goal 描述，因此它的 id 也是确定的。多 Goal 各自一条，id 互不相同。

### 3.3 不变量

以下规则由数据层强制，不是约定：

1. `facts` 只增不改。状态变化 = 新 Fact。
2. `possibilities.to_fact_id` 一旦非空不可再改。结案即终态。
3. `facts.path`
   由发现者显式指定，**不从因果推导**。多父超边没有唯一路径归属，自动推导会导致两层结构互相污染。
4. `origin` / `goal` 是保留 Fact：`path` 分别为 `__origin__` /
   `__goal__`，由 Task 创建时写入，不由任何 Possibility 产出。**每个 Goal 一条**，`content`
   即 Goal 描述。
5. 一个 Goal 至多被一条 Possibility 指向。被指向即该 Goal 满足（`goals.satisfied = 1`）。
6. Task 状态 `completed` 当且仅当其全部 Goal 均满足。主 Agent 负责维护这个不变量。
7. Possibility 的 `from` 至少一条 Fact。

### 3.4 Workspace 布局

```
<data_root>/
  tasks/
    <task-id>/
      workspace/            ← Task 级工作区
        <agent-key>/        ← 每个 Subagent 独立的 cwd
          artifacts/        ← 该 Subagent 自己的产物目录
      progress.log          ← 进度文件（实时追加）
      artifacts/            ← Task 级共享产物：大结果、扫描输出、dump 文件
```

不同 Task 的 workspace 互不可见，同一 Task 内的并发 Subagent 也各有独立 cwd，
只有 `artifacts/` 是 Task 内共享的。共享资产通过 `assets` 表引用，不通过文件系统共享。

沙箱在内核层强制这一边界：兄弟 Task 的目录、平台数据库与模型凭据都不在 Subagent
的可见路径内（见 §4.2）。

## 4. 执行模型

### 4.1 Subagent 生命周期

```
主 Agent 决定推进某条 Possibility
    │
    ├─▶ 认领：possibilities.owner = <agent-id>, last_seen_at = now
    │
    ├─▶ 构造 prompt（见 §5）
    │
    ├─▶ 启动 Pi session（SDK，进程内）
    │      └─ 事件订阅：message_update / tool_execution / agent_settled
    │
    ├─▶ Subagent 探索
    │      ├─ 写进度文件（intent.md 要求，实时追加）
    │      └─ 产出候选 Fact（见 §4.3）
    │
    ├─▶ 超时 / 中止 / 崩溃 → 释放 Possibility（owner = NULL），不落 Fact
    │
    └─▶ 成功 → 主 Agent 校验候选 → 落图 → 结案 Possibility → 更新 ref
```

**关键点：Subagent 崩溃时不留半成品。** 候选 Fact 在主 Agent 校验通过前不写入 `facts`
表。Subagent 的进度文件保留现场，供后续接手者参考，但不进图。

### 4.2 隔离与并发

Subagent 的 Shell 命令在三层防护下运行，实现见 `packages/core/src/agent/sandbox-tools.ts`：

| 层 | 机制 | 作用 |
| --- | ---- | ---- |
| 1 | Node 路径与命令前置检查 | 始终生效：把 Subagent 限制在自己的 Task 工作区 / 共享 artifacts 内；强制命令超时；禁止后台常驻进程 |
| 2 | `bubblewrap` 挂载命名空间 | 内核级遮蔽 `suisei.db`、日志、框架源码与**兄弟 Task / 并发 Subagent 目录** |
| 3 | `landlock-exec`（Landlock LSM） | 不依赖命名空间，在受限容器里仍可用的内核级白名单；未列出的路径一律拒绝 |

第 2、3 层在运行时探测，按强度顺序选择 `bwrap` → `landlock`。两层都不可用时**不会静默裸跑**：
Shell 命令退化为「受限命令白名单 + 仅限工作区内路径」，并在服务日志中记录当前生效的隔离层。

Landlock 规则是**并集**语义，因此白名单只精确授予 Subagent 自己的
`workspace/<agentKey>` 与 `artifacts`；平台数据根、兄弟 Task、平台数据库、模型凭据
一律不授予。未被任何规则覆盖的路径由内核直接拒绝，所以 glob、相对路径、符号链接
都无法绕过——这是命令字符串黑名单做不到的。

**容器部署需要 `bwrap` 的命名空间权限**（`compose.yml` 的 `security_opt`），否则
第 2 层不可用、只剩第 3 层兜底。详见 `docs/deployment.md` §7。

**不做 Docker Sandboxes / OpenShell / Gondolin**：那三种需要常驻守护进程或 micro-VM，与 `intent.md`
的"轻量化、不引入常驻中间件"冲突。

**任务间隔离**由工作目录布局（§3.4）与上述内核层共同保证。

**并发上限**（三层）：

| 层级        | 配置                       | 默认 | 作用                       |
| ----------- | -------------------------- | ---- | -------------------------- |
| 全局        | `maxConcurrentSubagents`   | 4    | 全局同时运行的 Subagent 数 |
| 单 Task     | `maxConcurrentPerTask`     | 2    | 防止一个 Task 吃掉全部配额 |
| 单 provider | `maxConcurrentPerProvider` | 2    | 避免打爆 API 限流          |

provider 维度的限制很重要：多个 Subagent 打同一个 provider 的同一把 key 会直接触发限流。实现上按 provider 名分组，而非按 worker 名。

### 4.3 Subagent 如何把 Fact 交回来

三条路径，按可靠性排序：

**(a) 结构化输出（主路径）。** Subagent 的最后一轮回复必须是约定格式的 JSON：

```json
{
  "facts": [
    { "content": "host-A 存在可利用的 Web 服务", "path": "recon/host-a", "asset": "host-a" }
  ],
  "possibilities": [
    { "from": ["f001"], "description": "尝试用 Web 服务拿到 shell", "path": "lateral/host-b" }
  ]
}
```

主 Agent 解析后**逐条校验**（内容非空、path 合法、asset 存在、from 的 Fact 存在）再落图。任一条不合法则整批丢弃并记日志 —— 宁可少一条，不可脏一条。

解析需要鲁棒：LLM 常在 JSON 前后输出解释文字。参考 Cairn 的做法（`output_parser.py`）：先整体解析 → 再试
`json` 围栏块 → 最后逐个 `{` 位置用 `raw_decode` 扫描。

**落图顺序**：Fact 必须先写入，再校验 Possibility。Subagent 汇报的新方向往往引用它**本轮刚产出**的
Fact；若先校验，这些引用无法解析，整条方向会被丢弃 —— agent 的推理链就此从图上消失。
Fact 的 id 是 `sha256(task_id + "\0" + content)` 的纯函数，agent 拿到 `task_id` 即可自行推算出
新事实的 id，从而用自己刚发现的事实作为新方向的依据。

事实引用支持三种形式：完整 id、id 前缀（prompt 中显示的就是前 8 位）、以及事实内容的一个片段
（最后兜底，仅在恰好匹配一条时采用）。无法解析的引用必须记为 rejected 并给出原因，不得静默丢弃。

**(b) 进度文件（旁路）。** 实时追加的过程记录，格式见
`intent.md`。**它不是 Fact 来源**，只用于恢复现场和 supervisor 判断停滞。

**(c) 工具回调（可选）。** 若需要 Subagent 在探索途中即时提交中间结论，可注册 Pi 工具
`submit_fact`。但它只是"提交候选"，落图仍由主 Agent 执行 —— 不违反单一写入者原则。

**为什么不主要用 (c)**：每次落图都要过 LLM 一轮，慢且贵，且引入了 Subagent 直接写图的风险。(a) 在 Subagent 结束时一次性交付，成本最低。

## 5. 上下文机制

这是 Suisei 最需要设计对的部分。`intent.md` 的核心诉求是：**Agent 不必读全图**。

### 5.1 三种上下文来源

给 Subagent 的 prompt 由三部分组成：

| 部分       | 内容                                                               | 预算     |
| ---------- | ------------------------------------------------------------------ | -------- |
| **作用域** | 与当前 Possibility 相关的 Fact 子树（按 path 前缀筛 + 沿因果回溯） | 固定上限 |
| **增量**   | 自上次同步以来新增的 Fact                                          | 固定上限 |
| **指令**   | Goal 描述、当前 Possibility 描述、约束                             | 小       |

### 5.2 增量的正确算法

**不要用 Cairn 那种"数 Fact 数量做 diff"的办法** —— 那是启发式，会有误报和漏报。

正确的增量：

```
1. 读 Possibility 的 from Fact 集合
2. 沿 possibility_sources 回溯，得到因果上相关的 Fact 集合
3. 减去该 Subagent 上次已见到的 Fact 集合
4. 差集就是增量
```

每个 Subagent 记录自己"已见到的 Fact 集合"（存 Fact id 列表，或用最后一次同步的水位线）。

**Pi 的 session 游标在这里只能作辅助。** Pi 的 session 是 append-only entry 树，RPC 提供
`get_entries` 带 `since` 游标 —— 传上次见到的最后一个 entry id，只拿之后的新条目。但在 Route B 下 Pi
session 只是**执行痕迹**，不是事实层：

- Pi 的 compaction 会摘要掉早期消息，所以 session 里**不是**完整历史。
- 事实的权威副本在 Suisei 的 Fact 图里。
- 增量必须从 Fact 图算，不能从 Pi session 算。

### 5.3 三级裁剪策略

按重要性从高到低，超预算时从低到高砍：

1. **保留**：当前 Possibility 的直接来源 Fact、Goal 描述、当前 Possibility 描述。
2. **压缩**：沿因果回溯的祖先 Fact —— 只保留每条路径上最近的 N 条 + 路径摘要。
3. **丢弃**：path 无关的 Fact。

**语义去重**：落图前主 Agent 检查候选 Fact 与已有 Fact 的语义等价（不只是哈希相同）。主 Agent 落图时上下文里就有相关 Fact，判重成本低。

### 5.4 Pi 侧 compaction 的配合

Pi 自己有 compaction 机制（`contextTokens > contextWindow - reserveTokens`
时自动摘要）。这压缩的是**单个 session 内的对话历史**，与 Suisei 的 Fact 图裁剪是两层不同的东西：

- Pi compaction：管一个 Subagent 跑很久时自己的上下文。
- Suisei 裁剪：管"给 Subagent 注入什么外部知识"。

两者叠加，不冲突。

## 6. Goal 与 Checker

### 6.1 统一接口

三种 checker 形态（程序化 / LLM 评判 / 人工）实现同一个接口。`goals.checker_kind` 决定用哪个实现。

```typescript
interface GoalChecker {
  /** checker 唯一名字。programmatic 时对应插件注册的验证器；llm 时对应评判配置 */
  name: string;
  /** 验证某个 Goal 是否达成 */
  verify(ctx: CheckContext): Promise<CheckResult>;
}

interface CheckContext {
  task: Task;
  goal: Goal; // 待判定的 Goal
  facts: Fact[]; // 本 Task 的全部 Fact
  assets: Asset[];
  /** 提交候选答案（如 flag 字符串），由 checker 决定如何使用 */
  candidate: string | null;
}

interface CheckResult {
  passed: boolean;
  /** 判定理由。无论是程序化还是 LLM，都必须给出——理由会被记为 Fact */
  reason: string;
  /** 可选：checker 判定达成时产出的 Fact 内容（如 flag 值本身） */
  factContent?: string;
}
```

**checker 的结果权威，Agent 自己的判断不权威。** 见 `intent.md`。

### 6.2 三种实现

**(a) 程序化 checker** —— 插件注册的验证函数。

```typescript
interface ProgrammaticChecker extends GoalChecker {
  /** 调用平台 API 或执行验证动作，返回是否通过 */
  verify(ctx: CheckContext): Promise<CheckResult>;
}
```

CTF flag 提交校验、导出数据结构校验、目标连通性验证都属于这一类。

**(b) LLM 评判 checker** —— 由一个**独立于探索 Agent**
的评判 Agent 读 Goal 描述、判定标准与候选证据，给出通过 / 不通过。

```typescript
interface LlmJudgeChecker extends GoalChecker {
  /** 判定标准。缺省时评判者会倾向于确认而非审查 */
  criteria: string;
}
```

**关键约束：评判者不能是自证者。**
评判 Agent 必须与产生候选事实的 discovery-agent 是不同的 session，最好是不同的 model/provider，否则它只会附和。

**必须要求输出理由。** `reason` 记为 Fact，评判过程可审计。没有理由的 LLM 判定不可信。

**必须显式提供判定标准。** `goals.criteria`
由 Goal 创建时写入，或由插件提供。没有标准的 LLM 评判不可用 —— 它只会说"是的，看起来对"。

**(c) 人工 checker** ——
`checker_kind = 'manual'`。由外部标记满足，用于托管环境里由裁判或人工确认的场景。

### 6.3 调用时机

- Subagent 报告"我认为已达成" → 主 Agent 取候选答案 → 调用该 Goal 的 checker
  → 通过则封口该 Goal，未通过则**把失败的判定记为 Fact 并继续探索**。
- 主 Agent 自己的判断也可触发一次 checker（兜底，避免 Subagent 漏报）。
- **多 Goal 场景**：每个 Goal 独立判定、独立封口。Task 在全部 Goal 满足时转
  `completed`。部分 Goal 满足时 Task 仍为 `active`。

### 6.4 判定留痕

无论是程序化还是 LLM，判定结果与理由都记为 Fact：

```
Fact: "judge 判定 goal-2 已满足，理由：f012 证明已执行 id 命令"   path: validation/goal-2
Fact: "提交 flag{abc} 被判错"                                    path: validation/ctf-001
```

**失败的判定本身是高价值信息** —— 它排除了一个方向，且必须排除第二次。

注意这与 Fact 的"不可变 + 只增"原则不冲突：判定结论是**新的** Fact，不是对已有 Fact 的修改。

### 6.5 判定与 Fact 的先后顺序

顺序很重要，不能颠倒：

```
1. checker 通过
2. 先把判定结论写成一条 Fact（path = validation/<goal-id>）
3. 再让这条 Fact 作为 to_fact_id 封口对应 Possibility
4. goals.satisfied = 1
```

**必须先写 Fact 再封口 Possibility。** 因为 `possibilities.to_fact_id` 有外键约束指向
`facts`，顺序反了会写不进去。

## 6.6 确定性推进层

LLM 负责判断，但"某类事实蕴含下一步"不是判断，是规则。把这类规则留在模型里，
表现为「拿到了凭据却从不使用」「反复重试已排除的方向」。所以推进分成两条腿：

**chain-rules（纵深推进，`orchestrator/chain-rules.ts`）。** 每次 commit 后扫描本轮新事实，
按**内容形状**（不是题目专有字符串）匹配规则，确定性地 declare 后续 Possibility：

| 事实形状 | 派生的方向 |
| --- | --- |
| 凭据（口令/密码/hash/爆破成功） | 用这组凭据登录已发现的服务 |
| 已持有的会话（登录成功/拿到 cookie） | 在已认证身份下枚举 |
| 命令/代码执行（RCE/回显/uid=） | 收割 flag + 看网卡准备横向 |
| 任意文件/数据库读取 | 用同一手法直接读 flag 与凭据文件 |
| 新主机/新网段 | 对新目标侦察 |

三条纪律：**幂等**（该 Fact 已被任何 Possibility 引用则不重复声明）、
**有上限**（每批默认 3 条，等于派发宽度）、**只提议**（不封口、不 conclude、不 claim）。
creator 标记为 `chain-rules`，与 agent 自报的方向可区分。

注意规则必须区分「看到登录页」与「拿到会话」——前者不是认证身份，
据此派生"在已认证身份下枚举"会造出一条无法执行的线（开发中真实踩到）。

**coverage（广度覆盖，`orchestrator/coverage.ts`）。** 把事实与方向按漏洞族
（侦察/认证/注入/文件/RCE/认证后枚举/收割/横向/边界绕过）归为
open / tried / untried 三态，渲染进 planner prompt 与 discovery prompt。
关键产出是 **untried 清单** —— planner 看不到它时，无法区分"没人碰过的新面"
与"试过并已排除的旧面"，于是反复重提已花掉的方向。

## 6.7 重复提交与提示的抑制

**flag 候选过滤（`orchestrator/flag-candidates.ts`）。** 多 Goal 任务上，
兜底判定按 Goal 逐次运行，一条 flag Fact 可能在同一轮被提交多次、下一轮再提交。
`validation/*` 命名空间下的 Fact 就是"已判定"的记录（接受与拒绝都算），
据此跳过重复候选。只把 `flag{...}` 形式视为 flag，避免把普通叙述误判。

**提示闸门（`plugins/hint-policy.ts`）。** hint 按 `hint_cost_radio` 扣该题整体得分，
不可撤销。因此它被设计成最后手段：只有**已花够轮次**（默认 ≥2）且**该题分值够高**
（默认 ≥300）才放行，且已取过的题不再取。闸门失败方向是"宁可拒绝" ——
拒绝只多花力气，放行错了就是白丢分。操作者可用 `--yes` 显式越过。

## 7. 插件接口

三类插件，边界清晰，不侵入核心模型。

### 7.1 输入侧插件

```typescript
interface InputPlugin {
  /** 拉取待办任务 */
  fetchTasks(): Promise<TaskSpec[]>;
  /** 解析目标，产出资产与初始 Fact */
  discoverAssets(task: TaskSpec): Promise<{ assets: AssetSpec[]; facts: FactSpec[] }>;
}
```

### 7.2 输出侧插件

```typescript
interface OutputPlugin {
  /** 提交答案（flag / 成果） */
  submit(task: Task, candidate: string): Promise<SubmitResult>;
  /** 上报进度事件，供 UI 展示 */
  report?(event: ProgressEvent): void;
}
```

### 7.3 Checker 插件

见 §6.2。checker 本质上是输出侧插件的一个特化 —— 它验证而不是提交。**若某个平台的 submit
API 本身就是 checker**（提交返回对/错），则 checker 可直接复用 submit 实现，不必写两遍。

### 7.4 插件注册

插件在进程启动时注册到两张全局表：

```
checker name → GoalChecker          (programmatic)
llm judge name → LlmJudgeChecker   (llm)
```

`goals.checker_name` 存名字，运行时按 `goals.checker_kind` 查对应的表。`manual`
类型不需要注册，由外部直接标记满足。

## 8. 前后端契约

### 8.1 API

```
GET    /api/projects                     项目列表
GET    /api/projects/:pid/tasks          任务列表
GET    /api/tasks/:tid                   任务详情（含图数据）
POST   /api/tasks                        创建任务（含 Goals）
PATCH  /api/tasks/:tid/status            active | stopped | completed
POST   /api/tasks/:tid/goals/:gid/check  手动触发某个 Goal 的 checker
GET    /api/tasks/:tid/graph             图快照（前端可视化）
GET    /api/tasks/:tid/events            SSE 事件流
```

### 8.2 图数据形态

前端可视化需要一次拿到全部：facts、possibilities、assets、branches、refs、goals。

```typescript
interface TaskGraph {
  facts: Array<Fact & { assetId: string | null }>;
  possibilities: Array<Possibility & { sources: string[] }>;
  assets: Asset[];
  branches: Branch[];
  refs: Ref[];
  goals: Goal[];
}
```

**未认领的 Possibility 在前端渲染成幻影节点**（因为没有 `to_fact_id`
没有终点，拓扑布局画不出来）—— 参考 Cairn 的做法。

**已满足的 Goal 渲染成区别于未满足的样式**，让"还差什么"一眼可见。

### 8.3 实时更新

SSE 推送事件，主 Agent 落图时广播：

```typescript
type GraphEvent =
  | { type: "fact_added"; fact: Fact }
  | { type: "possibility_added"; possibility: Possibility }
  | { type: "possibility_concluded"; possibility: Possibility; fact: Fact }
  | { type: "ref_moved"; ref: Ref; reason: string }
  | { type: "goal_satisfied"; goal: Goal; fact: Fact }
  | { type: "task_status"; status: TaskStatus }
  | { type: "log"; level: "info" | "warn" | "error"; message: string };
```

**不推送全量图**。前端收到事件后局部更新，避免每条 Fact 都重传整个图。

### 8.4 前端技术栈

shadcn + React。图可视化用 Cytoscape.js（Cairn 已验证可行）。布局引擎备 dagre / elk。

**Cairn 的教训**：节点变多后布局会退化。建议按 `Fact.path`
分组折叠，默认只展开当前活跃探索线及其邻域。

## 9. 非目标

明确不做的事，避免范围蔓延：

- **不做多用户认证与权限系统。** 单机/单团队使用。
- **不做分布式调度。** 单 Suisei 实例。多实例并发调度同一份图需要额外的租约协议，暂不支持。
- **不做 PostgreSQL 后端。** 只有 SQLite。将来需要时再实现 repository 的第二个后端。
- **不做 Pi 的 MCP 集成**（Pi 有
  `createMcpExtension()`）。Suisei 自己就是 MCP 场景的实现者，再套一层 MCP 意义不大。
- **不做 Pi 之外的其他 Agent 框架。** 换框架的收益不足以抵消重写编排层的代价。

## 10. 实现顺序

按依赖关系，每步可独立验证：

1. **骨架**：monorepo + SQLite schema + repositories + 类型定义。
2. **Fact 图读写**：落 Fact、声明/认领/结案 Possibility、超边、ref 移动。
3. **Pi 集成**：单个 Pi session 跑通，结构化输出解析。
4. **主 Agent 循环**：读图 → 决策 → 派发 → 落图 → 更新 ref。
5. **上下文机制**：作用域筛选 + 增量 + 三级裁剪。
6. **Checker**：统一接口 + 程序化 checker + 失败记 Fact + 先写 Fact 再封口的顺序。
7. **多 Goal**：goals 表 + 独立封口 + Task 完成不变量。
8. **LLM 评判 checker**：独立评判 session + 判定标准 + 理由留痕。
9. **并发与隔离**：三层上限 + 工作目录隔离。
10. **supervisor-agent**：结构信号判重 + 停滞检测。
11. **前端**：图可视化 + SSE。
12. **插件**：输入侧/输出侧各接一个真实平台。

**1–4 是最小可用闭环**：单 Task、单 Subagent、无 checker、SQLite、无前端。跑通之后先验证"Agent 探索 →
Fact 落图 → 图增长"这个循环，再往上加。

## 11. 待确认

- [ ] checker 与平台 submit API 是否同一套 —— 实现时按平台实际决定。
- [ ] Fact 的语义去重由主 Agent 落图时顺手做，还是单独一个环节。
- [ ] LLM 评判 checker 用哪个模型？是否要与探索 Agent 用不同 provider 以保证独立性。
