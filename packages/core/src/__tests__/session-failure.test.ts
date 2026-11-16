import { describe, expect, it } from "vitest";
import { describeSessionFailure } from "../agent/pi-runtime.ts";
import { buildDiscoveryPrompt } from "../agent/prompts.ts";
import type { AssembledContext } from "../context/context.ts";
import type { Goal, Possibility } from "../types.ts";

/**
 * Model-error detection (`stopReason === "error"`).
 *
 * `prompt()` resolves when the run *ends*, including when the model errored.
 * A caller that treats the resolved promise as success records a hard failure
 * as `completed` — which is how an agent that died in 2.8s with zero tokens
 * landed as a completed run and kept its Possibility claimed.
 */

describe("describeSessionFailure", () => {
  it("flags a turn whose final assistant message errored", () => {
    const failure = describeSessionFailure({
      messages: [
        { role: "user", blocks: [] },
        { role: "assistant", stopReason: "error", errorMessage: "malformed SSE", blocks: [] },
      ],
    });
    expect(failure.failed).toBe(true);
    expect(failure.stopReason).toBe("error");
    expect(failure.errorMessage).toBe("malformed SSE");
  });

  it("flags a turn that carries only an errorMessage", () => {
    const failure = describeSessionFailure({
      messages: [{ role: "assistant", errorMessage: "provider 500", blocks: [] }],
    });
    expect(failure.failed).toBe(true);
    expect(failure.errorMessage).toBe("provider 500");
  });

  it("does not flag a clean turn", () => {
    const failure = describeSessionFailure({
      messages: [{ role: "assistant", stopReason: "endTurn", blocks: [] }],
    });
    expect(failure.failed).toBe(false);
  });

  it("ignores an earlier error that a later turn recovered from", () => {
    // Pi retries internally; only the final message decides the run's fate.
    const failure = describeSessionFailure({
      messages: [
        { role: "assistant", stopReason: "error", errorMessage: "transient", blocks: [] },
        { role: "assistant", stopReason: "endTurn", blocks: [] },
      ],
    });
    expect(failure.failed).toBe(false);
  });

  it("does not treat an operator abort as a model failure", () => {
    // Aborts have a dedicated orchestration path; they are not errors.
    const failure = describeSessionFailure({
      messages: [{ role: "assistant", stopReason: "aborted", blocks: [] }],
    });
    expect(failure.failed).toBe(false);
  });

  it("reports no failure for an empty message log", () => {
    expect(describeSessionFailure({ messages: [] }).failed).toBe(false);
  });
});

/**
 * Category-routed playbooks.
 *
 * The default discovery prompt is a web-pentest prompt. Handed a stripped ELF
 * (f2-05), an agent following it fires HTTP requests at a file server and
 * never runs `strings`. The category picks the opening move.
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
  description: "分析目标",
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

const build = (category?: string) =>
  buildDiscoveryPrompt({
    possibility,
    taskId: "task_1",
    context: emptyContext,
    goals: [goal],
    assets: [],
    workspace: "/tmp/ws",
    progressLogPath: "/tmp/ws/progress.log",
    ...(category ? { category } : {}),
  });

describe("category playbooks", () => {
  it("gives a reverse task a binary-analysis workflow, not a web one", () => {
    const prompt = build("reverse");
    expect(prompt).toContain("逆向分析 Agent");
    expect(prompt).toContain("strings");
    expect(prompt).toContain("readelf");
    expect(prompt).toContain("objdump");
    // The web vocabulary is what sends the agent at a nonexistent endpoint.
    expect(prompt).toContain("不要去扫端口、发 HTTP 请求");
  });

  it("gives a pentest task multi-stage discipline", () => {
    const prompt = build("pentest");
    expect(prompt).toContain("红队渗透 Agent");
    expect(prompt).toContain("多阶段");
    // Multi-flag tasks must not stop at the first flag.
    expect(prompt).toContain("不要解出一个就停");
  });

  it("gives a pwn task a memory-corruption workflow", () => {
    const prompt = build("pwn");
    expect(prompt).toContain("二进制漏洞利用 Agent");
    expect(prompt).toContain("内存安全");
  });

  it("gives a cloud task a cloud-resource workflow", () => {
    const prompt = build("cloud");
    expect(prompt).toContain("云环境安全评估 Agent");
    expect(prompt).toContain("对象存储");
  });

  it("keeps the web default when no category is known", () => {
    const prompt = build();
    expect(prompt).toContain("渗透测试探索 Agent");
    expect(prompt).not.toContain("逆向分析 Agent");
  });

  it("still carries the shared Goal and JSON contracts in every playbook", () => {
    for (const category of ["reverse", "pwn", "pentest", "cloud", "misc", undefined]) {
      const prompt = build(category);
      expect(prompt).toContain("拿到 flag");
      expect(prompt).toContain('"facts"');
      expect(prompt).toContain('"possibilities"');
      expect(prompt).toContain("无权宣布达成");
    }
  });
});
