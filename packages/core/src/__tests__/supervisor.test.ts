import { describe, expect, it } from "vitest";
import {
  decide,
  descriptionSimilarity,
  detectOverlaps,
  extractTargetInstanceKeys,
  isDeepExploitStagePath,
  originFactIds,
  shouldSkipDuplicateAtDispatch,
  structuralOverlap,
} from "../supervisor/supervisor.ts";
import { parseSupervisorOutput } from "../supervisor/llm-supervisor.ts";
import type { Goal, PossibilityWithSources } from "../types.ts";

/**
 * Supervisor overlap detection.
 *
 * The supervisor's job is "should these agents run at the same time". It
 * prefers structural signals — same path prefix, same source Facts, same
 * target Asset — because those are cheap and deterministic. Semantic
 * similarity is the fallback, not the primary mechanism.
 */

function possibility(
  id: string,
  overrides: Partial<PossibilityWithSources> = {},
): PossibilityWithSources {
  return {
    id,
    taskId: "task-1",
    description: "方向",
    creator: "main-agent",
    owner: "agent-1",
    claimedAt: null,
    lastSeenAt: new Date().toISOString(),
    toFactId: null,
    toGoalId: null,
    path: "",
    createdAt: new Date().toISOString(),
    concludedAt: null,
    seq: 1,
    sources: [],
    ...overrides,
  };
}

describe("structural overlap", () => {
  it("flags two lines with the same path prefix", () => {
    const a = possibility("a", { path: "recon/host-a", description: "扫描 host-a" });
    const b = possibility("b", { path: "recon/host-b", description: "扫描 host-b" });
    const { score, signals } = structuralOverlap(a, b);
    expect(score).toBeGreaterThan(0);
    expect(signals.some((s) => s.startsWith("same-path-prefix"))).toBe(true);
  });

  it("flags two lines drawing on the same source Facts", () => {
    const a = possibility("a", { sources: ["f1", "f2"] });
    const b = possibility("b", { sources: ["f2", "f3"] });
    const { score, signals } = structuralOverlap(a, b);
    expect(score).toBeGreaterThan(0);
    expect(signals.some((s) => s.startsWith("shared-sources"))).toBe(true);
  });

  it("flags two lines targeting the same asset", () => {
    const a = possibility("a", { description: "拿下 host-C 的 shell" });
    const b = possibility("b", { description: "提权 host-C" });
    const { signals } = structuralOverlap(a, b);
    expect(signals.some((s) => s.startsWith("same-asset"))).toBe(true);
  });

  it("does not flag clearly distinct lines", () => {
    const a = possibility("a", {
      path: "recon/host-a",
      description: "扫描 host-a",
      sources: ["f1"],
    });
    const b = possibility("b", {
      path: "cred/db",
      description: "导出数据库",
      sources: ["f9"],
    });
    expect(structuralOverlap(a, b).score).toBeLessThan(0.5);
  });
});

describe("detectOverlaps", () => {
  it("groups overlapping Possibilities", () => {
    const a = possibility("a", { path: "recon/x", sources: ["f1"] });
    const b = possibility("b", { path: "recon/y", sources: ["f1"] });
    const c = possibility("c", { path: "cred/z", sources: ["f7"] });
    const { groups } = detectOverlaps([a, b, c]);
    expect(groups).toHaveLength(1);
    expect(groups[0]).toHaveLength(2);
  });
});

