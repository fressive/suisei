# Suisei 项目面试题 & 参考答

> 共 27 题：**Q1–Q14 项目深挖**，**Q15–Q20 Agent 开发通用题**，**Q21–Q27 与 Cairn / ARTEX 的对比**。
> 每题给「考察点 → 参考答 → 可能追问」。答案里的路径都能在仓库里找到对应实现，方便面试时张口就指。

---

## Part 1 · 项目深挖（14 题）

---

### Q1. 用一句话说清 Suisei 是什么？它解决的痛点是什么？

**考察点**：能不能从产品视角而不是代码视角描述项目。

**参考答**：

Suisei 是一个面向 LLM Agent 的自动化渗透测试 / CTF 框架。核心不是"让模型跑命令"，而是**解决长时间、多轮、多 Agent 探索中"上下文爆炸 + 状态丢失 + 重复劳动"**三个问题。

具体做法是：把整场渗透组织成一张**只增不改的 Fact 因果图**（SQLite 落地），主 Agent 是这个图的唯一写入者，多个 discovery Subagent 并行探索、各自只产出候选事实；最后完成判定不交给模型自觉，而是交给独立的 checker。

一句话对比（详见 **Q21–Q27** 的专题对比）：

- **Cairn**（Python / SQLite / 跨进程）：通用问题求解引擎，抽得最高——放弃领域假设，所以**没有资产维度**，完成由 agent 自评。
- **ARTEX**（Go / PostgreSQL / 单二进制）：自托管渗透平台，铺得最宽——**双图架构**（全局资产图 + 每任务探索图）+ 录制式流量证据 + 人工审批闸门，完成靠"证据可复现"。
- **Suisei**：卡在中间——保留图模型，加回**资产维度**，并把**完成判定外置给 checker**。

**可能追问**：你为什么不直接用 AutoGPT / LangGraph 那种 loop？
> 答：那些框架的 loop 是"消息历史 append"，上下文随轮次线性膨胀，且状态隐含在对话里。Suisei 把状态外化成结构化图，上下文每轮从图里**重新计算**（增量 + 作用域裁剪），所以跑 100 轮和跑 10 轮的单轮 prompt 大小是同一个量级。

---

### Q2. 为什么 Fact 用「内容哈希」做 id？这个设计换来什么、牺牲什么？

**考察点**：是否真理解内容寻址（content-addressing）的取舍。

**参考答**：

```
id = sha256(task_id + "\0" + content)
```

换来三件事（`docs/spec.md` §3.2）：

1. **天然去重**——两个 Subagent 独立得出字面相同的结论，落成同一条 Fact，而不是两条噪声。
2. **身份不可伪造**——id 即内容，可以校验。
3. **天然不可变**——内容一变 id 就变，等于换了一条 Fact。不可变性不是靠代码约束守出来的，而是数学上的。

`task_id` 参与哈希是刻意的：不同 Task 里相同结论应是两条独立 Fact，不能跨任务去重。

**牺牲**：

- 只能识别**字面完全相同**。语义等价（"host-A 有 root" vs "host-A 已被提权"）识别不了。兜底方案是 `graph/fact-dedup.ts` 里的一次 LLM 语义判重（带"防误合并硬边界"清单：不同 IP/端口/账号/Flag 一律不算重复）。
- 有一个**协作上的副作用**：Subagent 想引用"本轮刚产出的 Fact"，但它还没落图、拿不到 id。解法是让 agent 自己算——因为它知道 `task_id`，就能推出新事实的 id（`commit-candidates.ts` 里的事实先写、Possibility 后校验的顺序由此而来）。

---

### Q3. 「Possibility 同时是计划也是因果边」是什么意思？为什么这么设计？

**考察点**：这是整个项目最核心的一次数据建模取舍。

**参考答**：

`Possibility` 有三态：`owner` 为空（未认领 → **计划**）、进行中、`to_fact_id` 非空（已结案 → **因果边**）。它同时有 `from`（多条 Fact，超边）和 `to`（产出的 Fact 或 Goal）。

传统设计里，"任务队列"和"因果关系图"是两张表，需要同步，于是**永远有失配的可能**：任务做完了但边没连上，或者边连上了但任务还挂在队列里。

Suisei 让它们是**同一条记录**：声明的瞬间它是计划，结案写 `to_fact_id` 的瞬间它变成图上的边。不存在同步动作，因此不存在失配状态。

**代价**：`possibilities.to_fact_id` 一旦非空就不可再改（结案即终态），需要 `superseded_at` / `dormant_at` 这类字段来表达"这条线被替代了 / 被冻结了"，而不能直接改它。

**可能追问**：`from` 为什么允许多条（超边）？
> 答：因为"哪几条信息合起来推出了这个方向"本身就是结论的一部分。强制选一个"主 Fact"会丢掉其余上下文。比如"host-A 的 root shell" + "host-B 的数据库凭据"共同支撑"尝试横向移动到 host-C"，缺一个这条边就错了。

---

### Q4. 为什么 `Fact.path` 是「显式指定」而不是从因果图推导出来？

**考察点**：能否说清"图"和"树"两层结构的分离。

**参考答**：

项目借了 git 的隐喻：**图（commit DAG）回答"为什么"，树（path）回答"在哪"**（`docs/intent.md` "图与树：两层结构"）。

| git | Suisei |
|---|---|
| commit | Fact |
| parent | `Possibility.from` |
| tree / path | `Fact.path` |
| branch | 探索线 |
| ref | 活跃探索线（`refs` 表） |
| reflog | `reflog` 表 |

**为什么不推导**：如果 path 从因果自动推，那么一条 Fact 有多个父（超边）时就**没有唯一的路径归属**——它到底属于哪个子树？答案是"都属于"，于是树退化成图，两层结构立刻互相污染、互相需要同步。

**显式指定带来什么**：path 变成了一个纯粹的分类标签（`recon/host-a`、`cred/db`、`negative/vuln/sqli`），可以拿来做**上下文裁剪的筛选条件**（只传某个 path 前缀下的子树），也可以拿来做前端折叠视图。

**语义约定**：`__origin__` / `__goal__` 是保留路径，由 Task 创建时写入，不由任何 Possibility 产出；`negative/*` 表示已排除方向；`validation/*` 表示 checker 判定记录。

---

### Q5. Subagent 崩溃/超时的时候，会不会在图里留半成品？你怎么保证？

**考察点**：事务边界 / 失败原子性。

**参考答**：

不会。规则是 **Subagent 只产出候选，主 Agent 校验后才落图**（单一写入者原则）。

`orchestrator/dispatch()` 的执行顺序：

1. `graph.claimPossibility()` 认领，抢不到就返回 `already claimed`（防止两个调度器同时派发）。
2. 创建 Pi session，跑。
3. 超时 / 崩溃 / abort → **释放 Possibility**（`owner = NULL`），**不写任何 Fact**。
4. 成功 → `commitCandidates()` 逐条校验（内容非空、path 合法、asset 存在、from 的 Fact 可解析）→ 落图。

**关键细节**：`record_fact` 工具是例外——Subagent 可以在探索途中即时写入单条 Fact（`agent/fact-tool.ts`）。理由是原来的设计（结束时一次 dump 大批 JSON）有两个问题：图可见性延迟到运行结束、session 中途 abort 会丢掉所有没吐出来的发现。这个例外**不违反单一写入者原则**，因为写入仍走主 Agent 制定的校验函数 `recordAgentFact()`。

**进度文件是留现场的**：`progress.log` 崩溃后保留，供后续接手者参考，但它**永远不进图**——因为里面是"尚未确认的观察"。

