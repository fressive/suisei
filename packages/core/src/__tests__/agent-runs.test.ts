import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { serializeAgentMessages } from "../agent/transcript.ts";
import {
  mergeTokenUsageSummaries,
  summarizeMessagesTokenUsage,
  summarizeRunsTokenUsage,
} from "../agent/usage.ts";
import { Database } from "../db/database.ts";
import { GraphService } from "../graph/graph-service.ts";
import { createSqliteRepositories } from "../repositories/sqlite/index.ts";
import { summarizeAgentRun } from "../repositories/sqlite/mappers.ts";
import { Suisei } from "../suisei.ts";

describe("agent runs and transcript serialization", () => {
  it("serializes user, thinking, toolCall, toolResult, and usage blocks from Pi messages", () => {
    const serialized = serializeAgentMessages([
      {
        role: "user",
        timestamp: 100,
        content: "Inspect target port 8080",
      },
      {
        role: "assistant",
        timestamp: 200,
        model: "MiniMax-M2.5",
        provider: "minimax",
        stopReason: "toolUse",
        usage: {
          input: 120,
          output: 45,
          reasoning: 30,
          totalTokens: 195,
          cost: { total: 0.0021 },
        },
        content: [
          { type: "thinking", thinking: "Checking open HTTP routes first." },
          {
            type: "toolCall",
            id: "tc_1",
            name: "bash",
            arguments: { command: "curl -I http://127.0.0.1:8080" },
          },
          { type: "text", text: "Scanning HTTP service..." },
        ],
      },
      {
        role: "toolResult",
        timestamp: 300,
        toolCallId: "tc_1",
        toolName: "bash",
        isError: false,
        durationMs: 42,
        content: [{ type: "text", text: "HTTP/1.1 200 OK" }],
      },
    ]);

    expect(serialized).toHaveLength(3);
    expect(serialized[0]?.role).toBe("user");
    expect(serialized[0]?.blocks).toEqual([{ type: "text", text: "Inspect target port 8080" }]);

    expect(serialized[1]?.role).toBe("assistant");
    expect(serialized[1]?.usage).toEqual({
      input: 120,
      output: 45,
      reasoning: 30,
      totalTokens: 195,
      cost: 0.0021,
    });
    expect(serialized[1]?.blocks).toEqual([
      { type: "thinking", thinking: "Checking open HTTP routes first." },
      {
        type: "toolCall",
        id: "tc_1",
        name: "bash",
        arguments: { command: "curl -I http://127.0.0.1:8080" },
      },
      { type: "text", text: "Scanning HTTP service..." },
    ]);

    expect(serialized[2]).toMatchObject({
      role: "toolResult",
      toolCallId: "tc_1",
      toolName: "bash",
      isError: false,
      durationMs: 42,
      blocks: [{ type: "text", text: "HTTP/1.1 200 OK" }],
    });
  });

  it("recovers stale running agent_runs when reopening Suisei and blocks running finished tasks", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-agent-recovery-"));
    const dbPath = join(tempDir, "suisei.db");

    const app1 = new Suisei({
      databasePath: dbPath,
      dataRoot: tempDir,
      log: () => undefined,
    });
    const project = app1.graph.createProject("Recovery");
    const task = app1.graph.createTask({
      projectId: project.id,
      title: "Recoverable Task",
      origin: "o",
      goals: [{ description: "flag", checkerKind: "manual" }],
    });
    app1.repos.agentRuns.create({
      id: "agent_stale",
      taskId: task.id,
      kind: "subagent",
      parentAgentId: null,
      possibilityId: null,
      round: 1,
      model: "openai/gpt-5",
      status: "running",
      startedAt: "2026-11-15T00:00:00.000Z",
      finishedAt: null,
      factIds: [],
      spawnedPossibilityIds: [],
      claimedGoalIds: [],
      messages: [],
    });
    await app1.close();

    // Reopen database: stale running agent run must become failed with finishedAt set.
    const app2 = new Suisei({
      databasePath: dbPath,
      dataRoot: tempDir,
      log: () => undefined,
    });
    try {
      const recovered = app2.repos.agentRuns.get("agent_stale");
      expect(recovered?.status).toBe("failed");
      expect(recovered?.finishedAt).toBeTruthy();

      app2.graph.setTaskStatus(task.id, "finished");
      expect(() => app2.startTaskRun(task.id)).toThrow(/checker/);

      const summary = await app2.taskRunner.run(task.id);
      expect(summary.completed).toBe(true);
      expect(app2.graph.getTask(task.id)?.status).toBe("finished");
    } finally {
      await app2.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("preserves cacheRead/cacheWrite in serialized transcripts and aggregates I/O/Cached per model", () => {
    const serialized = serializeAgentMessages([
      {
        role: "assistant",
        timestamp: 200,
        model: "claude-sonnet-4",
        provider: "anthropic",
        stopReason: "toolUse",
        usage: {
          input: 150,
          output: 80,
          cacheRead: 1200,
          cacheWrite: 300,
          cost: { total: 0.012 },
        },
        content: [{ type: "text", text: "Checking cache stats" }],
      },
      {
        role: "assistant",
        timestamp: 250,
        model: "openai/gpt-4o",
        stopReason: "stop",
        usage: {
          input: 400,
          output: 120,
          cacheRead: 600,
          cacheWrite: 0,
          totalTokens: 1120,
          cost: { total: 0.008 },
        },
        content: [{ type: "text", text: "Done" }],
      },
    ]);

    expect(serialized[0]?.usage).toEqual({
      input: 150,
      output: 80,
      cacheRead: 1200,
      cacheWrite: 300,
      totalTokens: 1730,
      cost: 0.012,
    });
    expect(serialized[1]?.usage).toEqual({
      input: 400,
      output: 120,
      cacheRead: 600,
      cacheWrite: 0,
      totalTokens: 1120,
      cost: 0.008,
    });

    const msgSummary = summarizeMessagesTokenUsage(serialized);
    expect(msgSummary.total).toEqual({
      input: 550,
      output: 200,
      cacheRead: 1800,
      cacheWrite: 300,
      cached: 2100,
      reasoning: 0,
      totalTokens: 2850,
      cost: 0.02,
      calls: 2,
    });
    expect(msgSummary.byModel.map((m) => m.model)).toEqual([
      "anthropic/claude-sonnet-4",
      "openai/gpt-4o",
    ]);
    expect(msgSummary.byModel[0]).toMatchObject({
      model: "anthropic/claude-sonnet-4",
      provider: "anthropic",
      modelId: "claude-sonnet-4",
      input: 150,
      output: 80,
      cacheRead: 1200,
      cacheWrite: 300,
      cached: 1500,
      totalTokens: 1730,
      calls: 1,
    });

    const runSummary = summarizeRunsTokenUsage([
      {
        model: "minimax/MiniMax-M2.5",
        messages: [
          {
            role: "assistant",
            timestamp: 1,
            model: "MiniMax-M2.5",
            blocks: [],
            usage: {
              input: 50,
              output: 25,
              cacheRead: 10,
              cacheWrite: 5,
              totalTokens: 90,
            },
          },
        ],
      },
    ]);
    expect(runSummary.byModel[0]).toMatchObject({
      model: "minimax/MiniMax-M2.5",
      provider: "minimax",
      modelId: "MiniMax-M2.5",
      cached: 15,
      totalTokens: 90,
    });

    const merged = mergeTokenUsageSummaries([msgSummary, runSummary, undefined]);
    expect(merged.total.input).toBe(600);
    expect(merged.total.output).toBe(225);
    expect(merged.total.cached).toBe(2115);
    expect(merged.total.totalTokens).toBe(2940);
    expect(merged.byModel).toHaveLength(3);
  });

  it("summarizes persisted token_usage by task & project and falls back when token_usage is NULL", () => {
    const db = new Database(":memory:");
    const repos = createSqliteRepositories(db);
    const graph = new GraphService(repos);

    try {
      const projectA = graph.createProject("ProjA");
      const projectB = graph.createProject("ProjB");
      const task1 = graph.createTask({
        projectId: projectA.id,
        title: "T1",
        origin: "o",
        goals: [{ description: "g1", checkerKind: "manual" }],
      });
      const task2 = graph.createTask({
        projectId: projectA.id,
        title: "T2",
        origin: "o",
        goals: [{ description: "g2", checkerKind: "manual" }],
      });
      const taskOther = graph.createTask({
        projectId: projectB.id,
        title: "TB",
        origin: "o",
        goals: [{ description: "gb", checkerKind: "manual" }],
      });

      repos.agentRuns.create({
        id: "run_1",
        taskId: task1.id,
        kind: "planner",
        parentAgentId: null,
        possibilityId: null,
        round: 1,
        model: "openai/gpt-4o",
        status: "finished",
        startedAt: "2026-11-15T00:00:00.000Z",
        finishedAt: "2026-11-15T00:00:05.000Z",
        factIds: [],
        spawnedPossibilityIds: [],
        claimedGoalIds: [],
        messages: [
          {
            role: "assistant",
            timestamp: 10,
            provider: "openai",
            model: "gpt-4o",
            blocks: [],
            usage: {
              input: 100,
              output: 50,
              cacheRead: 200,
              cacheWrite: 0,
              totalTokens: 350,
              cost: 0.004,
            },
          },
        ],
      });

      repos.agentRuns.create({
        id: "run_2",
        taskId: task2.id,
        kind: "subagent",
        parentAgentId: null,
        possibilityId: null,
        round: 1,
        model: "anthropic/claude-sonnet-4",
        status: "finished",
        startedAt: "2026-11-15T00:01:00.000Z",
        finishedAt: "2026-11-15T00:01:05.000Z",
        factIds: [],
        spawnedPossibilityIds: [],
        claimedGoalIds: [],
        messages: [
          {
            role: "assistant",
            timestamp: 20,
            provider: "anthropic",
            model: "claude-sonnet-4",
            blocks: [],
            usage: {
              input: 200,
              output: 90,
              cacheRead: 500,
              cacheWrite: 100,
              totalTokens: 890,
              cost: 0.009,
            },
          },
        ],
      });

      repos.agentRuns.create({
        id: "run_other",
        taskId: taskOther.id,
        kind: "subagent",
        parentAgentId: null,
        possibilityId: null,
        round: 1,
        model: "openai/gpt-4o",
        status: "finished",
        startedAt: "2026-11-15T00:02:00.000Z",
        finishedAt: "2026-11-15T00:02:05.000Z",
        factIds: [],
        spawnedPossibilityIds: [],
        claimedGoalIds: [],
        messages: [
          {
            role: "assistant",
            timestamp: 30,
            provider: "openai",
            model: "gpt-4o",
            blocks: [],
            usage: { input: 999, output: 1, totalTokens: 1000 },
          },
        ],
      });

      // Simulate legacy pre-v6 row with NULL token_usage column for run_1.
      db.handle.prepare("UPDATE agent_runs SET token_usage = NULL WHERE id = ?").run("run_1");

      const legacyRecord = repos.agentRuns.listByTask(task1.id)[0]!;
      const legacySummary = summarizeAgentRun(legacyRecord);
      expect(legacySummary.totalTokens).toBe(350);
      expect(legacySummary.tokenUsage.total.cached).toBe(200);

      const task1Usage = repos.agentRuns.summarizeTokenUsageByTask(task1.id);
      expect(task1Usage.total).toMatchObject({
        input: 100,
        output: 50,
        cacheRead: 200,
        cacheWrite: 0,
        cached: 200,
        totalTokens: 350,
      });

      const projAByTask = repos.agentRuns.summarizeTokenUsageByProject(projectA.id);
      const projATotal = mergeTokenUsageSummaries(Array.from(projAByTask.values()));
      expect(projATotal.total).toMatchObject({
        input: 300,
        output: 140,
        cacheRead: 700,
        cacheWrite: 100,
        cached: 800,
        totalTokens: 1240,
        calls: 2,
      });
      expect(projATotal.byModel.map((m) => m.model)).toEqual([
        "anthropic/claude-sonnet-4",
        "openai/gpt-4o",
      ]);
      expect(projAByTask.get(task1.id)?.total.totalTokens).toBe(350);
      expect(projAByTask.get(task2.id)?.total.totalTokens).toBe(890);
      expect(projAByTask.has(taskOther.id)).toBe(false);
    } finally {
      db.close();
    }
  });
});
