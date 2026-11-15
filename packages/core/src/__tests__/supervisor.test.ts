import { describe, expect, it } from "vitest";
import {
  decide,
  detectOverlaps,
  originFactIds,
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
});
