# GLOSSARY

Suisei 的领域语言。代码、提交信息、文档与 Agent 提示词共用这一套词。
每条给出定义和**要避开的说法**——写错术语通常意味着设计跑偏。

实现细节见 [`spec.md`](spec.md)，设计动机见 [`intent.md`](intent.md)。

---

## 图与知识

**Fact**:
一条已确认的客观结论。不可变、只增。id 是内容哈希
`sha256(task_id + "\0" + content)`，因此天然去重、身份不可伪造。
_FAvoid_: 记录、日志、事件、发现

**Possibility**:
一个探索方向。它同时是「计划」和「因果边」：声明时是计划，结案时成为图上的一条边。
两者共用同一条记录，所以计划与事实不会失配。
_FAvoid_: 任务、子任务、步骤（会与 Task / Step 混淆）

**Fact 图**:
Fact 与 Possibility 构成的有向图，是 Suisei 唯一的状态真相源。
只增不改，不做删除与重写。
_FAvoid_: 知识库、数据库、工作区（工作区指文件系统目录）

**Asset**:
被攻击目标的结构化身份。`name` / `kind` / `state` 是顶层字段，`product` / `version` /
`banner` 存在 `meta` 里。Fact 显式引用 Asset，指纹信息因此可以喂给漏洞库做版本匹配。
_FAvoid_: 目标、靶机、主机（主机只表示网络位置，不含产品版本）

**path**:
Fact 的分类标签（如 `recon/host-a`），由发现者显式指定，**不从因果推导**。
多父超边没有唯一的路径归属，推导会让两层结构互相污染。
_FAvoid_: 目录、分类、标签树

**探索线**:
一条 Possibility 链。Task 上的 `ref` 指向当前活跃的那条线。
_FAvoid_: 分支、线程、路线

**reflog**:
`ref` 的移动记录。「哪条线被放弃、为什么」永远可回溯。
_FAvoid_: 历史、审计日志

**通知**:
Agent 完成时发出的信号，携带产出与状态。
_FAvoid_: 事件、消息、回调

---

## 任务与目标

**Project**:
一批 Task 的容器，共享资产情报、配置与报告模板。
_FAvoid_: 工作区、任务、战役

**Task**:
一道题、一个作用域。拥有独立的 workspace、独立的 Fact 图、独立的 Goal 集合。
_FAvoid_: Project、问题、挑战（Challenge 是外部平台概念）

**Goal**:
Task 要达成的终点。一个 Task 可以有多个 Goal，各自独立判定与封口。
_FAvoid_: 目标（歧义时用 Task Goal）、成功条件

**checker**:
判定 Goal 是否达成的组件。程序化、LLM 评判或人工，三种实现共用一个接口。
_FAvoid_: 评判者、裁判、validator

**判定（verdict）**:
checker 给出的结论，成功或失败。判定失败会记为 Fact，排除该方向并继续探索。
_FAvoid_: 结果、反馈

**判定标准（criteria）**:
Goal 的达成条件，必须显式给出。LLM 评判没有标准就没有判分。
_FAvoid_: 提示词、rubric（除非确实指 LLM 的评分细则）

---

## 执行

**主 Agent / Orchestrator**:
Fact 图的**唯一写入者**。负责声明 Possibility、认领 Fact、驱动循环。
Subagent 只产出候选，不直接写图。
_FAvoid_: 调度器（它做的比调度多）、控制器

**Subagent**:
被派发去做一次具体探索的执行单元。只读图、产出候选、写自己的 workspace。
_FAvoid_: 线程、进程、worker（不含并发语义时）

**discovery-agent**:
负责实际探测的 Subagent，跑在 Pi session 里。
_FAvoid_: 扫描器、爬虫

**supervisor-agent**:
负责发现方向重合与停滞的 Subagent，判断该不该换方向。
_FAvoid_: 监控、巡检

**subagent 预算**:
单个 Task 可用的 Subagent 总数上限。
_FAvoid_: 配额、限额

**软预算 / 硬预算**:
软预算到点后轮转重置（时间、成本、Token 各一档），硬预算到点累计止损。
_FAvoid_: 软限制、硬限制（保留「软/硬」这两个词本身）

**预算轮转**:
软预算耗尽后重置窗口并重置基线，累计值不清零。
_FAvoid_: 刷新、重置

