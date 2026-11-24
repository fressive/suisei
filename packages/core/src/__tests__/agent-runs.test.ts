import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { serializeAgentMessages, serializeAgentTranscript } from "../agent/transcript.ts";
import { computeTaskMetrics } from "../metrics/task-metrics.ts";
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

  it("protects live running tasks/agents from colliding CLI instances and EADDRINUSE serve startups", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-lock-protect-"));
    const dbPath = join(tempDir, "suisei.db");
    let app1: Suisei | undefined;
    let app2: Suisei | undefined;
    let app3: Suisei | undefined;
    let app4: Suisei | undefined;
    try {
      app1 = new Suisei({ databasePath: dbPath, dataRoot: tempDir, log: () => undefined });
      const { port } = await app1.serve(0, "127.0.0.1");
      const proj = app1.graph.createProject("LockProj");
      const task = app1.graph.createTask({
        projectId: proj.id,
        title: "Live Task",
        origin: "o",
        goals: [{ description: "flag", checkerKind: "manual" }],
      });
      app1.graph.setTaskStatus(task.id, "running");
      app1.repos.agentRuns.create({
        id: "agent_live",
        taskId: task.id,
        kind: "planner",
        parentAgentId: null,
        possibilityId: null,
        round: 1,
        model: "minimax/MiniMax-M3.1-Flash",
        status: "running",
        startedAt: "2026-11-15T13:59:16.000Z",
        finishedAt: null,
        factIds: [],
        spawnedPossibilityIds: [],
        claimedGoalIds: [],
        messages: [],
      });

      // A colliding `serve` instance hits EADDRINUSE before recovering stale state.
      app2 = new Suisei({
        databasePath: dbPath,
        dataRoot: tempDir,
        recoverStale: false,
        log: () => undefined,
      });
      await expect(app2.serve(port, "127.0.0.1")).rejects.toThrow(
        /EADDRINUSE|address already in use/i,
      );
      await app2.close();
      app2 = undefined;

      // Another process/instance opening while app1 is alive must skip stale cleanup.
      app3 = new Suisei({ databasePath: dbPath, dataRoot: tempDir, log: () => undefined });
      expect(app1.graph.getTask(task.id)?.status).toBe("running");
      expect(app1.repos.agentRuns.get("agent_live")).toMatchObject({
        status: "running",
        error: null,
      });
      await app3.close();
      app3 = undefined;

      // Once app1 cleanly releases its lock, the next instance recovers any stale rows.
      await app1.close();
      app1 = undefined;
      app4 = new Suisei({ databasePath: dbPath, dataRoot: tempDir, log: () => undefined });
      expect(app4.graph.getTask(task.id)?.status).toBe("active");
      expect(app4.repos.agentRuns.get("agent_live")).toMatchObject({
        status: "failed",
        error: "进程异常中断",
      });
    } finally {
      await app4?.close();
      await app3?.close();
      await app2?.close();
      await app1?.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("cleans up a stale lockfile from a dead PID and clears error when an agent run completes", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-dead-lock-"));
    const dbPath = join(tempDir, "suisei.db");
    try {
      const seed = new Suisei({ databasePath: dbPath, dataRoot: tempDir, log: () => undefined });
      const proj = seed.graph.createProject("DeadLock");
      const task = seed.graph.createTask({
        projectId: proj.id,
        title: "T",
        origin: "o",
        goals: [{ description: "g", checkerKind: "manual" }],
      });
      seed.repos.agentRuns.create({
        id: "run_interrupted_then_completed",
        taskId: task.id,
        kind: "planner",
        parentAgentId: null,
        possibilityId: null,
        round: 1,
        model: "openai/gpt-5",
        status: "failed",
        startedAt: "2026-11-15T13:59:16.000Z",
        finishedAt: "2026-11-15T13:59:20.000Z",
        error: "进程异常中断",
        factIds: [],
        spawnedPossibilityIds: [],
        claimedGoalIds: [],
        messages: [],
      });
      // Completing a run without passing `error` clears any stale error string.
      seed.repos.agentRuns.update("run_interrupted_then_completed", {
        status: "completed",
        finishedAt: "2026-11-15T13:59:40.000Z",
      });
      expect(seed.repos.agentRuns.get("run_interrupted_then_completed")?.error ?? null).toBeNull();

      seed.repos.agentRuns.create({
        id: "run_dead_pid",
        taskId: task.id,
        kind: "subagent",
        parentAgentId: null,
        possibilityId: null,
        round: 1,
        model: "openai/gpt-5",
        status: "running",
        startedAt: "2026-11-15T14:00:00.000Z",
        finishedAt: null,
        factIds: [],
        spawnedPossibilityIds: [],
        claimedGoalIds: [],
        messages: [],
      });
      await seed.close();

      // Simulate an orphaned lockfile from a crashed process.
      writeFileSync(`${dbPath}.lock`, JSON.stringify({ pid: 999_999_999 }), "utf8");
      const recovered = new Suisei({
        databasePath: dbPath,
        dataRoot: tempDir,
        log: () => undefined,
      });
      expect(recovered.repos.agentRuns.get("run_dead_pid")).toMatchObject({
        status: "failed",
        error: "进程异常中断",
      });

      // Explicit untruncated tokenUsage persists independently of 128 KB message trimming.
      const project2 = recovered.graph.createProject("trimmed-usage");
      const task2 = recovered.graph.createTask({
        projectId: project2.id,
        title: "trimmed-usage",
        origin: "ctf",
        goals: [{ description: "flag", checkerKind: "manual" }],
      });
      const rawSessionMessages = Array.from({ length: 18 }, (_, i) => ({
        role: "assistant",
        timestamp: 1_700_000_000_000 + i,
        content: [{ type: "thinking", thinking: "x".repeat(12_000) }],
        model: "minimax/MiniMax-M3.1-Flash",
        usage: {
          input: 500,
          output: 300,
          cacheRead: 2_000,
          reasoning: 250,
          totalTokens: 2_800,
        },
      }));
      const snap = serializeAgentTranscript(rawSessionMessages, "minimax/MiniMax-M3.1-Flash");
      recovered.repos.agentRuns.create({
        id: "run_trimmed_full_usage",
        taskId: task2.id,
        kind: "subagent",
        parentAgentId: null,
        possibilityId: null,
        round: 1,
        model: "minimax/MiniMax-M3.1-Flash",
        status: "running",
        startedAt: "2026-11-21T00:00:00.000Z",
        finishedAt: null,
        factIds: [],
        spawnedPossibilityIds: [],
        claimedGoalIds: [],
        messages: [],
      });
      recovered.repos.agentRuns.update("run_trimmed_full_usage", {
        status: "completed",
        finishedAt: "2026-11-21T00:05:00.000Z",
        messages: snap.messages,
        tokenUsage: snap.tokenUsage,
      });

      const persistedRun = recovered.repos.agentRuns.get("run_trimmed_full_usage")!;
      expect(persistedRun.messages.length).toBeLessThan(18);
      expect(persistedRun.tokenUsage?.total.calls).toBe(18);
      expect(persistedRun.tokenUsage?.total.totalTokens).toBe(50_400);
      expect(summarizeAgentRun(persistedRun).tokenUsage.total.reasoning).toBe(4_500);
      expect(recovered.repos.agentRuns.summarizeTokenUsageByTask(task2.id).total.totalTokens).toBe(
        50_400,
      );
      const metrics = computeTaskMetrics({
        task: task2,
        goals: recovered.repos.goals.listByTask(task2.id),
        facts: recovered.repos.facts.listByTask(task2.id),
        possibilities: recovered.repos.possibilities.listByTask(task2.id),
        runs: recovered.repos.agentRuns.listByTask(task2.id),
      });
      expect(metrics.tokenUsage.total.totalTokens).toBe(50_400);
      await recovered.close();
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("computes lightweight agent summaries without parsing messages and lazily backfills legacy rows", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-agent-summary-"));
    try {
      const dbPath = join(tempDir, "summary.db");
      const app = new Suisei({
        databasePath: dbPath,
        dataRoot: join(tempDir, "data"),
        log: () => undefined,
      });
      const proj = app.graph.createProject("Summary Perf Project");
      const task = app.graph.createTask({
        projectId: proj.id,
        title: "Summary Task",
        origin: "root",
        goals: [{ description: "goal", checkerKind: "manual" }],
      });

      const richMessages = [
        {
          role: "assistant" as const,
          timestamp: 1,
          blocks: [
            { type: "thinking" as const, text: "thinking step" },
            { type: "toolCall" as const, id: "c1", name: "bash", arguments: { cmd: "id" } },
          ],
        },
        {
          role: "toolResult" as const,
          timestamp: 2,
          toolCallId: "c1",
          toolName: "bash",
          isError: false,
          blocks: [{ type: "text" as const, text: "uid=0(root)" }],
        },
      ];

      app.repos.agentRuns.create({
        id: "parent_run",
        taskId: task.id,
        kind: "planner",
        parentAgentId: null,
        possibilityId: null,
        round: 1,
        model: "anthropic/claude-sonnet-4-5",
        status: "completed",
        startedAt: "2026-11-24T00:00:00.000Z",
        finishedAt: "2026-11-24T00:00:05.000Z",
        factIds: [],
        spawnedPossibilityIds: [],
        claimedGoalIds: [],
        messages: richMessages,
      });

      app.repos.agentRuns.create({
        id: "child_run",
        taskId: task.id,
        kind: "subagent",
        parentAgentId: "parent_run",
        possibilityId: null,
        round: 1,
        model: "anthropic/claude-sonnet-4-5",
        status: "running",
        startedAt: "2026-11-24T00:01:00.000Z",
        finishedAt: null,
        factIds: [],
        spawnedPossibilityIds: [],
        claimedGoalIds: [],
        messages: [],
      });

      const sigBefore = app.repos.agentRuns.getTaskSignature?.(task.id);
      app.repos.agentRuns.update("child_run", {
        status: "completed",
        finishedAt: "2026-11-24T00:01:10.000Z",
        messages: richMessages,
      });
      const sigAfter = app.repos.agentRuns.getTaskSignature?.(task.id);
      expect(sigAfter).not.toBe(sigBefore);

      // Clear summary_counts directly to simulate a pre-v14 row and verify lazy backfill.
      app.db.run("UPDATE agent_runs SET summary_counts = NULL WHERE id = 'parent_run'");

      const summaries = app.repos.agentRuns.listSummariesByTask?.(task.id) ?? [];
      expect(summaries).toHaveLength(2);
      expect(summaries[0]).toMatchObject({
        id: "parent_run",
        messageCount: 2,
        thinkingCount: 1,
        toolCallCount: 1,
      });

      // Verify summary_counts was backfilled onto SQLite.
      const row = app.db.get<{ summary_counts: string | null }>(
        "SELECT summary_counts FROM agent_runs WHERE id = 'parent_run'",
      );
      expect(row?.summary_counts).toBeTruthy();

      expect(app.repos.agentRuns.getSummary?.("parent_run")?.toolCallCount).toBe(1);
      const children = app.repos.agentRuns.listChildSummaries?.("parent_run") ?? [];
      expect(children.map((c) => c.id)).toEqual(["child_run"]);
      expect(children[0]).toMatchObject({ messageCount: 2, thinkingCount: 1, toolCallCount: 1 });

      await app.close();
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
