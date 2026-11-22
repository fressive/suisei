import { describe, expect, it } from "vitest";
import {
  BRUTE_FORCE_LIST_PATHS,
  BRUTE_FORCE_WORDLIST_TIERS,
  isBruteForceFailure,
  isBruteForceSuccess,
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

  it("keeps login brute force available immediately without evidence gating", () => {
    const report = computeCoverage({
      facts: [],
      possibilities: [],
      goals: [goal],
      category: "web",
    });
    expect(report.untried.map((f) => f.id)).toContain("auth-brute");
    expect(report.untried.map((f) => f.id)).toContain("auth");
  });

  it("does not impose brute-force prohibitions in agent or planner prompts", () => {
    const agent = buildDiscoverySystemPrompt({ taskId: "t1", webAccessEnabled: true });
    const planner = buildPlanPrompt({
      taskId: "t1",
      taskTitle: "x",
      category: "web",
      goals: [goal],
      facts: [],
      possibilities: [],
    } as never);

    expect(agent).toContain(BRUTE_FORCE_LIST_PATHS.passwords);
    expect(agent).toContain("common-100.txt");
    expect(agent).not.toContain("禁止在无明显提示下进行爆破");
    expect(agent).not.toContain("无明确线索时禁止直接使用 10 万级词表");
    expect(planner).not.toContain("禁止在无明显提示下规划爆破方向");
    expect(planner).not.toContain("不得规划 10 万级词表");
    expect(BRUTE_FORCE_WORDLIST_TIERS[0]).toBe("common-100.txt");
  });
});
