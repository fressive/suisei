import { beforeEach, describe, expect, it } from "vitest";
import { recordAgentFact } from "../agent/fact-tool.ts";
import { buildDiscoveryPrompt } from "../agent/prompts.ts";
import { Database } from "../db/database.ts";
import { GraphService } from "../graph/graph-service.ts";
import { applyChainRules, classifyFact, pathToKind } from "../orchestrator/chain-rules.ts";
import { commitCandidates } from "../orchestrator/commit-candidates.ts";
import { computeCoverage, renderCoverageSection } from "../orchestrator/coverage.ts";
import { buildFactSummaryPrompt } from "../orchestrator/fact-summarizer.ts";
import { buildPlanPrompt } from "../orchestrator/planner.ts";
import type { Repositories } from "../repositories/interfaces.ts";
import { createSqliteRepositories } from "../repositories/sqlite/index.ts";
import { findHistoricalDuplicate } from "../supervisor/supervisor.ts";
import type { Fact, Goal, PossibilityWithSources } from "../types.ts";

describe("solving-path optimizations", () => {
  let db: Database;
  let repos: Repositories;
  let graph: GraphService;
  let projectId: string;
  let taskId: string;
  let rootFact: Fact;

  beforeEach(() => {
    db = new Database(":memory:");
    repos = createSqliteRepositories(db);
    graph = new GraphService(repos);
    const project = graph.createProject("SolvingPathTest");
    projectId = project.id;
    const task = graph.createTask({
      projectId,
      title: "web-challenge",
      origin: "目标 Web http://127.0.0.1:8080",
      goals: [{ description: "取得 flag", checkerKind: "manual" }],
    });
    taskId = task.id;
    rootFact = graph.addFact({
      taskId,
      content: "目标首页 http://127.0.0.1:8080 开放",
      path: "recon/home",
      origin: "agent",
    })!;
  });

  const resolveAsset = (reference: string) =>
    graph.createAsset({ projectId, kind: "host", name: reference });

  it("1. supersedes possibilities and blocks historical duplicates without post-breakthrough facts", () => {
    const p1 = graph.declarePossibility({
      taskId,
      description: "测试 /api/order 接口 id 参数 SQL 注入漏洞",
      from: [rootFact.id],
      path: "vuln/sqli",
      creator: "planner",
    });

    expect(graph.claimPossibility(p1.id, "agent_1")).toBe(true);
    expect(graph.supersedePossibility(p1.id)).toBe(true);

    const afterSupersede = graph.getPossibility(p1.id)!;
    expect(afterSupersede.owner).toBeNull();
    expect(afterSupersede.claimedAt).toEqual(expect.any(String));
    expect(afterSupersede.supersededAt).toEqual(expect.any(String));
    expect(graph.listUnclaimedPossibilities(taskId)).toHaveLength(0);

    // A falsified line (linked to a negative conclusion fact) blocks re-declaration citing old facts.
    const p2 = graph.declarePossibility({
      taskId,
      description: "验证 /admin/upload 路径任意文件上传",
      from: [rootFact.id],
      path: "vuln/upload",
      creator: "planner",
    });
    const negUpload = graph.addFact({
      taskId,
      content: "/admin/upload 定向测试为负，仅允许 png 白名单且重命名",
      path: "negative/vuln/upload",
      origin: "agent",
    })!;
    graph.concludePossibility({ possibilityId: p2.id, factId: negUpload.id });

    const allPoss = repos.possibilities.listByTaskWithSources(taskId);
    const factsById = new Map(graph.listFacts(taskId).map((f) => [f.id, f]));

    const dupOldSource = findHistoricalDuplicate({
      candidate: {
        description: "再次测试 /admin/upload 接口的文件上传绕过",
        path: "vuln/upload",
        sources: [rootFact.id],
      },
      historicalPossibilities: allPoss,
      factsById,
    });
    expect(dupOldSource).not.toBeNull();

    const dupTerminated = findHistoricalDuplicate({
      candidate: {
        description: "重新探测 /api/order 接口 id 参数 SQL 注入",
        path: "vuln/sqli",
        sources: [rootFact.id],
      },
      historicalPossibilities: allPoss,
      factsById,
    });
    expect(dupTerminated).not.toBeNull();

    // A newer positive breakthrough fact exempts the candidate so genuine new evidence can re-open it.
    const breakthrough = graph.addFact({
      taskId,
      content: "从前端 JS bundle 提取到管理端绕过头 X-Upload-Debug: 1",
      path: "source/js",
      origin: "agent",
    })!;
    factsById.set(breakthrough.id, breakthrough);

    const allowedWithNewFact = findHistoricalDuplicate({
      candidate: {
        description: "结合新请求头 X-Upload-Debug 复测 /admin/upload 文件上传",
        path: "vuln/upload",
        sources: [breakthrough.id],
      },
      historicalPossibilities: allPoss,
      factsById,
    });
    expect(allowedWithNewFact).toBeNull();
  });

  it("2. auto-normalizes negative findings to negative/* and instructs summarizer to keep concrete exclusions", async () => {
    const negOutcome = await recordAgentFact({
      graph,
      taskId,
      content: "/api/login username 参数 SQL 注入定向测试为负，返回固定 401",
      path: "vuln/sqli",
      resolveAsset,
    });
    expect(negOutcome.ok).toBe(true);
    if (negOutcome.ok) {
      expect(negOutcome.fact.path).toBe("negative/vuln/sqli");
    }

    const posOutcome = await recordAgentFact({
      graph,
      taskId,
      content: "/api/user?id=1 返回完整数据库错误栈 SQL syntax error",
      path: "vuln/sqli",
      resolveAsset,
    });
    expect(posOutcome.ok).toBe(true);
    if (posOutcome.ok) {
      expect(posOutcome.fact.path).toBe("vuln/sqli");
    }

    const sumPrompt = buildFactSummaryPrompt({
      taskTitle: "web-challenge",
      goals: [{ id: "g1", taskId, description: "flag", checkerKind: "manual", status: "pending", seq: 1 } as Goal],
      facts: [rootFact],
    });
    expect(sumPrompt).toContain("具体排除项");
  });

  it("3. maps negative/* and vuln/exploit/boundary sub-paths accurately in coverage", () => {
    const report = computeCoverage({
      facts: [
        rootFact,
        { ...rootFact, id: "f1", path: "negative/vuln/sqli" },
        { ...rootFact, id: "f2", path: "vuln/deserialization" },
        { ...rootFact, id: "f3", path: "boundary/waf-bypass" },
      ],
      possibilities: [],
    });
    const triedIds = new Set(report.tried.map((f) => f.id));
    expect(triedIds.has("recon")).toBe(true);
    expect(triedIds.has("injection")).toBe(true);
    expect(triedIds.has("rce")).toBe(true);
    expect(triedIds.has("waf")).toBe(true);

    const rendered = renderCoverageSection(report).join("\n");
    expect(rendered).toContain("切忌为了填满 `untried` 边缘面");
  });

  it("4. caps commitCandidates possibilities at 2 per turn and filters historical falsified duplicates", async () => {
    const pOld = graph.declarePossibility({
      taskId,
      description: "测试 /api/profile 接口模板注入 SSTI",
      from: [rootFact.id],
      path: "vuln/ssti",
      creator: "planner",
    });
    const negSsti = graph.addFact({
      taskId,
      content: "/api/profile 模板注入 SSTI 测试为负，纯 JSON 序列化输出",
      path: "negative/vuln/ssti",
      origin: "agent",
    })!;
    graph.concludePossibility({ possibilityId: pOld.id, factId: negSsti.id });

    const newFactContent = "发现内网接口 /internal/status";
    const newFactId = graph.factId(taskId, newFactContent);

    const payload = JSON.stringify({
      facts: [{ content: newFactContent, path: "recon/api" }],
      possibilities: [
        {
          from: [rootFact.id.slice(0, 8)],
          description: "复测 /api/profile 接口模板注入 SSTI",
          path: "vuln/ssti",
        },
        {
          from: [rootFact.id.slice(0, 8)],
          description: "老证据上的低优先级方向：备份目录字典枚举",
          path: "recon/backup",
        },
        {
          from: [newFactId.slice(0, 8)],
          description: "利用未授权管理路由读取系统配置与数据库密钥",
          path: "auth/internal",
        },
        {
          from: [newFactId.slice(0, 8)],
          description: "验证外部代理服务的 HTTP 请求走私与缓存投毒",
          path: "waf/smuggling",
        },
      ],
    });

    const outcome = await commitCandidates({
      graph,
      repos,
      taskId,
      agentKey: "agent_2",
      text: payload,
      resolveAsset,
    });

    // Historical duplicate (`vuln/ssti`) rejected, remaining 3 capped at 2 prioritizing `@new:0` facts.
    expect(outcome.possibilities).toHaveLength(2);
    expect(outcome.possibilities.map((id) => graph.getPossibility(id)!.path)).toEqual([
      "auth/internal",
      "waf/smuggling",
    ]);
  });

  it("5. derives JS bundle source audit rule and emphasizes source-first audit on execution", () => {
    const jsFact: Fact = {
      id: "fact_js_1",
      taskId,
      seq: 2,
      content: "首页 HTML 引用前端构建产物 /assets/index-9a2f3c.js",
      path: "recon/web",
      origin: "agent",
      assetId: null,
      createdAt: 1,
    };
    expect(classifyFact(jsFact)).toBe("audit");
    expect(pathToKind("source/audit")).toBe("audit");

    const derivedJs = applyChainRules({
      graph,
      repos,
      taskId,
      facts: [
        graph.addFact({
          taskId,
          content: jsFact.content,
          path: jsFact.path,
          origin: "agent",
        })!,
      ],
    });
    expect(derivedJs).toHaveLength(1);
    expect(derivedJs[0]!.path).toBe("source/audit");

    const execFact = graph.addFact({
      taskId,
      content: "成功获取命令执行权限 whoami 返回 www-data",
      path: "vuln/rce",
      origin: "agent",
    })!;
    const derivedExec = applyChainRules({ graph, repos, taskId, facts: [execFact] });
    expect(derivedExec).toHaveLength(1);
    expect(derivedExec[0]!.description).toContain("优先直接审计核心路由、鉴权与配置");
  });

  it("6. warns prompts/planner that container restart resets dynamic state but not static negative conclusions", () => {
    const goal: Goal = {
      id: "g1",
      taskId,
      description: "读取 flag",
      checkerKind: "manual",
      status: "pending",
      seq: 1,
    };
    const planPrompt = buildPlanPrompt(
      {
        taskId,
        taskTitle: "web-challenge",
        goals: [goal],
        facts: [rootFact],
        possibilities: [],
        containerEpoch: 2,
      },
      80,
    );
    expect(planPrompt).toContain("仅动态状态失效");
    expect(planPrompt).toContain("已证伪向量");
    expect(planPrompt).toContain("合并批量探测与源码优先");
    expect(planPrompt).toContain("高开销分支止损与主线收敛");
    expect(planPrompt).toContain("一次性复验既有利用链并刷新内网坐标");

    const poss: PossibilityWithSources = {
      id: "p_1",
      taskId,
      description: "测试认证绕过",
      path: "auth/bypass",
      creator: "planner",
      claimedBy: "agent_1",
      claimedAt: 1,
      toFactId: null,
      toGoalId: null,
      supersededAt: null,
      createdAt: 1,
      sources: [],
    };
    const subPrompt = buildDiscoveryPrompt({
      possibility: poss,
      taskId,
      context: { scope: [], delta: [], triedLines: [], goals: [goal] },
      goals: [goal],
      assets: [],
      workspace: "/tmp/ws",
      containerEpoch: 2,
    });
    expect(subPrompt).toContain("镜像内的静态代码逻辑、路由、过滤规则与已证伪攻击向量");
    expect(subPrompt).toContain("热启动优先用单个回归脚本一键复验已有利用链");
    expect(subPrompt).toContain("矩阵批测与否定归一");
    expect(subPrompt).toContain("blocked/edge");
  });

  it("7. keeps blocked/edge and infra/rate-limit out of negative/* normalization", async () => {
    const edgeOutcome = await recordAgentFact({
      graph,
      taskId,
      content: "请求被外层 nginx 403 拦截，全部失败，未到达后端应用",
      path: "blocked/edge",
      resolveAsset,
    });
    expect(edgeOutcome.ok).toBe(true);
    if (edgeOutcome.ok) {
      expect(edgeOutcome.fact.path).toBe("blocked/edge");
    }

    const rateOutcome = await recordAgentFact({
      graph,
      taskId,
      content: "高频访问触发 429 rate-limit，测试无果",
      path: "infra/rate-limit",
      resolveAsset,
    });
    expect(rateOutcome.ok).toBe(true);
    if (rateOutcome.ok) {
      expect(rateOutcome.fact.path).toBe("infra/rate-limit");
    }
  });

  it("8. normalizes qualified negative known-vuln facts and blocks CVE re-dispatch across reworded descriptions and unrelated recon facts", async () => {
    const failedCveOutcome = await recordAgentFact({
      graph,
      taskId,
      content: "目标 10.0.0.2 Apache OFBiz 存在 CVE-2024-38856 已知漏洞指纹，但实测补丁已应用，无法利用",
      path: "vuln/known-cve",
      resolveAsset,
    });
    expect(failedCveOutcome.ok).toBe(true);
    if (!failedCveOutcome.ok) return;
    expect(failedCveOutcome.fact.path).toBe("negative/vuln/known-cve");

    // A mixed-outcome `vuln/known-cve` line also produced one unrelated positive recon fact.
    const mixedLine = graph.declarePossibility({
      taskId,
      description: "使用 vollection 排查 Apache OFBiz 历史已知漏洞",
      from: [rootFact.id],
      path: "vuln/known-cve",
      creator: "planner",
    });
    const extraReconFact = graph.addFact({
      taskId,
      content: "目标 10.0.0.2 同时开放 /webtools/control/main 页面",
      path: "recon/web",
      origin: "agent",
    })!;
    graph.concludePossibility({
      possibilityId: mixedLine.id,
      factIds: [extraReconFact.id, failedCveOutcome.fact.id],
    });

    // Later unrelated recon fact discovered AFTER the negative CVE conclusion.
    const laterUnrelatedRecon = graph.addFact({
      taskId,
      content: "扫描发现 10.0.0.2 开放额外端口 8081",
      path: "recon/port",
      origin: "agent",
    })!;

    const allPoss = repos.possibilities.listByTaskWithSources(taskId);
    const factsById = new Map(graph.listFacts(taskId).map((f) => [f.id, f]));

    // 1. Reworded description targeting same CVE on same host (even citing unrelated later recon fact) is blocked.
    const blockedReworded = findHistoricalDuplicate({
      candidate: {
        description: "构造绕过 payload 重新复现 10.0.0.2 的 CVE-2024-38856 命令执行",
        path: "exploit/rce",
        sources: [laterUnrelatedRecon.id],
      },
      historicalPossibilities: allPoss,
      factsById,
    });
    expect(blockedReworded).not.toBeNull();
    expect(blockedReworded!.reason).toContain("CVE-2024-38856");

    // 2. Different host IP is NOT blocked for the same CVE.
    const allowedOtherHost = findHistoricalDuplicate({
      candidate: {
        description: "在 10.0.0.3 上验证 CVE-2024-38856 命令执行",
        path: "exploit/rce",
        sources: [laterUnrelatedRecon.id],
      },
      historicalPossibilities: allPoss,
      factsById,
    });
    expect(allowedOtherHost).toBeNull();

    // 3. Genuine source audit breakthrough unlocks the CVE on the same host.
    const sourceBreakthrough = graph.addFact({
      taskId,
      content: "源码审计发现 10.0.0.2 仅拦截 /ProgramExport，另一路由仍可触发 CVE-2024-38856",
      path: "source/audit",
      origin: "agent",
    })!;
    factsById.set(sourceBreakthrough.id, sourceBreakthrough);
    const unlockedBySource = findHistoricalDuplicate({
      candidate: {
        description: "基于源码审计线索重新验证 10.0.0.2 CVE-2024-38856",
        path: "exploit/rce",
        sources: [sourceBreakthrough.id],
      },
      historicalPossibilities: allPoss,
      factsById,
    });
    expect(unlockedBySource).toBeNull();

    // 4. Precondition-missing negative CVE unlocks on `cred/*`, not on `recon/*`.
    const precondNeg = graph.addFact({
      taskId,
      content: "CVE-2025-99999 需要登录后台权限，当前未授权无法利用",
      path: "negative/vuln/cve-2025-99999",
      origin: "agent",
    })!;
    factsById.set(precondNeg.id, precondNeg);
    const laterRecon2 = graph.addFact({
      taskId,
      content: "发现 /robots.txt 返回 Disallow: /tmp",
      path: "recon/robots",
      origin: "agent",
    })!;
    factsById.set(laterRecon2.id, laterRecon2);
    expect(
      findHistoricalDuplicate({
        candidate: {
          description: "重试 CVE-2025-99999 漏洞",
          path: "vuln/known-cve",
          sources: [laterRecon2.id],
        },
        historicalPossibilities: allPoss,
        factsById,
      }),
    ).not.toBeNull();

    const credBreakthrough = graph.addFact({
      taskId,
      content: "拿到后台管理员账号 admin:secret",
      path: "cred/admin",
      origin: "agent",
    })!;
    factsById.set(credBreakthrough.id, credBreakthrough);
    expect(
      findHistoricalDuplicate({
        candidate: {
          description: "使用管理员凭据复测 CVE-2025-99999",
          path: "vuln/known-cve",
          sources: [credBreakthrough.id],
        },
        historicalPossibilities: allPoss,
        factsById,
      }),
    ).toBeNull();
  });
});
