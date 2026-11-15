import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { serializeAgentMessages } from "../agent/transcript.ts";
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
});
