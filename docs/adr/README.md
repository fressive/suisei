# 架构决策记录（ADR）

记录 Suisei 的关键设计决策与取舍。ADR 是**为什么**的记录，不是**是什么**的说明——
后者在 [`../spec.md`](../spec.md) 与 [`../intent.md`](../intent.md)。

编号只增不改。新的决策追加新文件，不改旧文件；决策被推翻时写一份新 ADR 并在其中
标注「取代 ADR-XXXX」。

## 索引

| ADR | 标题 | 状态 |
| --- | --- | --- |
| [0001](0001-fact-graph-is-append-only.md) | Fact 图只增不改 | 已采纳 |
| [0002](0002-checker-is-the-only-completion-authority.md) | Checker 是完成判定的唯一权威 | 已采纳 |
| [0003](0003-task-scoped-graph.md) | 图按 Task 分区 | 已采纳 |
| [0004](0004-fact-path-is-not-derived.md) | Fact.path 不从因果推导 | 已采纳 |
| [0005](0005-context-is-scope-incremental-pruned.md) | 上下文 = 作用域 + 增量 + 裁剪 | 已采纳 |
| [0006](0006-task-container-sandbox-backend.md) | 任务级 Docker 沙盒作为沙盒后端 | 已采纳 |
| [0007](0007-skills-are-mounted-by-signal.md) | 技能按信号挂载，不进全局提示词 | 已采纳 |
| [0008](0008-soft-and-hard-budgets.md) | 预算分软硬两档 | 已采纳 |
| [0009](0009-knowledge-baseline-stays-offline.md) | 离线知识基线随镜像分发 | 已采纳 |

## 状态取值

- **提议中** —— 还在讨论
- **已采纳** —— 已在代码里生效
- **已取代** —— 被后续 ADR 推翻，指向取代它的 ADR
- **已废弃** —— 不再适用，但没有直接取代者
