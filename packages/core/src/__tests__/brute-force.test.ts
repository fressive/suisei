import { describe, expect, it } from "vitest";
import {
  BRUTE_FORCE_AGENT_RULE,
  BRUTE_FORCE_LIST_PATHS,
  BRUTE_FORCE_MAX_TIER_WITHOUT_HINT,
  BRUTE_FORCE_NEGATIVE_CHECK_RULE,
  BRUTE_FORCE_NEGATIVE_RULE,
  BRUTE_FORCE_PLANNER_RULE,
  BRUTE_FORCE_WORDLIST_TIERS,
  isBruteForceFailure,
  isBruteForceSuccess,
  validateBruteForceNegative,
} from "../orchestrator/brute-force.ts";
import { classifyFact } from "../orchestrator/chain-rules.ts";
import { computeCoverage } from "../orchestrator/coverage.ts";
import { buildDiscoverySystemPrompt } from "../agent/prompts.ts";
import { buildPlanPrompt } from "../orchestrator/planner.ts";
import type { Fact, Goal } from "../types.ts";

const fact = (content: string, path: string): Fact =>
  ({
    id: `f_${content.length}`,
    taskId: "t1",
    content,
    path,
    assetId: null,
    origin: "agent",
    discoveredBy: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    seq: 1,
  }) as Fact;

const goal: Goal = {
  id: "g1",
  taskId: "t1",
  description: "get flag",
  checkerKind: "manual",
  checkerName: null,
  criteria: "",
  createdAt: "2026-01-01T00:00:00.000Z",
  satisfiedAt: null,
} as Goal;

describe("brute-force discipline", () => {
  it("reads a failed brute force as a failure, not a credential", () => {
    for (const content of [
      "SSH 22 admin 用 common-100.txt 爆破失败，共尝试 100 个口令",
      "对 mysql 口令爆破失败，未命中",
      "口令爆破无果",
      "弱口令尝试失败",
      "爆破失败",
      "穷举未命中任何口令",
    ]) {
      expect(isBruteForceFailure(content)).toBe(true);
    }
  });

  it("does not mistake a successful brute force for a failure", () => {
    for (const content of [
      "爆破得到弱口令 admin:ofbiz",
      "在 /login 爆破成功，拿到 admin:ofbiz",
      "找到凭据 admin:ofbiz",
      "开放 80 端口运行 nginx",
      "SQL 注入成功读取 users 表",
    ]) {
      expect(isBruteForceFailure(content)).toBe(false);
    }
    expect(isBruteForceSuccess("爆破得到弱口令 admin:ofbiz")).toBe(true);
  });

  it("stops deriving a credential direction from a failed brute force", () => {
    // The bug this guards: a failed attempt was classified as a credential,
    // so the chain rules told the planner to "use this credential to log in".
    expect(classifyFact(fact("SSH 22 admin 用 common-100.txt 爆破失败", "cred/ssh"))).toBeNull();
    expect(classifyFact(fact("口令爆破无果", "cred/ssh"))).toBeNull();
    // A real credential still derives the direction.
    expect(classifyFact(fact("爆破得到弱口令 admin:ofbiz", "cred/ssh"))).toBe("credential");
  });

  it("requires a failed brute force to state its scope", () => {
    // Unbounded failure: rejected, because it reads as "not guessable".
    expect(validateBruteForceNegative("爆破失败")).not.toBeNull();
    expect(validateBruteForceNegative("对 mysql 口令爆破失败，未命中")).not.toBeNull();
    // Bounded failure: accepted.
    expect(
      validateBruteForceNegative("SSH 22: 3 users x 100 passwords (common-100.txt) 全部失败"),
    ).toBeNull();
    expect(validateBruteForceNegative("用 common-100.txt 爆破失败")).toBeNull();
    expect(validateBruteForceNegative("对 admin 尝试 100 个口令，全部失败")).toBeNull();
    // Not a failure at all: not the validator's business.
    expect(validateBruteForceNegative("爆破得到弱口令 admin:ofbiz")).toBeNull();
    expect(validateBruteForceNegative("开放 80 端口运行 nginx")).toBeNull();
  });

  it("gives the rejection a copyable example", () => {
    const reason = validateBruteForceNegative("爆破失败")?.reason ?? "";
    expect(reason).toContain("词表");
    expect(reason).toContain("users x");
  });

  it("keeps login brute force out of the planner's untried list without evidence", () => {
    const report = computeCoverage({
      facts: [],
      possibilities: [],
      goals: [goal],
      category: "web",
    });
    expect(report.untried.map((f) => f.id)).not.toContain("auth-brute");
    expect(report.gated.map((f) => f.id)).toContain("auth-brute");
    // The non-brute-force part of the auth family is still offered.
    expect(report.untried.map((f) => f.id)).toContain("auth");
  });

  it("does not open the brute-force gate on a failed brute force", () => {
    const report = computeCoverage({
      facts: [fact("SSH 22 admin 用 common-100.txt 爆破失败", "cred/ssh")],
      possibilities: [],
      goals: [goal],
      category: "web",
    });
    expect(report.gated.map((f) => f.id)).toContain("auth-brute");
    expect(report.untried.map((f) => f.id)).not.toContain("auth-brute");
  });

  it("opens the brute-force gate once the target supplies a credential hint", () => {
    const report = computeCoverage({
      facts: [fact("在 /config.yml 找到硬编码凭据 admin:ofbiz", "recon/app")],
      possibilities: [],
      goals: [goal],
      category: "web",
    });
    expect(report.gated.map((f) => f.id)).not.toContain("auth-brute");
    expect(report.untried.map((f) => f.id)).toContain("auth-brute");
  });

  it("speaks one vocabulary to both the agent and the planner", () => {
    const agent = buildDiscoverySystemPrompt({ taskId: "t1", webAccessEnabled: true });
    const planner = buildPlanPrompt({
      taskId: "t1",
      taskTitle: "x",
      category: "web",
      goals: [goal],
      facts: [],
      possibilities: [],
    } as never);

    for (const text of [agent, planner]) {
      expect(text).toContain("common-100.txt");
      expect(text).toContain("10 万级");
      expect(text).toContain(BRUTE_FORCE_LIST_PATHS.passwords);
    }
    // Both ban an unprompted brute force.
    expect(agent).toContain("禁止在无明显提示下进行爆破");
    expect(planner).toContain("禁止在无明显提示下规划爆破方向");
    // The writer states the scope; the reader checks it.
    expect(agent).toContain("严谨限定负结论边界");
    expect(planner).toContain("核验负结论的覆盖边界");
  });

  it("keeps the rule texts in sync with the exported constants", () => {
    expect(BRUTE_FORCE_AGENT_RULE).toContain("禁止在无明显提示下进行爆破");
    expect(BRUTE_FORCE_PLANNER_RULE).toContain("禁止在无明显提示下规划爆破方向");
    expect(BRUTE_FORCE_NEGATIVE_RULE).toContain("严谨限定负结论边界");
    expect(BRUTE_FORCE_NEGATIVE_CHECK_RULE).toContain("核验负结论的覆盖边界");
    // The tier ladder the rules name is the one the module exports.
    expect(BRUTE_FORCE_WORDLIST_TIERS[0]).toBe("common-100.txt");
    expect(BRUTE_FORCE_MAX_TIER_WITHOUT_HINT).toBe("common-1k.txt");
    expect(BRUTE_FORCE_WORDLIST_TIERS).toContain(BRUTE_FORCE_MAX_TIER_WITHOUT_HINT);
  });
});
