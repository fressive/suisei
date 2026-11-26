# Suisei 开发规范 (AGENTS.md)

## 1. 全局通用优化原则（严禁针对特定题目特化）

修改 Prompt、调度策略、工具参考或内置 Skill 时，**必须面向全局通用能力优化，严禁对特定题目做过拟合或硬编码偏置**：

1. **全局 Prompt 禁止写入特定题目的线索与套路**
   - 严禁将某一道题中出现过的特定容器/主机名（如某题的数据库别名）、特定配置文件名、特定框架/模板引擎的专属探测语法（如强推某一模板语言的专属语句标签）、或仅针对某题解法的硬编码路径/载荷写进：
     - [packages/core/src/agent/prompts.ts](packages/core/src/agent/prompts.ts)
     - [packages/core/src/orchestrator/planner.ts](packages/core/src/orchestrator/planner.ts)
     - [packages/core/src/orchestrator/chain-rules.ts](packages/core/src/orchestrator/chain-rules.ts)
     - [packages/core/src/orchestrator/coverage.ts](packages/core/src/orchestrator/coverage.ts)
     - [tools.txt](tools.txt)
   - 上述文件中的规则必须**与具体题目无关**，避免对其他技术栈的任务产生错误引导（例如在非 Python/非模板渲染目标上误打特定模板语法而触发 WAF/关键字过滤）。

2. **按层次沉淀经验，而不是往系统提示词堆特例**
   - **通用控制流与止损机制**（去重、预算收敛、停滞淘汰、前置条件门禁）→ 写在核心代码层（`orchestrator/`、`supervisor/`、`agent/fact-tool.ts`）。
   - **场景化/技术栈专属方法与脚本**（资产与框架指纹识别、路径探测、口令喷洒、Token 载体探测、验证码处理、本地提权等）→ 沉淀为独立 Skill（`skills/<name>/SKILL.md` + `references/` + `scripts/`），并通过 [skill-loader.ts](packages/core/src/orchestrator/skill-loader.ts) 按信号**按需挂载或由 `load_skill` 按需读取**，严禁污染无关任务的全局上下文。
   - **特定漏洞与产品知识**→ 走 `vollection` 漏洞库与资产结构化字段（`asset` / `product` / `version` / `banner`），不写死进全局提示词。

3. **保持 `tools.txt` 与 Prompt 前缀精简稳定**
   - [tools.txt](tools.txt) 须严格保持在 `6000` 字符以内（由 `tool-reference.test.ts` 校验）。
   - 修改系统提示词时注意保留 KV-cache 共享前缀顺序（静态跨任务规范在前，任务与动态状态在后）。

---

## 2. 目录结构与常用验证命令

- 核心调度与图模型：`packages/core/src/`（`agent/`、`graph/`、`orchestrator/`、`supervisor/`、`plugins/`、`checker/`）
- Web 前端：`packages/web/src/`
- CLI 入口：`packages/cli/src/`
- 内置技能：`skills/`（新增可执行脚本时须同步更新 [Dockerfile](Dockerfile) 中的 `chmod 0755`）

常用验证命令：

```bash
# 核心包测试（支持传具体测试文件路径）
pnpm --filter @suisei/core test

# Skill 契约与按需加载校验（增改 skills/ 时必跑）
pnpm --filter @suisei/core test -- src/__tests__/skills-contract.test.ts src/__tests__/skill-loader.test.ts

# Web 测试与构建
pnpm --filter @suisei/web test && pnpm --filter @suisei/web build
```
