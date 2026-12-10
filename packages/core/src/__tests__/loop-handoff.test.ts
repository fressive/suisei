import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  BashLoopDetector,
  createSandboxedBuiltinTools,
  normalizeBashLoopSignature,
  normalizeBashOutputFingerprint,
} from "../agent/sandbox-tools.ts";
import { buildDiscoverySystemPrompt } from "../agent/prompts.ts";
import { buildPlanPrompt } from "../orchestrator/planner.ts";
import { compileRetryHandoffDigest } from "../orchestrator/retry-handoff.ts";
import type { AgentRunSummary, Fact, Goal, Possibility } from "../types.ts";

describe("anti-loop detector, sandbox label, and retry handoff compiler", () => {
  const dirs: string[] = [];

  const makeTmp = (prefix: string): string => {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  };

  afterEach(() => {
    while (dirs.length > 0) {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  it("normalizes host/ip/numeric tokens into a stable command skeleton", () => {
    const a = normalizeBashLoopSignature(
      "curl -s http://10.0.173.80:8080/api/items/12?page=1",
    );
    const b = normalizeBashLoopSignature(
      "curl -s http://10.0.173.99:9000/api/items/45?page=2",
    );
    expect(a).toBe(b);
    expect(a).toContain("<HOST>");
    expect(a).toContain("<N>");

    const outA = normalizeBashOutputFingerprint(
      "\x1b[31m2026-12-05T10:00:01Z HTTP 403 from 10.0.173.80\x1b[0m",
      false,
    );
    const outB = normalizeBashOutputFingerprint(
      "2026-12-05T10:05:19Z HTTP 403 from 10.0.173.99",
      false,
    );
    expect(outA).toBe(outB);
  });

  it("flags 3 consecutive identical-skeleton bash calls with no-progress output, and resets on edit/write", async () => {
    const detector = new BashLoopDetector(3);
    expect(
      detector.recordBash("curl http://10.0.0.5/admin?id=1", "403 Forbidden").repeated,
    ).toBe(false);
    expect(
      detector.recordBash("curl http://10.0.0.5/admin?id=2", "403 Forbidden").repeated,
    ).toBe(false);
    const third = detector.recordBash("curl http://10.0.0.5/admin?id=3", "403 Forbidden");
    expect(third.repeated).toBe(true);
    expect(third.streak).toBe(3);

    // Meaningful output change breaks the streak
    const fourth = detector.recordBash(
      "curl http://10.0.0.5/admin?id=4",
      "200 OK welcome admin",
    );
    expect(fourth.repeated).toBe(false);
    expect(fourth.streak).toBe(1);

    // End-to-end tool wiring: repeating `cat note.txt` 3 times triggers warning,
    // and editing `note.txt` via `write` resets the streak cleanly.
    const root = makeTmp("suisei-loop-tool-");
    const artifacts = join(root, "artifacts");
    mkdirSync(artifacts, { recursive: true });
    writeFileSync(join(root, "note.txt"), "same-content\n", "utf8");

    const tools = createSandboxedBuiltinTools(root, {
      dataRoot: root,
      taskRoot: root,
      sharedArtifactsDir: artifacts,
      isolationLayer: "restricted-fallback",
    });
    const bash = tools.find((t) => t.name === "bash")!;
    const write = tools.find((t) => t.name === "write")!;

    const r1 = await bash.execute("b1", { command: "cat note.txt" }, undefined, undefined, undefined as never);
    expect((r1.content[0] as { text: string }).text).not.toContain("[反打转提醒]");
    const r2 = await bash.execute("b2", { command: "cat note.txt" }, undefined, undefined, undefined as never);
    expect((r2.content[0] as { text: string }).text).not.toContain("[反打转提醒]");
    const r3 = await bash.execute("b3", { command: "cat note.txt" }, undefined, undefined, undefined as never);
    expect((r3.content[0] as { text: string }).text).toContain("[反打转提醒]");

    // Writing a file resets loop detector streak cleanly
    await write.execute(
      "w1",
      { path: join(root, "note.txt"), content: "same-content\n" },
      undefined,
      undefined,
      undefined as never,
    );
    const r4 = await bash.execute("b4", { command: "cat note.txt" }, undefined, undefined, undefined as never);
    expect((r4.content[0] as { text: string }).text).not.toContain("[反打转提醒]");
  });

  it("reminds agents in system prompt to distinguish local sandbox from target host", () => {
    const sysPrompt = buildDiscoverySystemPrompt({
      taskId: "task_x",
    });
    expect(sysPrompt).toContain("区分本地沙盒与远端靶机");
  });

  it("compiles RetryHandoff digest only when prior runs exist and injects it into Planner prompt", () => {
    const baseFact = (overrides: Partial<Fact>): Fact => ({
      id: "aaaaaaaa11111111",
      taskId: "t_handoff",
      content: "fact content",
      path: "recon/service",
      assetId: null,
      origin: "agent",
      discoveredBy: "agent_1",
      dynamic: false,
      containerEpoch: 1,
      createdAt: "2026-12-05T00:00:00.000Z",
      seq: 1,
      ...overrides,
    });

    const basePos = (overrides: Partial<Possibility>): Possibility => ({
      id: "pppppppp11111111",
      taskId: "t_handoff",
      description: "尝试路径",
      creator: "planner",
      owner: null,
      claimedAt: null,
      lastSeenAt: null,
      toFactId: null,
      toGoalId: null,
      path: "web/auth",
      createdAt: "2026-12-05T00:00:00.000Z",
      concludedAt: null,
      seq: 1,
      ...overrides,
    });

    // Fresh task with no prior agent runs -> undefined
    expect(
      compileRetryHandoffDigest({
        taskId: "t_fresh",
        taskTitle: "fresh",
        facts: [baseFact({ id: "1111111100000000", path: "__origin__" })],
        possibilities: [basePos()],
        agentRuns: [],
      }),
    ).toBeUndefined();

    const emptyTokens = {
      input: 800,
      output: 200,
      cacheRead: 0,
      cacheWrite: 0,
      cached: 0,
      reasoning: 0,
      totalTokens: 1000,
      cost: 0,
      calls: 1,
    };

    const runs: AgentRunSummary[] = [
      {
        id: "agent_1",
        taskId: "t_handoff",
        kind: "subagent",
        parentAgentId: "planner_1",
        possibilityId: "pppppppp11111111",
        round: 1,
        model: "m1",
        status: "completed",
        startedAt: "2026-12-05T00:00:00.000Z",
        finishedAt: "2026-12-05T00:02:00.000Z",
        factIds: ["bbbbbbbb22222222"],
        spawnedPossibilityIds: [],
        claimedGoalIds: [],
        messageCount: 5,
        thinkingCount: 2,
        toolCallCount: 4,
        totalTokens: 1000,
        tokenUsage: { total: emptyTokens, byModel: [] },
        durationMs: 120000,
      },
      {
        id: "agent_2",
        taskId: "t_handoff",
        kind: "subagent",
        parentAgentId: "planner_1",
        possibilityId: "pppppppp22222222",
        round: 2,
        model: "m1",
        status: "timeout",
        startedAt: "2026-12-05T00:02:00.000Z",
        finishedAt: "2026-12-05T00:10:00.000Z",
        error: "time budget exhausted",
        factIds: [],
        spawnedPossibilityIds: [],
        claimedGoalIds: [],
        messageCount: 8,
        thinkingCount: 3,
        toolCallCount: 6,
        totalTokens: 2000,
        tokenUsage: { total: { ...emptyTokens, totalTokens: 2000 }, byModel: [] },
        durationMs: 480000,
      },
    ];

    const facts: Fact[] = [
      baseFact({ id: "0000000011111111", path: "__origin__", seq: 1 }),
      baseFact({
        id: "bbbbbbbb22222222",
        path: "auth/jwt-secret",
        content: "已拿到签名密钥 dev-secret-key",
        seq: 2,
      }),
      baseFact({
        id: "cccccccc33333333",
        path: "negative/sqli-login",
        content: "登录接口使用参数化查询，SQLi 不可利用",
        seq: 3,
      }),
      baseFact({
        id: "dddddddd44444444",
        path: "recon/chal-01",
        origin: "external",
        content: "靶场容器已重启进入第 14 个实例",
        seq: 4,
      }),
      baseFact({
        id: "eeeeeeee55555555",
        path: "infra/backend-down",
        content: "GET / 返回 502",
        seq: 5,
      }),
    ];

    const possibilities: Possibility[] = [
      basePos({
        id: "pppppppp11111111",
        path: "negative/sqli-login",
        description: "SQLi 登录绕过",
        owner: "agent_1",
        toFactId: "cccccccc33333333",
        concludedAt: "2026-12-05T00:02:00.000Z",
        seq: 1,
      }),
      basePos({
        id: "pppppppp22222222",
        path: "auth/jwt-forge",
        description: "用 dev-secret-key 伪造 admin JWT 访问 /admin/export",
        seq: 2,
      }),
    ];

    const digest = compileRetryHandoffDigest({
      taskId: "t_handoff",
      taskTitle: "demo-task",
      facts,
      possibilities,
      agentRuns: runs,
    });
    expect(digest).toBeDefined();
    expect(digest).toContain("累计 Subagent 2 次（已完成 1，超时/失败/中止 1，最高到达第 2 轮）");
    expect(digest).toContain("`bbbbbbbb` (auth/jwt-secret)");
    expect(digest).not.toContain("`dddddddd`");
    expect(digest).not.toContain("`eeeeeeee`");
    expect(digest).toContain("`cccccccc` (negative/sqli-login)");
    expect(digest).toContain("`pppppppp` (auth/jwt-forge)");

    const goal: Goal = {
      id: "goal_1",
      taskId: "t_handoff",
      description: "get flag",
      checkerKind: "manual",
      checkerName: "manual",
      criteria: "get flag",
      satisfied: false,
      satisfiedAt: null,
      satisfiedByFactId: null,
      createdAt: "2026-12-05T00:00:00.000Z",
    };

    const prompt = buildPlanPrompt({
      taskId: "t_handoff",
      taskTitle: "demo-task",
      goals: [goal],
      facts,
      possibilities,
      retryHandoffDigest: digest,
    });
    expect(prompt).toContain("## 重试/恢复交接简报 (RetryHandoff)");
    expect(prompt).toContain("`bbbbbbbb` (auth/jwt-secret)");
  });
});
