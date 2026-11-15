import { describe, expect, it } from "vitest";
import { buildDiscoveryPrompt } from "../agent/prompts.ts";
import type { AssembledContext } from "../context/context.ts";
import type { Goal, Possibility } from "../types.ts";

/**
 * The discovery prompt (spec §5.1).
 *
 * The directive has to tell the agent two things it cannot guess:
 *
 *  1. it may submit a result for judgment, but it may not seal a Goal
 *  2. on a platform whose target only exists after a container starts, which
 *     command starts it
 *
 * Without (2) the agent has no address to attack and burns its whole budget
 * asking for one.
 */

const emptyContext: AssembledContext = {
  scope: [],
  delta: [],
  pruned: { kept: [], dropped: 0, ancestorsTruncated: false },
  seenFactIds: [],
};

const possibility: Possibility = {
  id: "pos_1",
  taskId: "task_1",
  description: "攻击目标",
  creator: "main-agent",
  owner: null,
  claimedAt: null,
  lastSeenAt: null,
  toFactId: null,
  toGoalId: null,
  path: "",
  createdAt: "2026-01-01T00:00:00.000Z",
  concludedAt: null,
  seq: 1,
};

const goal: Goal = {
  id: "goal_1",
  taskId: "task_1",
  description: "拿到 flag",
  checkerKind: "programmatic",
  checkerName: "tsec-submit",
  criteria: "平台接受提交的 flag",
  satisfied: false,
  satisfiedAt: null,
  satisfiedByFactId: null,
  createdAt: "2026-01-01T00:00:00.000Z",
};

const build = (checkerHints?: string) =>
  buildDiscoveryPrompt({
    possibility,
    context: emptyContext,
    goals: [goal],
    assets: [],
    workspace: "/tmp/ws",
    progressLogPath: "/tmp/ws/progress.log",
    ...(checkerHints ? { checkerHints } : {}),
  });

describe("discovery prompt", () => {
  it("tells the agent it may submit a result but not seal a Goal", () => {
    const prompt = build();
    expect(prompt).toContain("submit_result");
    expect(prompt).toContain("无权宣布达成");
    // The tool writes nothing — the main agent records the judgment.
    expect(prompt).toContain("不写入图");
  });

  it("includes the platform commands when the agent needs them", () => {
    const prompt = build(
      [
        "调用 `submit_result` 工具提交结果。",
        "",
        "本任务来自外部平台，入口地址可能需要先启动容器才能获得：",
        "- 启动容器: suisei tsec start task_1",
        "- 关闭容器: suisei tsec close task_1",
      ].join("\n"),
    );
    expect(prompt).toContain("suisei tsec start task_1");
    expect(prompt).toContain("suisei tsec close task_1");
  });

  it("does not invent platform commands when there are none", () => {
    const prompt = build("只有 submit_result 提示。");
    expect(prompt).not.toContain("tsec start");
  });

  it("states the Goal and its criteria", () => {
    const prompt = build();
    expect(prompt).toContain("拿到 flag");
    expect(prompt).toContain("平台接受提交的 flag");
  });

  it("always states the JSON output contract", () => {
    const prompt = build();
    expect(prompt).toContain('"facts"');
    expect(prompt).toContain('"possibilities"');
    expect(prompt).toContain("只包含 JSON");
  });
});
