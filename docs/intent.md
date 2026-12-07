# INTENT

Suisei 是一个自动化渗透测试框架。

## 设计原则

- **事实只增不改。** 一条 Fact 一旦确认就不可变。状态变化用新 Fact 表达，而不是修改或删除旧的。
- **因果与组织分离。** 图（Fact /
  Possibility）回答 "为什么"，树（Fact.path）回答 "在哪"。两者各自独立维护，互不推导。
- **单一写入者。** 主 Agent 是 Fact 图的唯一写入者。Subagent 只产出候选，由主 Agent 校验后落图。
- **Agent 无状态。** Subagent 不共享内部记忆，只通过 Fact 图协作。协调靠共享状态，不靠直接通信。
- **一切可追溯。** 每条 Fact 都能回答：谁发现的、基于哪些 Fact、属于哪个 Asset。
- **完成由 checker 判定，不由 Agent 自评。**
  checker 可以是程序化验证器，也可以是独立的评判 Agent，但必须独立于产生候选事实的那个 Agent。

## 轻量化

Suisei 设计时应该考虑根据不同场景的部署方便性，包括可选的沙箱配置、数据库后端等。

- 如果用于比赛托管环境，需要一个简单的部署，可能不需要沙箱和 heavy 的数据库后端。
- 核心依赖保持在一个可执行文件 + 一个数据库文件内，不引入常驻中间件。
- 沙箱是可选增强：默认在宿主环境直接跑 Agent，需要隔离时再挂容器，但是需要做不同任务间的隔离。
- 隔离降级必须是显式的：隔离层不可用时要么退到更弱的内核层（Landlock），要么退到受限命令
  白名单并记录告警，不能静默变成"无隔离运行"。

## 自动化

支持编写插件，适配多个平台（如 CTF 平台自动获取题目、自动管理容器、自动 Solve、自动提交 Flag 等）

插件的边界应当清晰，只暴露平台差异，不侵入核心模型：

- **输入侧插件**：题目获取、目标下发、资产发现（产出 Asset 与初始 Fact）。
- **输出侧插件**：Flag 提交、结果上报、容器编排与回收。
- **核心**：Task → Fact 图 → Agent 协作，与平台无关。

## 测试结构

项目（Project）- 任务（Task）- 资产（Asset）

项目可能包含多个任务，支持多任务并行。

比如，项目可能对应着一场 CTF Game / 一次渗透，而任务是其中的一道题/一条资产线。

**Task 是一道题或一条资产线**，它是独立的问题实例，有自己的起点（Origin）和终点（Goal），也是 Fact 图的作用域。多个 Task 之间不共享 Fact，互不干扰，可以并行推进。

**Asset 是渗透测试时的目标**。Asset 属于 Project，可被多个 Task 共享（如一场渗透里的同一批主机）；Fact 通过引用 Asset 说明 "这条信息说的是哪个目标"。

## 知识模型

### 起点与终点（Origin / Goal）

每个 Task 有**一个 Origin** 和**一组 Goal**。

- **Origin**：任务的出发点。一道 CTF 题是"目标主机 + 附件"，一次渗透是"已知的入口 IP 段"。
- **Goal**：任务要达成的终点。**一个 Task 可能有多个 Goal**——一场渗透可能要拿下多台主机，一道题可能有多个 flag。每个 Goal 是独立的判定目标，单独被满足、单独被封口。

Origin 和 Goal 与普通 Fact 同构（同样的不可变、只增规则），但语义被保留：**它们是给定的边界，不是推导出来的结论。**
Origin 没有来源，Goal 没有来源——两者都由外部（题目、插件、人工）写入，不由任何 Possibility 产出。

Goal 可以被一条 Possibility 指向，但**每个 Goal 至多一条**——那条封口边。Task 完成的条件是**所有 Goal 都被满足**；一个 Task 可以只完成了一半（拿到了 flag1 但没拿到 flag2），此时 Task 仍在进行中，只是部分 Goal 已封口。

**Goal 自带 checker。** 这是 Suisei 与 Cairn 最重要的一处分歧：

Cairn 的 Goal 是一段自然语言描述，完成与否由 Agent 自己判断——某个 Agent 读图后认为"这些事实已经够了"，就调用 complete 声明完成。这在通用问题求解场景合理，因为没有外部裁判。

但 Suisei 面对的是 CTF 题目和资产，**完成是可判定的**——或者至少是可以交给一个独立裁判来判定的。checker 有三种形态：