describe("supervisor decision", () => {
  it("terminates the duplicate and keeps the better-informed line", () => {
    const a = possibility("a", { path: "recon/x", sources: ["f1", "f2", "f3"] });
    const b = possibility("b", { path: "recon/y", sources: ["f1"] });
    const decision = decide({ taskId: "task-1", active: [a, b] });
    expect(decision.keep).toContain("a");
    expect(decision.terminate).toContain("b");
    expect(decision.terminate).not.toContain("a");
  });

  it("flags a stalled line", () => {
    const stale = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    const stalled = possibility("s", { lastSeenAt: stale });
    const decision = decide({
      taskId: "task-1",
      active: [stalled],
      stallThresholdMs: 10 * 60 * 1000,
    });
    expect(decision.stalled).toContain("s");
  });

  it("asks for a re-plan when every line is dead", () => {
    const stale = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    const decision = decide({
      taskId: "task-1",
      active: [possibility("s", { lastSeenAt: stale })],
      stallThresholdMs: 10 * 60 * 1000,
    });
    expect(decision.replan).toBe(true);
  });

  it("does not re-plan while a live line remains", () => {
    const decision = decide({
      taskId: "task-1",
      active: [possibility("a", { path: "recon/x" })],
    });
    expect(decision.replan).toBe(false);
  });

  it("ignores root __origin__ shared source unless paths are identical", () => {
    const facts = [{ id: "f_origin", content: "target", path: "__origin__", assetId: null }];
    const web = possibility("web", { path: "recon/web", sources: ["f_origin"] });
    const ssh = possibility("ssh", { path: "recon/ssh", sources: ["f_origin"] });
    const dupWeb = possibility("dup", { path: "recon/web", sources: ["f_origin"] });

    // Distinct sub-paths from __origin__ score 0.4 (< 0.5) and land in gray-zone instead of auto-killing.
    const distinct = decide({ taskId: "task-1", active: [web, ssh], facts });
    expect(distinct.terminate).toEqual([]);
    expect(distinct.ambiguousPairs).toHaveLength(1);
    expect(distinct.ambiguousPairs?.[0]?.score).toBeCloseTo(0.4);

    // Exact same full path scores 0.5 and is terminated even from __origin__.
    const ignored = originFactIds(facts);
    expect(
      structuralOverlap(web, dupWeb, { ignoredSourceIds: ignored }).score,
    ).toBeGreaterThanOrEqual(0.5);
    const samePath = decide({ taskId: "task-1", active: [web, dupWeb], facts });
    expect(samePath.terminate).toHaveLength(1);
  });

  it("identifies unaddressed open goals when other goals are satisfied or no lines remain", () => {
    const goals: Goal[] = [
      {
        id: "g-a",
        taskId: "task-1",
        description: "拿下 host-A",
        checkerKind: "manual",
        checkerName: null,
        criteria: "",
        satisfied: true,
        satisfiedAt: "2026-01-01T00:00:00Z",
        satisfiedByFactId: "f1",
        createdAt: "2026-01-01T00:00:00Z",
      },
      {
        id: "g-b",
        taskId: "task-1",
        description: "拿下 host-B",
        checkerKind: "manual",
        checkerName: null,
        criteria: "",
        satisfied: false,
        satisfiedAt: null,
        satisfiedByFactId: null,
        createdAt: "2026-01-01T00:00:00Z",
      },
    ];

    const onlyHostA = possibility("p-a", {
      path: "lateral/host-a",
      description: "继续深挖 host-A 的权限",
    });
    const d1 = decide({ taskId: "task-1", active: [onlyHostA], goals });
    expect(d1.unaddressedGoals).toContain("g-b");

    const d2 = decide({ taskId: "task-1", active: [], openPossibilities: [], goals });
    expect(d2.unaddressedGoals).toContain("g-b");
    expect(d2.replan).toBe(true);
  });

  it("parses LLM supervisor output safely and prevents terminating every active line", () => {
    const a = possibility("pos-alpha-111", { description: "line A" });
    const b = possibility("pos-beta-222", { description: "line B" });
    const parsed = parseSupervisorOutput(
      '```json\n{"terminate":["pos-alpha","pos-beta","unknown"],"stalled":[],"unaddressedGoals":[],"replan":false,"reasoning":"duplicate"}\n```',
      { active: [a, b], goals: [] },
    );
    // Guardrail ensures at least one active line survives when all were marked terminate.
    expect(parsed.terminate).toHaveLength(1);
    expect(parsed.terminate).not.toContain("unknown");
    expect(parsed.reasoning).toBe("duplicate");
  });

  it("excludes scaffold challenge/goal facts from shared-source overlap and avoids dropping lexically disjoint hypotheses", () => {
    const facts = [
      { id: "f_origin", content: "challenge prompt", path: "__origin__", assetId: null },
      { id: "f_goal", content: "get flag", path: "__goal__", assetId: null },
      { id: "f_meta", content: "hard 500pts", path: "challenge/f2-05", assetId: null },
      { id: "f_bin", content: "validator ELF downloaded", path: "recon/validator", assetId: null },
    ];
    const ignored = originFactIds(facts);
    expect(ignored.has("f_origin")).toBe(true);
    expect(ignored.has("f_goal")).toBe(true);
    expect(ignored.has("f_meta")).toBe(true);
    expect(ignored.has("f_bin")).toBe(false);

    // Regression 1 (same broad `recon` prefix + 1 shared discovered fact, orthogonal targets):
    const httpDiff = possibility("pos_http", {
      path: "recon/host-a",
      description:
        "对 10.0.177.1:9105 的 Python BaseHTTP 服务进行差分路由与源码泄露探索：测试查询参数、路径穿越、Host 变体与 traceback",
      sources: ["f_bin"],
    });
    const templateBuild = possibility("pos_build", {
      path: "recon/build-source",
      description:
        "以 VM_KEY07、0x6d6a031f1105170c、Build ID 与页面标题为指纹在工作区与公开元数据定位同族生成器或 A3-05 源码映射",
      sources: ["f_bin"],
    });
    expect(
      descriptionSimilarity(httpDiff.description, templateBuild.description).jaccard,
    ).toBeLessThan(0.08);
    expect(
      shouldSkipDuplicateAtDispatch(templateBuild, httpDiff, 0.5, { ignoredSourceIds: ignored })
        .skip,
    ).toBe(false);

    // Regression 2 (same category path `recon/binary-vm` + 1 shared fact, completely disjoint mechanisms):
    const initAudit = possibility("pos_init", {
      path: "recon/binary-vm",
      description:
        "审计进入 main 前的初始化与内存改写链：检查 .init_array/.preinit_array、入口 PLT 及构造器，在 _start 前后对比 0x4010-0x404b 并监控 mprotect/mmap",
      sources: ["f_bin"],
    });
    const siblingDiff = possibility("pos_sibling", {
      path: "recon/binary-vm",
      description:
        "转向还原出题生成器：对比同系列兄弟题 A3-06 的 Go 版 validator 二进制以反推 f2-05 的加密算法与包装约定",
      sources: ["f_bin"],
    });
    expect(
      shouldSkipDuplicateAtDispatch(siblingDiff, initAudit, 0.5, { ignoredSourceIds: ignored })
        .skip,
    ).toBe(false);

    // Watchdog decide() should route disjoint pairs to gray-zone semantic review instead of hard-killing.
    const activeDecision = decide(
      { taskId: "task-1", active: [httpDiff, templateBuild], facts },
      0.5,
    );
    expect(activeDecision.terminate).toEqual([]);
    expect(activeDecision.ambiguousPairs).toHaveLength(1);

    // Genuine semantic duplicates on identical paths still get dropped pre-dispatch.
    const webDupA = possibility("pos_w1", {
      path: "recon/web",
      description: "探测 Web 登录口与表单认证",
      sources: ["f_bin"],
    });
    const webDupB = possibility("pos_w2", {
      path: "recon/web",
      description: "扫描 Web 目录与认证接口",
      sources: ["f_bin"],
    });
    expect(
      shouldSkipDuplicateAtDispatch(webDupB, webDupA, 0.5, { ignoredSourceIds: ignored }).skip,
    ).toBe(true);

    // Distinct mechanism sub-paths sharing a pivot fact or assetId must not be auto-dropped.
    const fPivot = { id: "f_pivot", content: "Jolokia endpoint exposed", path: "surface/jolokia", assetId: "asset_web" };
    const ignoredPivot = originFactIds([...facts, fPivot]);
    const mechanismA = possibility("pos_m1", {
      path: "exploit/service/mechanism-alpha",
      description: "尝试通过 Logback JMX MBean 加载远程 XML 实现 JNDI 回调利用",
      sources: ["f_pivot"],
      assetId: "asset_web",
    });
    const mechanismB = possibility("pos_m2", {
      path: "exploit/service/mechanism-beta",
      description: "使用 Tomcat MBeanFactory 注册隔离只读 Context 并映射静态目录",
      sources: ["f_pivot"],
      assetId: "asset_web",
    });
    expect(
      shouldSkipDuplicateAtDispatch(mechanismB, mechanismA, 0.5, {
        ignoredSourceIds: ignoredPivot,
      }).skip,
    ).toBe(false);

    // Normalized target instance keys match across assetId + ip:port representations
    // while distinguishing distinct service ports on the same IP.
    const factsMap = new Map([
      [
        "f_auth_pg",
        {
          id: "f_auth_pg",
          content: "admin session on 10.0.177.241:5050",
          path: "exploit/auth/session",
          assetId: "asset_pg5050",
        },
      ],
    ]);
    const pgLineA = possibility("pos_pg_a", {
      path: "exploit/pgadmin/10.0.177.241:5050/server-create-to-rce",
      description: "尝试创建 postgres server 触发 RCE",
      sources: ["f_auth_pg"],
    });
    const pgLineB = possibility("pos_pg_b", {
      path: "exploit/rce/10.0.177.241/pgadmin",
      description: "深挖 pgAdmin 自身文件读取与命令执行面",
      sources: ["f_auth_pg"],
    });
    const nexusLine = possibility("pos_nx", {
      path: "exploit/lfi/10.0.177.240:8081",
      description: "测试 10.0.177.240:8081 路径穿越",
      sources: [],
    });
    expect(isDeepExploitStagePath(pgLineA.path)).toBe(true);
    expect(isDeepExploitStagePath("surface/web")).toBe(false);
    const keysA = extractTargetInstanceKeys(pgLineA, factsMap);
    const keysB = extractTargetInstanceKeys(pgLineB, factsMap);
    const keysNx = extractTargetInstanceKeys(nexusLine, factsMap);
    expect([...keysA].some((k) => keysB.has(k))).toBe(true);
    expect([...keysA].some((k) => keysNx.has(k))).toBe(false);
  });
});