---

### Q6. 给 Subagent 的上下文是怎么算的？为什么不用「数 Fact 条数做 diff」？

**考察点**：这是项目自称"最需要设计对的部分"。

**参考答**：

上下文由三部分组成（`context/context.ts`）：

| 部分 | 内容 | 预算 |
|---|---|---|
| **作用域** | 与当前 Possibility 相关的 Fact 子树 | 固定上限 |
| **增量** | 自该 agent 上次同步以来新增的 Fact | 固定上限 |
| **指令** | Goal 描述、Possibility 描述、约束 | 小 |

**增量必须从 Fact 图算，不能用启发式**：

```
1. 读 Possibility 的 from 集合
2. 沿 possibility_sources 反向回溯，得到因果相关集合
3. 减去该 agent 上次已见的集合
4. 差集 = 增量
```

**为什么不用"数量 diff"**：数量是启发式，必然有误报和漏报——比如中间有 Fact 被 retract，或者删除后新增导致条数不变。**也不能从 Pi session 算**：Pi 的 compaction 会摘要掉早期消息，session 不是完整历史；事实的权威副本在 Suisei 的图里。

**三级裁剪**（超预算时从低到高砍）：
1. **保留**：Possibility 的直接来源 Fact、Goal 描述。
2. **压缩**：因果祖先只保留每条路径最近 N 条 + 路径摘要（`maxAncestorsPerPath = 3`）。
3. **丢弃**：path 无关的 Fact。

默认预算：`maxScopeFacts: 40`、`maxDeltaFacts: 20`、`maxChars: 24000`。

---

### Q7. 为什么主 Agent 循环里要有一个「确定性推进层」？LLM 决策不够吗？

**考察点**：是否有 production 视角，能否讲清"什么时候该信模型，什么时候不该"。

**参考答**：

这是踩过坑之后的结论，代码注释里写得很直白（`orchestrator/chain-rules.ts`）：

> 在真实运行中，"拿到凭据却从不使用"是**最主要的失败模式**。agent 落了一组凭据 Fact，下一轮 planner 读一个扁平事实列表，然后跑到别的方向去了。凭据就一直躺在图里没人用。8 道题里同一个形状反复出现。

所以推进拆成两条腿：

**腿 1：`chain-rules.ts`（纵深推进）**——每次 commit 后扫描新 Fact，按**内容形状**（凭据 / 会话 / 命令执行 / 任意读 / 新主机）匹配规则，确定性地 declare 后续 Possibility。

三条纪律：
- **幂等**：该 Fact 已被任何 Possibility 引用过就不再声明。
- **有上限**：每批默认 3 条，等于派发宽度，避免一个话多的 agent 二十条 Fact 刷出二十条方向。
- **只提议**：不封口、不 conclude、不 claim，creator 标为 `chain-rules` 与 agent 自报的可区分。

**腿 2：`coverage.ts`（广度覆盖）**——把事实与方向按漏洞族归为 open / tried / untried 三态，渲染进 planner prompt。关键产出是 **untried 清单**：planner 看不到它时，无法区分"没人碰过的新面"和"试过并已排除的旧面"，于是反复重提已花掉的方向。

**一句话总结**："某类事实蕴含下一步"不是判断，是规则。留在模型里只会变成随机遗漏。但规则必须按**内容形状**写，不能写死题目专属字符串（这也是 `AGENTS.md` 里的硬性约束）。

---

### Q8. A* 选择器里的 g 和 h 具体是什么？为什么权重表要写死在代码里？

**考察点**：调度核心算法细节 + 工程防御性。

**参考答**：

`possibility-selector.ts` 实现加权 A*：`f(p) = g(p) + omega * h(p)`，omega 默认 1.5，**分数越低越优先**。

**g(p)（已付出成本 / 惩罚）**：
- `gChecklist`：LLM 给出的 `cost_profile` 检查表经确定性权重表折算（easy=1 / middle=3 / hard=6；needBruteforce=6.5；preconditionsMissing=18）。
- `gAncestors`：沿 `sources` 的 DAG 祖先累计的深度与 sunk cost（USD / token / 后台任务时长），但**有上限** `maxAncestorCostPenalty = 8.0`——否则一次昂贵的侦察会把后续所有廉价的利用路径压死。
- `gRetry`：二次方重试惩罚 `gamma * k^2`（gamma=2.0），第 3 次重试就是 18 分，指数级劝退。
- `gSaturation`：同一 `(asset, family)` 连续无果 3 次 → `SATURATED`，罚 30 分；但**如果有新的事实解冻（unfrozenByNewFact），惩罚不施加**。

**h(p)（启发式距离）**：`baseHeuristic = 10.0`，然后被以下因素下调：
- 强正向来源 Fact（strong = −3.0）——有明确线索的便宜。
- `goalProximity`：`direct_goal` = −2.5，`pivot` = −1.0——直通目标的便宜。
- untried 正交漏洞族。
- 继承了 breakthrough（突破）谱系的方向。

**为什么权重表写死在代码里而不是让 LLM 直接输出数字**：

> 让 LLM 输出无界的自由浮点，会导致**跨轮次分数漂移**——同一件事这一轮打 3 分下一轮打 8 分，选择器就变成了随机数。

所以让 LLM 只输出**枚举值检查表**（easy/middle/hard、strong/medium/weak），数值折算由代码里的常量表完成。这样既保留了语义先验，又保证了跨领域、跨轮次的**可比性**。

---

### Q9. 预算与并发是怎么控的？"软预算"和"硬预算"分别是什么？

**考察点**：成本控制意识——做 Agent 产品最现实的问题。

**参考答**：

**双层预算**（时间 / 成本 / Token 各有两档）：
- **软预算**：单轮内可超，到点后**轮转重置**（比如让 Task 下轮再来），FLAG 式。
- **硬预算**：**累计**、不可超，超了直接止损。

**并发三层**（`orchestrator/concurrency.ts`），每层防不同故障：

| 层 | 配置 | 默认 | 防什么 |
|---|---|---|---|
| 全局 | `maxConcurrentSubagents` | 4 | 把宿主打爆 |
| 单 Task | `maxConcurrentPerTask` | 2 | 一个 Task 吃掉全部配额 |
| 单 provider | `maxConcurrentPerProvider` | 2 | 打爆 API 限流 |

provider 维度的限制**最实用**：多个 Subagent 打同一个 provider 同一把 key，会立刻触发限流。实现上按 provider 名分组，不是按 worker 名。

**动态派发预算**（`dynamic-budget.ts`）：每轮派发上限不是常量。
- 第 1 轮故意保守（默认 1；多 flag / 多资产 / 多阶段的渗透题给 2），让简单题别浪费并行槽。
- 第 2 轮起，独立分支多 + 上轮有效率高 → 放大；单点收敛 / 零产出停滞 / 浪费成本过高 / 容器反复重启 → 缩回 1。

**止损还有两个机制**：
- `retry-handoff.ts`：Task 重新进入时编译一份**确定性交接摘要**（不是 LLM 总结），让新 planner 立刻知道已有前提和被证伪的死路，不浪费 Round 1 重新发现。
- `plugins/target-circuit-breaker.ts`：目标不可达 / 容器启动失败 / 重启预算耗尽 → 熔断，避免在死靶子上烧钱。

---

### Q10. 沙箱为什么做了三层？为什么不直接上 Docker？

**考察点**：安全隔离的真实工程权衡（这是最有故事性的一题）。

**参考答**：