| checker 形态 | 判定方式                                                         | 适用                                                      |
| ------------ | ---------------------------------------------------------------- | --------------------------------------------------------- |
| **程序化**   | 调用注册在插件里的验证函数，或调用平台 API                       | CTF flag 提交校验、导出数据结构校验、目标连通性验证       |
| **LLM 评判** | 由一个独立的评判 Agent 读 Goal 描述与候选证据，给出通过 / 不通过 | 语义化目标，如"已取得 host-C 的 shell"、"已导出 admin 表" |
| **人工**     | 由外部标记                                                       | 托管环境里由裁判或人工确认                                |

**checker 的结果是权威的，Agent 自己的判断不是。**
无论 checker 是程序还是 LLM，它都**独立于产生候选事实的那个 Agent**——评判者不能是自证者。这条约束对 LLM 评判尤其重要，否则它只会附和。

**LLM 评判必须给出明确判定标准。**
否则评判者会倾向于确认而非审查。判定标准由 Goal 描述与 Task 的目标语境提供，并要求评判者输出**理由**——理由本身要被记为 Fact，这样评判过程可审计。

这一条决定了 Suisei 的探索终止方式：

- checker 通过 → 该 Goal 封口，产生一条指向它的 Possibility；全部 Goal 通过则 Task 完成。
- Agent 认为达成但 checker 不通过 →
  **不封口**，把失败的判定也记为 Fact（"提交 flag{abc} 被判错"、"judge 认为现有证据不足以证明已取得 host-C 的 shell"），继续探索。这条 Fact 本身就是高价值信息——它排除了一个方向。

**checker 的判定本身也要留痕。**
无论是程序化还是 LLM，判定结果与理由都记为 Fact（"judge 判定 goal-2 已满足，理由：f012 证明已执行 id 命令"）。这样"为什么这个 Goal 算达成"永远可回溯。

**checker 不可用时降级为人工判定**，但要在 Goal 上标记验证方式是"人工"，让审计者知道这个完成结论没有自动裁判背书。这对应 Cairn 的
`reopen` 场景：完成判断有误时，由外部反馈写一条纠错 Fact 把 Task 打回进行中。

### 事实（Fact）

渗透测试中最重要的信息是事实（Fact）。

Fact 是目前可以确定的信息。Fact 满足：

- **不可变**：一旦写入不再修改。
- **只增**：状态变化用新 Fact 表达（"host-A 的 shell 已断开" 是新的 Fact，不是对旧 Fact 的修改）。
- **有来源**：每条 Fact 记录发现它的 Possibility，因此可回溯 "这个结论是基于什么得出的"。

Fact 的字段：id、内容、发现者、时间、来源 Possibility、关联 Asset、path。

**Fact 的 id 采用内容寻址**（内容哈希）。好处：

- 天然去重：两个 Subagent 独立得出完全相同的结论时，落为同一条 Fact，而不是两条噪声。
- 身份不可伪造：id 即内容，可校验。
- 天然不可变：内容变了 id 就变了，等于换了一条 Fact。

内容寻址只能识别**字面完全相同**的结论。语义等价（"host-A 有 root" vs
"host-A 已被提权"）需要另行处理，见 supervisor 的去重职责。

### 可能性（Possibility）

Possibility 是一个**探索方向**，即一条待验证的假设。它从一条或多条 Fact 出发：

```
f003 (host-A 的 root shell)  ┐
                            ├──→ Possibility: 尝试横向移动到 host-C
f009 (host-B 的数据库凭据)  ┘
```

`from`
允许多条 Fact，这是**超边**：多个已知事实共同支撑一次探索。这个语义是承重的——不能被迫选一个 "主 Fact" 而丢掉其余上下文，因为 "哪几条信息合起来推出了这个方向" 本身就是结论的一部分。

Possibility 有三种状态：

- **未认领**：`owner` 为空，等待有人接手。
- **进行中**：`owner` 指向某个 Subagent。
- **已结论**：`to` 指向一条新产出的 Fact。

其中 `to` 可以指向
**Goal**——这条 Possibility 就是封口边，该 Goal 随之满足。封口后主 Agent 不再为这个 Goal 派发新任务，但 Task 的其他 Goal 仍可继续推进；剩余 Subagent 只在全部 Goal 满足后才被终止。

**Possibility 同时是 "计划" 和 "因果边"**，这是本设计的关键取舍：