**突破（breakthrough）**:
一条被判定为「已验证重大进展」的 Fact（特权会话/密钥、已验证执行/读写原语、内网支点）。
它会触发后继路径的成本折扣与一次性 Subagent 奖励配额。
_FAvoid_: 关键点、里程碑（milestone 指更宽泛的阶段性标记）

**突破剪枝（breakthrough pruning）**:
只保留与突破事实有因果继承关系的 Fact 与 Possibility，其余不再进入上下文。
_FAvoid_: 过滤、裁剪（裁剪另指上下文三级裁剪）

**休眠（dormant）**:
Possibility 被暂时冻结。不同于 `superseded`——突破链耗尽或停滞时可以解冻。
_FAvoid_: 废弃、删除、关闭

---

## 隔离与执行环境

**Task workspace**:
`<data_root>/tasks/<id>/workspace`，Subagent 唯一可写的目录，位于仓库之外。
_FAvoid_: 工作目录、home 目录

**沙盒后端（sandbox backend）**:
Subagent 命令在哪执行：`local`（bwrap / Landlock）、`host`（宿主直接执行）、
`docker`（按 Task 起独立容器）。
_FAvoid_: 隔离模式、运行环境

**bwrap**:
Bubblewrap，mount namespace 级文件系统隔离，最强的一层。
_FAvoid_: 沙箱、sandbox

**Landlock**:
内核 LSM 白名单，不需要 namespace，在受限容器里仍可用。
_FAvoid_: 权限模块

**受限回退（restricted fallback）**:
既无 bwrap 也无 Landlock 时的降级层，只放行经过审核的命令子集。
_FAvoid_: 降级模式、白名单模式

---

## 上下文

**作用域（scope）**:
一次上下文装配的边界：一个 Task 的当前探索线 + 关联资产。
_FAvoid_: 范围、上下文窗口

**增量（incremental）**:
上下文只包含上次装配之后新出现的 Fact，不重发旧内容。
_FAvoid_: 增量更新、diff

**三级裁剪**:
超长上下文按「结论 → 证据 → 细节」逐级压缩的策略。
_FAvoid_: 截断、摘要

**Context Seed**:
从全部非否定 Fact 与 Asset 里抽出的跨分支实体词（产品名、环境变量前缀、
内网服务别名、已发现用户名）。即使被作用域/增量裁剪掉，下游 Subagent 也不会
丢掉早期的侦察结论。
_FAvoid_: 提示词、preamble

---

## 技能与知识

**Skill**:
一份 `SKILL.md` 加可选的 `references/` 与 `scripts/`，承载一个攻击面的方法与工具。
_FAvoid_: 插件（插件指平台接口）、提示词模板

**内置技能**:
随镜像分发的 Skill，位于 `/opt/suisei-skills`。
_FAvoid_: 系统提示词（内置技能不进入全局提示词）

**按需挂载**:
Orchestrator 依据攻击面信号把相关 Skill 挂进本次上下文，不相关的不注入。
_FAvoid_: 加载、注册

**离线知识基线**:
镜像内的只读参考材料（HackTricks 方法论、PayloadsAllTheThings、
SecLists 子集），位于 `/opt/knowledge`，用 `pentest-knowledge-lookup` 检索。
_FAvoid_: 知识库（会与 vollection / nekozuki 混淆）

**漏洞库（vollection）**:
按产品与版本组织的 CVE 集合，指纹命中后查它。
_FAvoid_: CVE 库、NVD（不是同一个东西）

**技巧库（nekozuki）**:
按场景组织的攻击技巧集合。
_FAvoid_: 漏洞库、playbook

**平台插件**:
接入外部靶场平台的适配器（拉题、发资产、提交结果、实现 checker）。
_FAvoid_: 插件（歧义时指平台插件）、连接器

---

## 度量

**因果深度（causal depth）**:
Task 内 Fact 因果链的最大深度（`currentMaxCausalDepth`），与关键路径跳数一起决定难度。
_FAvoid_: 深度、层级

**难度（difficulty）**:
由因果深度等结构化指标推出的相对难度，用于调度排序。
_FAvoid_: 复杂度、分数

**成本（cost）**:
完成一条 Possibility 的估计代价。方向选择用它做 A* 最小成本寻优。
_FAvoid_: 价格、token 数（成本是多因素合成，不等于 token）