**三层**（`agent/sandbox-tools.ts` / `landlock/binary.ts`）：

| 层 | 机制 | 作用 |
|---|---|---|
| 1 | Node 层路径/命令前置检查 | 始终生效：限制在自己的 Task workspace，强制超时，禁后台常驻 |
| 2 | `bubblewrap` 挂载命名空间 | 内核级遮蔽 `suisei.db`、日志、源码、**兄弟 Task 目录** |
| 3 | `landlock-exec`（Landlock LSM） | 不需要命名空间，**受限容器里仍可用**；未授予路径内核直接拒 |

**关键设计：降级必须显式。** 用 `bwrap` → `landlock` 的强度顺序探测，两层都不可用时**不会静默裸跑**，而是退化为"受限命令白名单 + 仅工作区路径"，**并在日志里记录当前生效的隔离层**。这是 `intent.md` 的硬要求：不能静默变成"无隔离运行"。

**为什么 Landlock 是必需的兜底**：容器里常常没有 `CAP_SYS_ADMIN`，`bwrap` 创不了命名空间（`compose.yml` 需要 `security_opt` 才给权限）。Landlock 是 LSM，不需要 namespace。

**为什么 Landlock 优于命令黑名单**：Landlock 的规则是**并集**语义，未覆盖的路径由内核直接拒绝——**glob、相对路径、符号链接都绕不过去**。命令字符串黑名单（比如禁 `cat /etc/shadow`）可以轻松用 `$(echo /etc/sh|awk...)` 绕过。

**为什么不直接 Docker**（其实项目也支持 Docker backend，`agent/docker-sandbox.ts`，按 Task 一容器 + workspace 挂载）：
但不做 Docker Sandboxes / OpenShell / Gondolin，因为那几个需要**常驻守护进程或 micro-VM**，与"轻量化、一个可执行文件 + 一个数据库文件、不引入常驻中间件"的部署目标冲突。

**最实际的收益**：Agent 在 workspace 里**看不到仓库源码与开发者文档**，也看不到兄弟 Task 的目录和模型凭据。

---

### Q11. Checker 的设计准则是什么？LLM 评判怎么保证不「自我背书」？

**考察点**：这是 Suisei 相对 Cairn 最重要的分歧，必须答准。（更完整的 Cairn/ARTEX/Suisei 三方对比见 **Q23**）

**参考答**：

**Cairn 的做法**：Goal 是一段自然语言描述，完成与否由 agent 自己读图判断，觉得够了就 `complete`。在通用问题求解里合理（没有外部裁判）。

**Suisei 的做法**：**checker 的结果是权威的，agent 自己的判断不是**。三种形态实现同一接口：

| 形态 | 判定方式 |
|---|---|
| 程序化 | 插件注册的验证函数 / 平台 API |
| LLM 评判 | 独立的 judge session 读证据给判定 |
| 人工 | 外部标记 |

**LLM 评判的两道保险**（`checker/llm-judge.ts`）：

1. **评判者不能是自证者**：judge 用自己的 Pi session（每次判定 fresh create），最好用不同 model / provider。
2. **必须显式提供 criteria**：`checker_kind = 'llm'` 但 `criteria` 为空直接**前置拒绝**。没有标准，judge 只会说"是的，看起来对"。

**第三个要求：必须输出 reason**，reason 本身被记为一条 Fact（`validation/<goal-id>`），判定过程可审计。

**失败判定的价值**：提交 flag 被判错 → **不封口**，把失败判定记为 Fact 继续探索。这条 Fact 是高价值信息——它排除了一个方向，且必须避免第二次提交（`flag-candidates.ts` 就是靠 `validation/*` 命名空间跳过重复候选的）。

**顺序约束（容易漏）**：`checker 通过 → 先写 Fact → 再用它作为 to_fact_id 封口 Possibility`。反了会因外键约束写不进去。

---

### Q12. Supervisor Agent 的职责是什么？为什么它和 planner 是两个 Agent？

**考察点**：多 Agent 架构的职责切分。

**参考答**：

> Cairn 的 reason-agent 回答"图该怎么走"；supervisor 回答"这些 agent 该不该同时跑"。是两个不同的问题，所以是两个 Agent。
>
> **这正是 Suisei 相对 Cairn 和 ARTEX 的独特点**——另外两家都只能控制"同时跑几个"（配额），不能判断"这两条线是不是在干同一件事"。详见 **Q24**。

`supervisor/supervisor.ts` 的 `decide()` 是**纯函数、无 I/O**（这样能直接单测，是这个模块最漂亮的地方）：

1. **方向重合检测** → 每组只保留一条，其余 terminate。
2. **停滞检测** → 认领后超过 `stallThresholdMs`（默认 10 分钟）没有心跳 → stalled。
3. **Goal 无人推进检测** → 某些 Goal 满足、某些 Goal 没人在推 → 重新分配方向。
4. **全局重规划** → 所有活跃线都死了 → `replan`。

**重合检测优先用结构信号而非语义猜测**：
- 同 path 或同 path 前缀（+0.5 / +0.4）
- `from` 引用了同一批 Fact（+0.2~0.5，按共享数量加权）
- 同一 target Asset（+0.3）

结构比较**便宜且确定性**；语义相似度只作兜底（要一次 LLM 调用，可能错）。而且有个细节：`__origin__` Fact 被排除在"共享来源"计算之外——否则所有初始 Possibility 都共享同一条 origin，会被判为全部重叠。

**灰区处理**：分数落在 `grayZoneThreshold`(0.3) ~ threshold(0.5) 之间 → 记为 `ambiguousPairs` 交给 LLM 复核。还有针对"只有 path 前缀相同"的特判：如果描述 Jaccard < 0.08，说明只是同一命名空间下完全不同的事，直接跳过。

**"只保留一条"时保留哪条**：来源 Fact 最多的（信息最充分的线），同分则最早创建的（有最多时间推进）。

---

### Q13. 你遇到过哪些「看起来对、实际是坑」的问题？举两个具体例子。

**考察点**：真实经验含量。这一题最容易区分"写过"和"跑过"。

**参考答案（真实可查的坑）**：

**坑 1：落图顺序反了，导致推理链从图上消失。**
原来先校验 Possibility 再写 Fact，但 agent 汇报的新方向**往往引用它本轮刚产出、还没落图的 Fact**——引用解析失败，整条方向被丢弃，agent 的推理链就永远进不了图。真实数据库里 **226 条 Fact 里有 170 条完全没有因果边**。
修复（`commit-candidates.ts`）：**先写 Fact，再校验 Possibility**。而且因为 Fact id 是 `sha256(task_id + content)` 的纯函数，agent 自己就能推出新事实的 id。

**坑 2：链式规则分不清「看到登录页」和「拿到会话」。**
chain-rules 里最初"认证身份"的规则写得太宽，把"发现了登录页"也匹配上了，于是派生出一条"在已认证身份下枚举"的 Possibility——但 agent 根本没有会话，这条线**无法执行**，纯粹浪费一个派发槽。
修复：规则必须按**内容形状**严格区分（登录成功/拿到 cookie/session，而不是存在登录接口）。这也是为什么规则要用 `classifyFact` 按 specificity 排序、只取第一个匹配。

**坑 3（可选补充）：Pi 的 developer role 不被所有 provider 支持。**
`llm-errors.ts` 里有一堆 `isDeveloperRoleUnsupportedError` / `markDeveloperRoleUnsupported` / `isAdaptiveThinkingRequiredError`——不同 provider 对 message role 和 thinking 参数的支持不一致，要做运行时探测 + 降级 + 覆盖标记。

