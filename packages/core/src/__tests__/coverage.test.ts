import { describe, expect, it } from "vitest";
import {
  computeCoverage,
  renderCoverageDiscipline,
  renderCoverageSection,
  SURFACE_FAMILIES,
} from "../orchestrator/coverage.ts";
import type { Fact, Goal, Possibility } from "../types.ts";

/**
 * Coverage.
 *
 * The property under test: a surface nobody has touched is reported as
 * `untried`, a surface with a live line as `open`, and a surface with history
 * as `tried`. `untried` is the whole point — it is what stops the planner
 * re-proposing a spent direction while a fresh one sits unopened.
 */

const fact = (path: string, content = "x"): Fact => ({
  id: `f_${path}_${content}`,
  taskId: "t",
  content,
  path,
  assetId: null,
  origin: "agent",
  discoveredBy: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  seq: 1,
});

const possibility = (path: string, overrides: Partial<Possibility> = {}): Possibility => ({
  id: `pos_${path}`,
  taskId: "t",
  description: "d",
  creator: "agent",
  owner: null,
  claimedAt: null,
  lastSeenAt: null,
  toFactId: null,
  toGoalId: null,
  path,
  createdAt: "2026-01-01T00:00:00.000Z",
  concludedAt: null,
  seq: 1,
  ...overrides,
});

const goal = (satisfied: boolean): Goal =>
  ({
    id: "g1",
    taskId: "t",
    description: "取得 flag",
    satisfied,
    checkerKind: "manual",
    checkerName: null,
    criteria: "",
    createdAt: "2026-01-01T00:00:00.000Z",
    satisfiedAt: null,
  }) as Goal;

describe("coverage computation", () => {
  it("reports a brand-new Task as all untried", () => {
    const report = computeCoverage({ facts: [], possibilities: [] });
    expect(report.untried).toHaveLength(SURFACE_FAMILIES.length);
    expect(report.open).toHaveLength(0);
    expect(report.tried).toHaveLength(0);
  });

  it("marks a family with a live Possibility as open", () => {
    const report = computeCoverage({
      facts: [],
      possibilities: [possibility("cred/use")],
    });
    expect(report.open.map((f) => f.id)).toContain("auth");
    expect(report.untried.map((f) => f.id)).not.toContain("auth");
  });

  it("marks a family with Facts but no live line as tried", () => {
    const report = computeCoverage({
      facts: [fact("recon/host-a")],
      possibilities: [],
    });
    expect(report.tried.map((f) => f.id)).toContain("recon");
    expect(report.untried.map((f) => f.id)).not.toContain("recon");
  });

  it("treats a concluded Possibility as history, not as open", () => {
    const report = computeCoverage({
      facts: [],
      possibilities: [possibility("inject/x", { toFactId: "f1" })],
    });
    expect(report.tried.map((f) => f.id)).toContain("injection");
    expect(report.open).toHaveLength(0);
  });

  it("prefers open over tried when a family has both", () => {
    const report = computeCoverage({
      facts: [fact("file/a")],
      possibilities: [possibility("file/b")],
    });
    expect(report.open.map((f) => f.id)).toContain("file");
    expect(report.tried.map((f) => f.id)).not.toContain("file");
  });

  it("keeps untouched families untouched while others are worked", () => {
    const report = computeCoverage({
      facts: [fact("recon/host-a")],
      possibilities: [possibility("cred/use")],
    });
    const untriedIds = report.untried.map((f) => f.id);
    expect(untriedIds).toContain("lateral");
    expect(untriedIds).toContain("harvest");
    expect(untriedIds).not.toContain("recon");
    expect(untriedIds).not.toContain("auth");
  });

  it("stops listing the harvest family as untried once every Goal is satisfied", () => {
    // Nothing was harvested, but the Task is done — reporting "go collect the
    // flag" as an untried surface would push the planner after a flag it
    // already has.
    const report = computeCoverage({
      facts: [],
      possibilities: [],
      goals: [goal(true)],
    });
    expect(report.untried.map((f) => f.id)).not.toContain("harvest");
    expect(report.tried.map((f) => f.id)).toContain("harvest");
    // The other families are unaffected.
    expect(report.untried.map((f) => f.id)).toContain("lateral");
  });

  it("still lists the harvest family as untried while a Goal is outstanding", () => {
    const report = computeCoverage({
      facts: [],
      possibilities: [],
      goals: [goal(false)],
    });
    expect(report.untried.map((f) => f.id)).toContain("harvest");
  });

  it("omits lateral movement on single-flag web tasks until internal network signals appear", () => {
    const cleanSingle = computeCoverage({
      facts: [],
      possibilities: [],
      category: "web",
      expectedFlagCount: 1,
    });
    expect(cleanSingle.untried.map((f) => f.id)).not.toContain("lateral");

    const withInternalNet = computeCoverage({
      facts: [fact("recon/net", "发现内网跳板主机 172.20.0.4:22")],
      possibilities: [],
      category: "web",
      expectedFlagCount: 1,
    });
    expect(withInternalNet.untried.map((f) => f.id)).toContain("lateral");

    const multiFlag = computeCoverage({
      facts: [],
      possibilities: [],
      category: "web",
      expectedFlagCount: 4,
    });
    expect(multiFlag.untried.map((f) => f.id)).toContain("lateral");
  });
});

describe("coverage rendering", () => {
  it("names the untried families and their probes", () => {
    const report = computeCoverage({ facts: [], possibilities: [] });
    const text = renderCoverageSection(report).join("\n");
    expect(text).toContain("尚未尝试");
    expect(text).toContain("侦察与指纹");
    // The probes are what make the family actionable.
    expect(text).toContain("目录与备份文件枚举");
  });

  it("warns against re-running a tried family without new evidence", () => {
    const report = computeCoverage({ facts: [fact("recon/x")], possibilities: [] });
    const text = renderCoverageSection(report).join("\n");
    expect(text).toContain("已尝试");
    expect(text).toContain("不要再原样重试");
  });

  it("says so when nothing is left untried", () => {
    // Cover every family with a Fact.
    const facts = SURFACE_FAMILIES.map((f) => fact(`${f.namespaces[0]}/x`));
    const report = computeCoverage({ facts, possibilities: [] });
    const text = renderCoverageSection(report).join("\n");
    expect(text).toContain("所有已知攻击面族都已有动作");
  });

  it("gives a Subagent the advance-vs-wander discipline", () => {
    const report = computeCoverage({ facts: [], possibilities: [] });
    const text = renderCoverageDiscipline(report).join("\n");
    expect(text).toContain("推进纪律");
    expect(text).toContain("不是终点");
    expect(text).toContain("尚未尝试的攻击面族");
  });

  it("omits the untried tail when there is nothing to name", () => {
    const facts = SURFACE_FAMILIES.map((f) => fact(`${f.namespaces[0]}/x`));
    const report = computeCoverage({ facts, possibilities: [] });
    const text = renderCoverageDiscipline(report).join("\n");
    expect(text).not.toContain("尚未尝试的攻击面族");
  });
});