- 声明时，它是一条待执行的计划。
- 结案时，它成为图上的一条边——`from` 的那些 Fact 共同推出了 `to` 的那条 Fact。

两者共用同一条记录，因此**不存在计划与事实需要同步的问题**。一条 Possibility 结案后自动成为因果链的一部分，不需要额外动作。

### 图与树：两层结构

Fact 图（借鉴 Cairn）负责因果，Fact 树（借鉴 git）负责组织。二者是**两层**，不是两张图：

| git          | Suisei             | 作用                         |
| ------------ | ------------------ | ---------------------------- |
| commit       | Fact               | 一次确认的发现，不可变       |
| parent       | `Possibility.from` | 因果来源                     |
| commit DAG   | **Fact 图**        | 谁由谁推出                   |
| tree / path  | `Fact.path`        | 命名空间：这条信息属于哪一块 |
| branch       | 探索线             | 一条独立的推进方向           |
| ref          | 活跃探索线         | 当前正在推哪条线             |
| content hash | `Fact.id`          | 内容寻址，天然去重           |
| reflog       | 探索线历史         | 撤销与审计                   |
| diff         | 增量上下文         | 只把新增内容交给 Agent       |

**Fact.path 是分类标签，不是从因果推导出来的。** 它由发现者显式指定，例如
`recon/host-a`、`cred/db`、`lateral`。这样做是有意的：如果 path 从因果自动推导，多父超边（一条 Fact 有多个来源）就没有唯一的路径归属，两层结构立刻开始互相污染、互相需要同步。

path 的用途：

- **裁剪上下文**：给 Agent 传图时可以只传某个 path 前缀下的 Fact 子树，加上跨边界的 Fact。这让 Agent 不必每次读全图。
- **组织视图**：前端把图按 path 折叠成层次结构，避免节点变多后无法阅读。

**探索线与引用**：一条 Possibility 链构成一条探索线。Task 上有一组 ref，指向当前活跃的探索线。

- ref 让 "当前在推哪条线" 变成**显式状态**，而不是靠读全图推断。
- ref 的移动记录（reflog）保留 "哪条线被放弃、为什么放弃"，供审计和 supervisor 判断。
- 探索线之间的切换，就是 Possibility 的 `to` 指向变化。

**增量上下文**：Agent 不需要读全图。系统记录每个 Task 上一次同步的 Fact 集合，交给 Agent 的是**这次新增的 Fact 与被移动的 ref**，而不是全量。Fact 图本身保持完整——完整的是审计日志，不是每一次推理的输入。

### 通知

如果一个 Subagent 发现了一个新 Fact，那么将通知其他的 Subagents。

通知的实现是**图的变更本身**：

- 主 Agent 把新 Fact 落图、更新 ref，即完成通知。
- 尚未开始的 Subagent，在构造 prompt 时自然带上这次增量。
- 正在运行的 Subagent 在**回合边界**会收到 steer 广播的增量（见下），但那只是尽力投递：长命令执行期间送不进去。因此**单个 Subagent 任务的粒度仍要足够小**，保证它在下一轮循环重新读图。

**运行中广播（实现补充）。** 新 Fact 落图后，`Orchestrator` 会用 `session.steer()`
把它推送给同 Task 正在运行的其他 Subagent（排除发现者本人）：200ms 去抖合批，
消息带短 id 与内容预览，并提示若沿此继续则在 `basedOn` 中引用该 id。

这不违背"不直接通信"的原则：**发送方是编排器而非 Agent，内容单向只读，
且 100% 是已落图的事实**——信息的权威副本始终在图里，广播只是降低传播延迟。
Pi 的 `steer` 只在回合边界投递（当前 tool 批次结束后、下一次 LLM 调用前），
长命令运行期间送不进去，所以它是尽力投递而非保证。

## Agent 协作

Suisei 使用 Subagents 架构。由主 Agent 来负责调度 Subagents。

### 主 Agent

主 Agent 是调度者，也是 Fact 图的唯一写入者。

1. 读取 Task 的 Fact 图、活跃探索线与目标。
2. 决定要推进哪条线，声明 Possibility。
3. 派发 Subagent，构造 prompt 时带上**作用域内的 Fact 子树 + 本次增量**，而不是全图。
4. 校验 Subagent 产出的候选 Fact，确认无误后落图、更新 ref。
5. 判断 Task 是否已达成目标——**以 checker 为准**，而不是以 Agent 的判断为准。checker 通过则该 Goal 封口（产生指向它的 Possibility）；Agent 认为达成但 checker 未通过时，把失败的判定记为 Fact 并继续探索。全部 Goal 满足时 Task 完成。