---

### Q14. 这个项目如果在生产环境跑，最大的风险是什么？你会怎么改？

**考察点**：架构批判性。诚实承认边界比吹设计更好。

**参考答**：

**风险 1：API 没有鉴权。** `README` 明确写了这是 `spec §9` 的**非目标**，默认绑 `127.0.0.1` 是唯一防线。加上这个系统的能力是"跑任意 shell 命令 + 打内网"，一旦暴露就是超级 RCE。生产必须：反代 + basic auth、SSE 要 `proxy_buffering off`、容器网络隔离。

**风险 2：主 Agent 是单点关键路径。** 这也是相对 Cairn 的明确取舍——Cairn 是服务端 + 调度器分离，Subagent 不直接写协议；Suisei 让主 Agent 兼任调度者与写入者，部署更轻，但主 Agent 挂了整场就停。而且是单实例，`spec §9` 明确不做分布式调度（多实例并发调度同一份图需要租约协议）。

**风险 3：LLM 成本的方差很大。** 虽然有软/硬预算 + 动态派发，但如果一个问题族持续误判"有希望"，`gSaturation` 和熔断是最后防线。真正的问题是**预算耗尽的判定**本身依赖 LLM 的判断质量。

**风险 4：语义去重靠 LLM，偶发误合并。** 缓解是 `fact-dedup.ts` 里的硬边界清单（不同 IP/端口/账号/Flag 绝不合并）和保留路径白名单（`validation/`、`intel/`、`__*` 直接跳过）。

**我会改的优先级**：① 加 API 鉴权与审计日志（最低成本最高收益）② 把主 Agent 的"写图"抽成一个可独立重启的服务（不引分布式，只是进程解耦）③ 给预算加**按漏洞族的成本核算**，让"这个族平均烧多少钱"反过来影响 A* 的先验。

---

## Part 2 · Agent 开发通用题（6 题）

---

### Q15. 做长周期 Agent，上下文管理有几种策略？你怎么选？

**考察点**：Agent 工程的核心能力。

**参考答**：

大致四类，**不是互斥的，要分层叠加**：

1. **滑动窗口 / 尾部截断**（`selectSteppedTail` 那种"阶梯式尾部"）：便宜，但会丢早期关键约束。适合对话类。
2. **摘要压缩（compaction）**：模型自己把历史摘要成一段。**风险是有损且不可逆**——摘要会丢证据、丢否定结论。
3. **外化状态（externalized state）**：把状态放到结构化存储（图 / 任务清单 / 文件），每轮从存储**重新计算**上下文。这是 Suisei 的选择。
4. **检索（RAG 式按需拉取）**：把知识放外部，用 query 拉。

**关键原则：让"完整审计历史"和"单次推理输入"解耦。** 图本身保持完整（审计用），但每次给模型的只是"作用域 + 增量"（推理用）。

**具体取舍我踩过的**：
- 不能从 session transcript 算增量——compaction 会摘要掉早期消息，session 不是完整历史。权威副本必须在结构化存储里。
- 增量必须**从因果图算**，不能数条数（误报漏报都有）。
- 要给自己划**两级预算**：Pi 侧的 compaction 管"单个 session 跑久了"，Suisei 侧的裁剪管"给 agent 注入什么外部知识"。两个正交，叠加不冲突。

---

### Q16. 多 Agent 系统里，子 Agent 之间该不该直接通信？

**考察点**：多 Agent 架构的核心判断。

**参考答**：

**我的选择：agent 之间不直接通信，只通过共享状态协作。** 理由：

1. **通信路径是 O(n²) 的复杂度**。5 个 agent 两两通信是 10 条通道，权限、顺序、幂等全都无解。
2. **直接通信绕过了校验**。A 告诉 B 一条结论，B 直接采信，就没有人校验这条结论对不对。
3. **无法回放**。串行化的共享状态天然是一份 append-only 日志，可以回放、可以审计、可以 debug；点对点消息不能。

**但这里要澄清一个我自己踩过的认知错误**：Suisei 实际上**确实有运行中广播**。
`orchestrator.ts` 里 `queueFactBroadcast` → `flushFactBroadcast` 会把新落的 Fact
通过 **`session.steer()`** 主动注入到同 Task 正在运行的兄弟 agent（排除发现者自己）。
200ms 去抖合批，消息里带短 id / path / 内容预览，并提示“若沿此继续请在 `basedOn` 引用该短 id”。

**那它到底算不算“agent 间通信”？** 我现在的分法是这样的——这个区分很关键：

| | 点对点消息 | Suisei 的广播 |
|---|---|---|
| 发送方 | agent A | **Orchestrator（不是 agent）** |
| 内容 | A 的判断/请求 | **已校验并落图的事实，单向只读** |
| 接收方可回话吗 | 能（双向） | **不能（单向推送）** |
| 接收方可以直接采信吗 | 可能 | **不行，仍是候选，落图要过校验** |
| 可回放吗 | 不能 | **能，每次广播都是 Fact 的子集，图里有权威副本** |

所以准确的说法是：**Suisei 不做 agent 间的点对点双向通信，但做了一个“由编排器代发的、单向的、基于已校验事实的尽力投递（best-effort delivery）”。**
它的本质是**优化图的传播延迟**，不是新增一条通信拓扑——因为广播内容 100% 是图里已有的内容，没有信息是只存在于消息里的。

**这里有一个真实的设计文档不一致，面试时可以主动提**：
`docs/intent.md:182` 写的是“正在运行的 Subagent 无法被中途注入上下文，因此**单个 Subagent 任务的粒度要足够小**”。
但实现里已经有 steer 广播了（Pi 的 `steer` 语义：流式中排队，当前 tool call 批次结束后、下一次 LLM 调用前投递）。
**所以那句“粒度必须小”的约束其实已经被放宽了**——但它没有完全失效：
广播只在**回合边界**生效，跑一个 10 分钟的 bash 命令期间什么也送不进去。

**三种通知机制，按可靠性排序**：

1. **图的变更（权威）**：下一轮构造 prompt 时自然带上增量。永远不丢。
2. **steer 广播（尽力）**：降低延迟，但只作用于运行中的 agent，且受回合边界限制。
3. **progress.log（旁路）**：不是通知，是留给接手者和 supervisor 的现场。

**一个容易被追问的细节**：如何防止广播风暴 / 回声？
- **去抖合批**（200ms）：一个 agent 一口气写 20 条 Fact，只发一批。
- **`broadcastedFactIdsByTask` 去重**：同一条 Fact 对同一 Task 只广播一次。
- **排除发现者自己**：`originAgent !== recipientKey`，否则 agent 会收到自己刚写的东西。
- **终结态不广播**：`areAllTaskGoalsCovered` / `isTaskHalted` 时直接不发。

**代价**：主 agent 成为写图热点与单点。所有写入要排队，吞吐受限于一次写。这是显式接受的取舍。

---

### Q17. 怎么让 Agent 的输出可靠？系统里哪些地方要"不信任模型"？

**考察点**：生产级 Agent 的防御性设计清单。

**参考答**：

我会把"不信任模型"分成几个层次：

