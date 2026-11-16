import { describe, expect, it } from "vitest";
import {
  buildDiscoveryPrompt,
  buildInterruptedSummaryPrompt,
  hasInterruptedHistory,
} from "../agent/prompts.ts";
import type { AssembledContext } from "../context/context.ts";
import type { AgentTranscriptMessage, Fact, Goal, Possibility } from "../types.ts";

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
    taskId: "task_1",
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

  it("instructs incremental record_fact usage and JSON possibilities output contract", () => {
    const prompt = build();
    expect(prompt).toContain("record_fact");
    expect(prompt).toContain("一条一条");
    expect(prompt).toContain('"possibilities"');
    expect(prompt).toContain("只包含 JSON");
    expect(prompt).toContain("当前任务 `task_id`: `task_1`");
  });
});

describe("interrupted summary prompt", () => {
  const knownFact: Fact = {
    id: "fact_known_12345678",
    taskId: "task_1",
    content: "目标开放 8080 端口",
    path: "recon",
    assetId: null,
    origin: "agent",
    discoveredBy: "agent-0",
    createdAt: "2026-01-01T00:00:00.000Z",
    seq: 1,
  };

  it("detects whether an interrupted run produced meaningful history", () => {
    const initialUserOnly: AgentTranscriptMessage[] = [
      { role: "user", timestamp: 1, blocks: [{ type: "text", text: "directive" }] },
      { role: "assistant", timestamp: 2, blocks: [{ type: "text", text: "{}" }] },
    ];
    expect(
      hasInterruptedHistory({ messages: initialUserOnly, progressEntries: [], lastText: "{}" }),
    ).toBe(false);

    expect(
      hasInterruptedHistory({
        messages: initialUserOnly,
        progressEntries: [{ phase: "recon/web", goal: "scan endpoints" }],
        lastText: "",
      }),
    ).toBe(true);

    expect(
      hasInterruptedHistory({
        messages: [
          ...initialUserOnly,
          {
            role: "toolResult",
            timestamp: 3,
            toolName: "bash",
            blocks: [{ type: "text", text: "HTTP/1.1 200 OK" }],
          },
        ],
        progressEntries: [],
      }),
    ).toBe(true);
  });

  it("renders stop reason, progress, tool outputs, and strict verification rules", () => {
    const prompt = buildInterruptedSummaryPrompt({
      possibility,
      taskId: "task_1",
      stopReason: "timeout",
      knownFacts: [knownFact],
      assets: [
        {
          id: "asset_1",
          name: "http://127.0.0.1:8080",
          kind: "url",
          state: "up",
          meta: { product: "Apache httpd", version: "2.4.54" },
        },
      ],
      goals: [goal],
      progressEntries: [
        {
          phase: "recon/web",
          goal: "枚举后台路由",
          evidence: ["artifacts/routes.txt"],
          excluded: ["/login 返回 404"],
          next: "检查 /admin",
        },
      ],
      messages: [
        { role: "user", timestamp: 1, blocks: [{ type: "text", text: "ORIGINAL_DIRECTIVE_SKIP" }] },
        {
          role: "assistant",
          timestamp: 2,
          blocks: [
            { type: "toolCall", id: "tc_1", name: "bash", arguments: { command: "curl -i :8080" } },
          ],
        },
        {
          role: "toolResult",
          timestamp: 3,
          toolName: "bash",
          blocks: [{ type: "text", text: "Found /admin panel (HTTP 200)" }],
        },
      ],
      lastText: "正在进一步分析 /admin 页面...",
    });

    expect(prompt).toContain("执行超时 (timeout)");
    expect(prompt).toContain("目标开放 8080 端口");
    expect(prompt).toContain("枚举后台路由");
    expect(prompt).toContain("Found /admin panel (HTTP 200)");
    expect(prompt).toContain("正在进一步分析 /admin 页面...");
    expect(prompt).toContain("task_id: `task_1`");
    expect(prompt).toContain("[Apache httpd 2.4.54]");
    expect(prompt).toContain("宁可少一条，不可脏一条");
    expect(prompt).not.toContain("ORIGINAL_DIRECTIVE_SKIP");
  });
});