### discovery-agent

用于寻找新的 Fact 及 Possibility。

它只做两件事：探索、产出候选。它不写图、不认领 Possibility、不直接通知其他 Subagent。

**它能拿到 Goal，但无权宣布达成。**
discovery-agent 的 prompt 里带着 Goal 描述和 checker 的调用方式，这样它知道"我要找的是什么"——但只有主 Agent 能执行 checker 并封口。这让 Agent 可以自己判断"我该往哪挖"，同时避免多个 Agent 各自宣称完成。

必须实时将进度写入文件中，包括：

- **当前阶段**：正在推进哪条探索线。
- **已排除方向**：试过什么、为什么排除（对应一条 Fact 或一条失败的 Possibility）。
- **证据**：原始输出所在的位置（大结果写文件，Fact 里只放结论和引用）。
- **下一步**：打算做什么。

进度文件是**过程记录，不是事实**，不进 Fact 图。它有三个用途：崩溃后可恢复；supervisor 可读以判断是否停滞；后续接手的 Subagent 不必从零开始。

采用追加式，每轮一行块：

```
## 2026-01-01 10:23:11 | recon
目标: 确认 host-A 是否存在可利用的 Web 服务
已排除: SSH 弱口令 (f012)、MySQL 匿名登录 (f013)
证据: nmap 全端口扫描结果见 /tmp/suisei/scans/host-a.xml
下一步: 尝试 8080 的 /admin 面板
```

进度文件与 Fact 图的边界：**过程中观察到的、尚未确认的一律不进图**。只有能被独立复核的结论才落为 Fact。

### supervisor-agent

监测、管理正在运行的其他 Subagent。

定时运行，一轮 loop 后结束。

- 如果发现 discoveryagents 研究方向有重合，只保留一个 discoveryagent。
- 判断 "重合" 优先用结构信号而非语义猜测：比较两条线是否指向同一个 path 前缀、`from`
  是否引用了同一批 Fact、目标 Asset 是否相同。语义判断作为兜底。
- 如果发现某个 discovery-agent 长时间没有推进，或其产出与已有 Fact 重复，终止它并回收其探索线。
- 如果发现 Task 的所有活跃探索线都已走死，重新规划探索方向。
- 如果发现 Task 的某个 Goal 迟迟无人推进，而其他 Goal 已满足，重新分配探索方向到未满足的 Goal 上。

### 信息记录

#### 资产（Asset）

资产是渗透测试时的目标。Asset 属于 Project，被 Fact 引用。Asset 本身也有状态（存活、可疑、已拿下），便于 Agent 判断投入产出。

## 与 Cairn 的差异

Suisei 借鉴 Cairn 的 Fact 图模型，但有几处不同：

- **Cairn 是服务端 + 调度器分离，Subagent 不直接写协议。**
  Suisei 的主 Agent 兼任调度者与写入者，部署更轻，代价是主 Agent 成为关键路径。
- **Cairn 的图按 Project 分区，Suisei 按 Task 分区。**
  Task 是一道题，作用域更小，图天然更轻，上下文压力更小。
- **Cairn 没有资产维度。** Suisei 的 Fact 显式引用 Asset。
- **Suisei 有 supervisor-agent。**
  Cairn 的 reason-agent 判断的是 "图该怎么走"，supervisor 判断的是 "这些 Subagent 该不该同时跑"，两者关注点不同。
- **Suisei 引入 Fact.path 与探索线引用。**
  Cairn 的图只有因果，没有命名空间与 "当前在推哪条线" 的显式状态。
- **Suisei 的 Goal 由 checker 判定，Cairn 的 Goal 由 Agent 判定。**
  这是最实质的差异：Suisei 把完成判定从图内移到了图外，交给独立的裁判——可以是程序化验证器，也可以是独立的评判 Agent，但必须独立于产生候选事实的那个 Agent。代价是需要为每类目标实现 checker；收益是完成状态可信，且失败的判定本身成为高价值 Fact。
- **Suisei 的 Task 支持多 Goal，Cairn 的 Project 只有单个 goal。**
  一场渗透要拿下多台主机时，Suisei 可以让各条探索线各自封口一个 Goal，Task 在全部 Goal 满足时才算完成。

## 参考项目

- https://github.com/oritera/Cairn
- https://github.com/BaaRai/ARTEX