**① 输出格式层**
- 结构化输出解析必须**鲁棒且分层降级**：整体 JSON parse → ` ```json ` 围栏块 → 任意围栏块 → 扫每个 `{` 位置做平衡对象解码。最后这层是关键——模型经常在 JSON 前后夹一段解释。
- 解析失败要有显式错误信号（`parseError`），**不能静默当成"空结果"**。

**② 语义校验层**
- 逐条校验（内容非空、path 合法、引用可解析）。**任一条不合法则整批丢弃并记日志**——宁可少一条，不可脏一条。
- 引用解析要支持多种形式（完整 id / 前缀 / 内容片段），且**无法解析的引用必须记为 rejected 并给出原因，不得静默丢弃**。

**③ 数值层**
- **绝不让模型输出无界的数字**。让模型输出枚举（easy/middle/hard、strong/medium/weak），权重表写死在代码里。理由：模型输出的数字跨轮次不可比，会让评分变成随机数。

**④ 判定层**
- **完成判定不交给模型自评**。checker 独立，LLM judge 必须独立 session + 显式 criteria + 必须给 reason。

**⑤ 行为层**
- Agent 说"我做到了" ≠ 图上有证据。`record_fact` 的 schema 里明确写"必须是已经过命令输出、文件内容或工具返回值证实的客观事实结论，不要写入猜测或计划"。
- 反复执行同一条命令、连续工具错误、连续负向事实——都要有计数器做**死循环止损**（`dispatch()` 里的 `repeatedBashStreak` / `consecutiveToolErrors` / `toolCallsSinceLastPositiveFact`）。

---

### Q18. Agent 的成本失控有哪些常见来源？你怎么控？

**考察点**：真实做过付费 Agent 的人才有直觉。

**参考答**：

**来源**：
1. **重试风暴**：一次失败后 agent 换个说法重试同一件事，`k` 次后成本是 `k²` 量级。
2. **上下文膨胀**：每轮 append 历史，第 50 轮的 token 是第 1 轮的几十倍。
3. **并发打爆限流**：多个 agent 打同一 provider 同一 key，触发 429 后重试，成本翻倍。
4. **无效探索**：方向错了但 agent 很努力，产出全是噪声。
5. **假完成**：agent 自称完成，跑 checker 不通过，白跑。

**控制手段**：
- **二次方重试惩罚**（`gamma * k^2`）——让重试的边际成本陡增。
- **饱和惩罚 + 解冻**：同一 `(asset, family)` 连续 3 次无果 → 罚 30 分；**但如果有新事实解冻则不罚**（避免误杀）。
- **祖先成本上限**：沿 DAG 累积的 sunk cost 罚分有封顶（8.0），否则一次昂贵侦察会把后续所有廉价利用路径压死——这是很容易写错的细节。
- **三层并发上限**，尤其是 `per-provider`。
- **软/硬双层预算**：软预算轮转重置（保证公平），硬预算累计止损（保证不超支）。
- **熔断**：目标不可达/容器反复重启 → 直接停，不在死靶子上烧钱。
- **动态派发预算**：第 1 轮保守，有产出才放大，零产出就缩回。

**一个反直觉的点**：便宜的模型不一定便宜。如果便宜模型导致 3 倍轮次，总成本更高。所以区分角色用不同模型——planner 用强模型（一次决策影响后面 10 个 subagent），judge 用不同模型的强模型（独立性），探索可以用便宜些的。

---

### Q19. Agent 的「完成」怎么判定？为什么不能让 Agent 自己说完成了？

**考察点**：Agent 可靠性的哲学底线。

**参考答**：

**不能让 agent 自评**，因为：

1. **它没有动机去严格**。它的目标是"让当前这轮对话顺利结束"，说"完成了"永远比说"还差点"更容易结束。
2. **它可能真的不知道标准**。Goal 是自然语言，agent 只能按自己的理解判断。
3. **不可审计**。"agent 觉得够了"没有留下任何可复核的证据。

**我的做法（三层）**：

**① 判定外置。** 完成判定交给独立的 checker，可以是程序化验证器（最可靠）、独立 LLM judge、人工。checker 结果**权威**，agent 判断**不权威**。

**② 独立性的两道保险（针对 LLM judge）**：
- **不同的 session**：judge 每次 fresh create，不共享 agent 的对话。
- **显式的 criteria**：没标准就直接拒绝这个 Goal 的配置。judge 只会说"是的，看起来对"。
- **必须给 reason**，reason 落成 Fact，过程可审计。

**③ 失败判定也要留痕。** checker 不通过 → 不封口，把"提交 flag{abc} 被判错"记成 Fact，继续探索。**这条 Fact 是高价值信息**——它排除一个方向，并且防止重复提交同一候选。

**多 Goal 场景**：一个 Task 可以有多个 Goal，各自独立判定独立封口。拿到 flag1 没拿到 flag2 → Task 仍是 `active`。

**不可用时降级**：checker 不可用 → 降级为人工判定，但要在 Goal 上**标记验证方式是人工**，让审计者知道这个完成结论没有自动裁判背书。

---

### Q20. 如果让你重新设计这个项目，你会改什么？

**考察点**：反思能力，同时确认 Q1–Q19 你不是背的。

**参考答（诚实版）**：

**会保留的**：
- Fact 内容寻址 + 只增不改。这个决定了整个系统的可审计性和去重特性，改成可变状态会失去一切。
- "计划即因果边"的单记录设计。这是最优雅的一处，消灭了一整类同步 bug。
- 单一写入者 + agent 无状态。
- 确定性推进层与 LLM 判断的分层。

**会改的**：

1. **`Fact.path` 应该更早定成强约束。** 现在是自由字符串 + 几条保留前缀约定（`__`、`validation/`、`negative/`、`hint/`、`intel/`、`asset/`），很多下游逻辑（去重白名单、breakthrough 判定、flag 候选过滤、覆盖率归类）都在解析这个字符串。如果一开始就做成 `{namespace, segments[]}` 的结构化类型，会少很多隐式的正则依赖。

2. **主 Agent 的"写图"应该是一个可独立重启的组件。** 现在是硬绑在一个 Orchestrator 实例里，主 Agent 挂掉整场停。不需要分布式（不需要租约协议），只需要"写图服务"能独立存活、能从图重建状态。

3. **A\* 的权重应该从运行数据里学。** 现在 `COST_PROFILE_WEIGHTS` 是手调常量。有了足够多的 `agent_runs` 和 `validation` 记录，完全可以用实际"每族的成功率和平均成本"反过来校准 h(p) 的先验——这比手调准得多。

4. **语义去重应该做成异步的。** 现在是在落图路径上同步调一次 LLM，增加了写入延迟。应该先落图（哈希去重已经很好了），再把"疑似重复"作为后台任务合并——用 `superseded_at` 表达，而不是阻塞写。

5. **测试策略可以更激进一点。** 现在 `spec §1.4` 说"只做必要的单元测试，不做 unit test abuse"，实际有 78 个测试文件、9 万多行。这个方向是对的（测行为契约不测实现细节），但**端到端回归**可以做得更系统——尤其是 LLM 非确定性导致的问题，靠单测测不出来。

---

## Part 3 · 与 Cairn / ARTEX 的对比（高频追问区）

> 面试官只要认出这三个项目（都是公开的 AI 渗透 / 通用问题求解引擎），**一定会问"你和 XX 有什么不一样"**。
> 这一节把三者摊开对齐。先说结论，再说细节。

---

### Q21. 这三个项目分别是什么定位？一句话区分

**参考答**：

| | 定位 | 一句话 |
|---|---|---|
| **Cairn** | 通用问题求解引擎 | "一个 origin 一个 goal，在未知状态空间里搜路径"。渗透只是它验证过的第一个域。 |
| **ARTEX** | 自托管渗透测试**平台** | 强调 "keeps its receipts"——每个发现都绑定能证明它的真实流量证据。 |
| **Suisei** | 面向 LLM Agent 的自动化渗透**框架** | 用只增不改的 Fact 因果图组织探索，完成判定交给外部 checker。 |

**关键区别在"抽象层级"**：Cairn 抽得最高（放弃领域假设，所以没有资产维度、没有角色）；ARTEX 铺得最宽（把渗透测试的完整工作流——资产图、流量证据、人工审批、复测——全做进来）；Suisei 卡在中间：**保留图模型，但加回领域维度（Asset）并把完成判定外置（Checker）**。

**技术栈对比**（这类细节一问就能验真伪）：

| | Cairn | ARTEX | Suisei |
|---|---|---|---|
| 语言 | Python ≥3.12 | Go 1.26 | TypeScript 5.9 / Node ≥22 |
| 存储 | SQLite | PostgreSQL | SQLite（`node:sqlite`，无 ORM） |
| LLM 接入 | Claude Code / Codex / Pi | Anthropic / OpenAI 兼容 / Ollama | Pi SDK（进程内，不用 CLI 子进程） |
| 部署形态 | Server + Dispatcher 双进程 | 单 Go 二进制（内嵌 Next.js）+ 多个容器 | 单 Node 进程 + 一个 SQLite 文件 |
| 许可证 | AGPLv3（商用需授权） | 开源 | MIT |

**可能追问**：为什么 Cairn 用 Python 而 Suisei 用 TS？
> 答：Cairn 的 worker 后端是 Claude Code / Codex / Pi 的 **CLI 子进程**，Python 只做编排，语言边界不重要。Suisei 选 **Pi SDK 进程内**，因为要直接拿事件流、工具回调和 session 控制——同一进程同一语言最省事。代价是绑定 Pi 生态（`spec §9` 把"支持 Pi 之外的框架"列为非目标）。

---

### Q22. 同样是 Fact 图，三个项目的建模有什么本质差异？

**考察点**：这是最有区分度的一题。三家都用「Fact」，但**没有一个一样**。

**参考答**：

**先看三家的核心原语**：

```
Cairn:   Fact / Intent / Hint        （三个原语，Hint 是人工注入通道）
ARTEX:   goal / intent / fact / finding / hint
         分两张图：资产图（全局共享）+ 探索图（每任务）
Suisei:  Fact / Possibility / Goal / Asset / Branch(ref/reflog)
         一张图 + 一层树（path）
```

**差异一：计划与事实是两条记录还是一条？**

- **Cairn**：`Intent` 和 `Fact` 是**两张表**。Intent 有 `from`（来源 Fact 列表）和 `to`（结案后指向的 Fact）。这已经是相当接近的设计了——但仍需要"intent 结案时写 to"这个两步动作。
- **ARTEX**：同样是 `intent` 和 `fact` 分开，用 `spawns / yields / derived_from / proves` 四种**显式命名的边**串起来。表达力更强（能区分"派生出"和"证明"），但边类型多了，一致性约束也多。
- **Suisei**：**同一条记录**。`Possibility` 声明时是计划，写 `to_fact_id` 后就是因果边。所以不存在"计划和事实需要同步"这个问题。

**差异二：资产（Asset）放在哪？**

- **Cairn**：**没有资产维度**。因为它抽得太高——通用问题求解里没有"主机"这个概念的通用对应物。
- **ARTEX**：做得**最重**。资产图是**全局共享、跨任务**的独立图（`root_domain / subdomain / ip / service / app / endpoint`），父子和去重键**由程序计算，agent 只提交原始观察**。再用 `exploration_anchors(node_id, asset_id)` 把两张图连起来，并顺带算出**资产测试覆盖率**。
- **Suisei**：资产属于 **Project**、可被多个 Task 共享，Fact 通过 `asset_id` 引用。粒度比 ARTEX 粗（`host / domain / url / service / credential` 五种 kind + JSON `meta`），但比 Cairn 多这一维。

> **这里值得主动说一句**：ARTEX 的"资产图全局共享 + 程序计算去重键"其实比 Suisei 更严格。Suisei 的 `asset-enricher.ts` / `asset-intel-sync.ts` 是在做类似的富化，但去重不如它彻底。这是我认可 ARTEX 更强的一点。

**差异三：作用域是怎么切的？**

- **Cairn**：按 **Project** 分区。Project 就是一场 CTF / 一次渗透。
- **ARTEX**：按 **Task** 分探索图 + 全局共享资产图。
- **Suisei**：按 **Task** 分区（一道题 / 一条资产线）。比 Cairn 更细——**图天然更轻，上下文压力更小**，这是明确的设计理由。

**差异四：有没有"当前在推哪条线"的显式状态？**

- **Cairn / ARTEX**：没有。靠读全图 + planner 判断。
- **Suisei**：有 `branches` + `refs` + `reflog` 三张表。**这是借 git 的地方**。好处是"哪条线被放弃、为什么"永远可回溯，且"当前活跃线"是显式状态而不是靠推断。

---

### Q23. 完成判定这一块，三家差别有多大？

**考察点**：这是 Suisei 自称"最重要分歧"的地方，必须答得比别人更细。

**参考答**：

**Cairn —— Agent 自己判。**

Goal 就是一条特殊的 Fact（id 字面就是 `"goal"`）。探索型 Intent 结案时 `to_fact_id` 指向产出的 Fact；**完成型 Intent 的 `to_fact_id` 直接指向 `'goal'`**——也就是"我用这些事实封口了 goal"。服务端会校验：已完成项目必须有且仅有一条 `to_fact_id = 'goal'` 的 Intent。

所以 Cairn 的完成判定是：**reason worker 读图 → 认为目标达成 → 写一条封口 Intent**。没有外部裁判。

> 这在 Cairn 的语境下是**对的**：它做的是通用状态空间搜索，很多问题（一道数学证明、一个逻辑谜题）本来就**没有可判定的 oracle**，硬塞一个 checker 反而不通用。

**ARTEX —— 有 `prove_goal` 和证据分级。**

ARTEX 的 finding 带 **POE 等级、verification 状态和 note**，并且规定：**只有绑定了 proof/response 且有逐字证据引用时，finding 才算是 `verified`**。还有独立的 `retester` agent 复跑，记录"仍可复现 / 已修复 / 无法确认"。

这是一条**介于两者之间**的路：不做抽象 checker 接口，但把「证据强度」做成一等公民。对渗透测试来说这其实很聪明——真实世界里"拿下主机"往往没有干净的 API 能验证，但"有没有能复现的请求响应"是可判定的。

**Suisei —— checker 接口 + 独立性约束。**

三种形态统一接口（`checker/types.ts`）：程序化 / LLM 评判 / 人工。两条硬约束：

1. **评判者不能是自证者**——judge 必须独立 session，最好不同 model/provider。
2. **LLM 评判必须有显式 criteria**，为空直接前置拒绝（`llm-judge.ts`）。

外加：**失败的判定也记 Fact**（`validation/*`），既排除方向又防重复提交；**先写 Fact 再封口**（外键顺序）。

**对比总结**：

| | Cairn | ARTEX | Suisei |
|---|---|---|---|
| 判定者 | Agent 自评 | 证据绑定 + 复测 Agent | 独立 Checker |
| 可判定性假设 | **不假设**（通用求解） | 假设"可复现即验证" | **假设可判定**（CTF/渗透） |
| 多 Goal | ❌ Project 单 goal | ✅ 多 finding | ✅ Task 多 Goal，各自独立封口 |
| 失败判定 | 不记录 | 记为验证状态 | **记为 Fact**（高价值信息） |

**最值得说的一句话**：

> Cairn 抽得通用，所以放弃 oracle；ARTEX 面向渗透，所以用"证据能不能复现"当 oracle；Suisei 假设"完成可判定"，所以做了 checker 抽象。**三者都没有错，是问题域假设不同。**
>
> Suisei 的代价很实在：每类目标都要实现 checker，否则只能降级为人工标记——而人工标记的完成结论**没有自动裁判背书**，审计时是弱证据。

---

### Q24. 多 Agent 编排：Cairn 的 reason/explore 和 Suisei 的 planner/supervisor 有什么不同？

**参考答**：

**Cairn：三种任务类型，同一个 Worker 执行。**

| Task | 做什么 |
|---|---|
| **Bootstrap** | 项目启动时直接尝试解题 |
| **Reason** | 读全图：目标达成了吗？下一批 Intent 是什么？ |
| **Explore** | 认领一个 Intent，执行，产出一条 Fact |

关键特点：**Worker 没有固定角色**，任务在运行时从图的当前状态**生成**。这是 Cairn 刻意追求的东西——"不给 agent 定义角色，不给工作流"。所以同一个 worker 容器既能 reason 也能 explore。

**服务端 + dispatcher 分离**：Cairn Server 只维护图的**一致性**；Dispatcher 读图、调度、起停容器，并且是**唯一写协议的人**。Agent Worker 只收到一个 prompt、返回结构化输出。

**ARTEX：planner + worker + retester，事件驱动。**

- **planner** 读探索图，判断 goal，只在"存在未覆盖方向"时才派发 intent（**大多数唤醒派发 0 条**——没新方向就是做完了，一个很聪明的自然停机信号）。
- **worker** 认领一个 intent，用真实工具执行，把 asset/fact/finding 写回**两张图**，然后停。
- 引擎是**事件驱动**的：图一变就唤醒 planner，写回触发下一轮，直到 `prove_goal` 关任务。
- 额外还有一个 `retester` 专门做复测。

**Suisei：Orchestrator + Planner + Supervisor + TaskRunner 分层。**

- **Planner** 只**提议**（不落图），是一个独立 Pi session 读全图。
- **Orchestrator（主 Agent）** 是唯一写入者，负责校验和落图。
- **Supervisor** 回答的是**不同的问题**：Cairn 的 reason-agent 问"该往哪走"，Supervisor 问"**这些 agent 该不该同时跑**"。职责正交，所以是独立 Agent。检测用**结构信号**（同 path 前缀 / 共享来源 Fact / 同 Asset），语义判断只作兜底。
- **TaskRunner** 做单任务循环。

**三方对比**：

| | Cairn | ARTEX | Suisei |
|---|---|---|---|
| 角色固定吗 | **完全不固定** | planner/worker/retester | 分层固定（planner/orchestrator/supervisor） |
| 派发触发 | dispatcher 轮询 | **图变更事件 + debounce** | 轮循环 + 动态预算 |
| 谁写图 | **Dispatcher 唯一写协议** | worker 直接写回 | **主 Agent 唯一写入者** |
| 有没有"该不该并发"的判断 | 无（只能靠容器配额） | 无（并发数配置） | **Supervisor 专门做这件事** |
| 进程边界 | **跨进程**（容器 + HTTP） | 跨容器 | **同进程**（Pi SDK in-process） |
| 运行中注入 | ❌ 一次性任务，靠读图 | ❌ 同上 | **✅ steer 广播（回合边界生效）** |

**Suisei 的两个独特点**（面试时值得强调）：

1. **Supervisor 这个角色 Cairn 和 ARTEX 都没有。** 它们能控制"同时跑几个"（配额），但不能判断"这两条线是不是在干同一件事"。Suisei 用结构信号做重合检测，每组只留信息最充分的一条。
2. **同进程 vs 跨进程是根本性取舍。** Cairn/ARTEX 跨进程换来隔离和崩溃容错；Suisei 同进程换来直接拿事件流、工具回调和 session 控制的自由度，代价是隔离要靠 Landlock/bwrap 内核层自己补，而且主 Agent 是单点。

---

### Q25. 如果面试官问"为什么不直接用 Cairn / 为什么不给 Cairn 提 PR"，怎么答？

**考察点**：这题考的是**判断力**，不是技术。答"我做得更好"是最差的答法。

**参考答（分三层）**：

**第一层：算不算"重写"？**

- Cairn 是 Python + 跨进程 + Dispatcher 协议；Suisei 是 TS + 同进程 Pi SDK。这不是加个插件能桥接的差异——**进程模型不同，编排层完全重写**，`spec §1.1` 专门论证了为什么只用 SDK 不用 CLI/RPC。
- 更实质的：**Goal 语义不兼容**。Cairn 的核心简化就是"goal 只是一条特殊 Fact，由 agent 判定"。要给它加 checker，是改它的核心假设，不是加 feature。而且这对 Cairn 是**退化**——它做通用求解，很多目标没有 oracle。

**第二层：承认它们更强的部分。**

这是拿分的地方，别装：

- **ARTEX 的资产图比 Suisei 严格**：全局共享、父子与去重键全由程序算、agent 只提交原始观察。Suisei 的资产富化还在追赶。
- **ARTEX 的证据链比 Suisei 强**：录制式 MITM 代理 + 浏览器插件，finding 绑定到具体请求响应，还有独立复测。Suisei 的 checker 侧重"判定"，不侧重"证据保全"——这两件事不一样，**ARTEX 采集得更扎实**。
- **Cairn 的通用性是真的**：它在腾讯云黑客松 610 队里唯一 AK（54/54 通关），而且"零 MCP、零 RAG、零预定义角色"。Suisei 的 chain-rules 那种确定性推进层，本质上是**用领域知识换性能**——通用性上不如 Cairn。
- **ARTEX 的工程完备度更高**：人工审批闸门、argv 前缀规则、噪声调速（noise governor）、不可信输出边界（nonce 标记包裹工具输出防注入）、预算恢复、脱敏报告——这些都是产品级打磨，Suisei 单薄得多。

**第三层：说清自己的取舍是自觉的。**

> "我不是认为它们做得不对，是因为问题域假设不同。Cairn 放弃 oracle 换通用性，我要 oracle 因为 CTF 和渗透**确实是可判定的**——flag 提交会返回对错，shell 能不能执行 `id` 是可观测的。既然可判定却让模型自评，就是把一个确定性问题变成了概率问题。
>
> 反过来，如果哪天要做通用问题求解，我会直接选 Cairn 而不是改 Suisei——**否认这一点就是自欺**。"

---

### Q26. 三家在安全隔离上分别怎么做？哪个更稳？

**参考答**：

| | 隔离手段 | 特点 |
|---|---|---|
| **Cairn** | 每项目一个 Worker 容器（Docker）；或 local mode **无沙箱**直接跑 | local mode 明确警告"用你的用户权限、没有沙箱" |
| **ARTEX** | 每任务 worker 容器 + egress 代理容器；镜像去 setuid、`no-new-privileges` | 还专门做了 **egress 白名单**（沙箱 worker 的 socket 由它决定） |
| **Suisei** | Node 检查 → bwrap 命名空间 → Landlock LSM；Docker backend 可选 | **降级必须显式**，不静默裸跑；日志记录当前生效层 |

**Suisei 独有的点**：Landlock 是 **LSM**，不需要 namespace，所以**在受限容器里仍然可用**（很多容器没给 `CAP_SYS_ADMIN`，bwrap 起不来）。而且 Landlock 是**并集白名单**——未授予路径由内核拒绝，glob / 相对路径 / 符号链接都绕不过去，这是命令黑名单做不到的。

**ARTEX 一个很值得学的点**：它**明确承认残余风险**。README 里写 Playwright MCP 的 per-run token 在 `--cdp-endpoint` argv 里、同 UID 的 agent 进程能读到；写 Linux 上 Chromium 跑 `--no-sandbox`、渲染进程逃逸只由容器和 executor uid 兜住。**这种把"做不到的部分"写清楚的做法，比声称"我们全隔离了"专业得多。**

**谁更稳？** 说实话：**ARTEX 的攻击面控制更完整**（egress 白名单 + 审批闸门 + 不可信输出边界），**Suisei 的文件系统隔离机制更内核化**（唯一用 LSM 做并集白名单的）。两个方向都对，覆盖的是不同层。

---

### Q27. 从这三个项目能看出 AI Agent 工程的哪些共识和分歧？

**考察点**：压轴题，考抽象能力。答好了能反客为主。

**参考答**：

**已经收敛的共识（三家做法一致）**：

1. **Agent 之间不直接通信，只通过共享状态协作。** Cairn 叫 Stigmergy（共识主动性，借自蚁群），ARTEX 靠双图 + planner，Suisei 靠 Fact 图。三家的“通知”**根本上都是状态的变更本身**。

   > **但要说准确**：Suisei 在这个共识之上多做了一层——它用 `session.steer()` 做运行中广播（见 **Q16**），目的是**降低图的传播延迟**，不是新增通信拓扑，因为广播的内容 100% 是图里已有的事实。Cairn 和 ARTEX 没有这个机制（它们的 worker 大多是一次性任务，靠下一轮读图）。这也是一个可讲的对比点。
2. **工具有严格边界，输出必须结构化。** 三家都是"agent 返回约定格式 → 程序解析校验 → 落库"，没有一家让 agent 直接写数据库。
3. **必须有预算硬上限。** ARTEX 分 task/intent 两级 token+turn；Suisei 分软/硬 + 三种并发层；Cairn 靠 intent timeout。**没有一家敢不做。**
4. **图/黑板（blackboard）比消息历史更适合长任务。** 三家都没选"纯对话历史 append"。

**还没收敛的分歧（这才是真正有意思的）**：

| 分歧 | Cairn | ARTEX | Suisei |
|---|---|---|---|
| **要不要领域建模** | 不要（换通用性） | 要，且做重（资产图） | 要，但轻（Asset 字段） |
| **完成由谁判定** | Agent | 证据可复现性 | 独立 Checker |
| **要不要确定性规则** | 不要（纯 LLM） | 部分（argv 规则、scope gate） | 要（chain-rules + coverage） |
| **agent 该不该有固定角色** | 不该（运行时生成任务） | 该（planner/worker/retester） | 该（分层） |

**我的判断**：

> **"要不要确定性规则"这个分歧最有意思。** Cairn 坚持纯 LLM，是为了保住通用性——一旦写规则，就承认了"模型在这个域上不够好"。Suisei 写 chain-rules，是因为真实跑下来"拿到凭据却不用"是压倒性的失败模式。
>
> 我倾向的答案是：**规则应该存在，但必须是领域无关的"形状匹配"，且只能"提议"不能"决定"。** 这也是 `AGENTS.md` 里那条约束的由来——严禁把特定题目、特定容器名、特定模板语法写进 prompt 或规则。规则的抽象层级一旦掉到领域以下，它就从"弥补模型缺陷"变成了"过拟合"。
>
> 而 ARTEX 提供了另一条路：**不用规则约束模型，而用闸门约束动作**（scope gate、approval gate、egress 白名单）。规则是"建议往哪走"，闸门是"不许往哪走"。后者其实更安全，因为它不依赖模型理解规则——它是硬约束。这一点我认为 ARTEX 的路子更值得借鉴。

---

## 附：面试快速自检卡

如果只有 3 分钟，把下面这张表记熟：

| 概念 | 一句话 |
|---|---|
| Fact | 不可变、只增、内容寻址（`sha256(task_id + "\0" + content)`）的客观结论 |
| Possibility | 探索方向；声明时是计划，结案时是因果边，**同一条记录** |
| Fact.path | 分类标签，显式指定，**不从因果推导**（多父超边无唯一归属） |
| 单一写入者 | 主 Agent 是 Fact 图唯一写入者，Subagent 只产出候选 |
| Agent 无状态 | Subagent 不共享记忆，只通过图协作；有**单向 best-effort 广播**（steer）但不做点对点双向通信 |
| 粒度约束 | 运行中的 agent 无法注入上下文 → 任务粒度必须小 |
| 上下文 | 作用域 + 增量（从图算，不数条数）+ 指令；三级裁剪 |
| 确定性推进 | chain-rules（纵深，内容形状匹配）+ coverage（广度，untried 清单） |
| 选择器 | 加权 A* `f = g + 1.5h`，枚举检查表 → 代码权重表，防漂移 |
| 预算 | 软（轮转重置）/ 硬（累计止损）；并发三层含 per-provider |
| 沙箱 | Node 检查 → bwrap → Landlock；**降级必须显式，不静默裸跑** |
| Checker | 完成判定唯一权威；judge 不可是自证者；必须给 criteria + reason |
| 失败判定 | 也记 Fact，是高价值信息（排除方向 + 防重复提交） |
| 经验教训 | ①先写 Fact 再校验 Possibility ②区分"看到登录页"与"拿到会话" |

### 对比速记（Q21–Q27）

| | Cairn | ARTEX | Suisei |
|---|---|---|---|
| 定位 | 通用求解引擎 | 渗透平台 | 渗透框架 |
| 栈 | Python + SQLite | Go + PostgreSQL | TS + SQLite |
| 原语 | Fact/Intent/Hint | 双图：资产图+探索图 | Fact/Possibility/Goal/Asset/ref |
| 计划与事实 | 两张表 | 两张表+4 种边类型 | **同一条记录** |
| 资产维度 | ❌ | ✅✅ 全局共享图 | ✅ 轻（Asset 字段） |
| 完成判定 | Agent 自评 | 证据可复现 | **独立 Checker** |
| 多 Goal | ❌ 单 goal | ✅ 多 finding | ✅ 多 Goal 各自封口 |
| 角色固定 | ❌ 运行时生成 | ✅ planner/worker/retester | ✅ 分层 |
| 并发重合检测 | ❌ | ❌ | **✅ Supervisor** |
| 确定性规则 | ❌ 纯 LLM | 部分（argv/scope 闸门） | **✅ chain-rules + coverage** |
| 隔离 | 容器 / local 无沙箱 | 容器 + egress 白名单 | Node → bwrap → **Landlock** |

**三个必会的"承认对方更强"点**（被问“为什么不直接用 X”时拿分用）：
- ARTEX 的资产图**去重和父子关系由程序算**，比 Suisei 严格。
- ARTEX 的**证据链**（MITM 代理 + 浏览器插件 + 复测）比 Suisei 扎实——Suisei 的 checker 重"判定"不重"证据保全"。
- Cairn 的**通用性是真的**（610 队唯一 AK）；Suisei 的 chain-rules 本质是拿领域知识换性能。

**一句话总结**：三家都没有错，是**问题域假设不同**——Cairn 放弃 oracle 换通用，ARTEX 用"可复现"当 oracle，Suisei 假设"可判定"所以做 checker 抽象。
