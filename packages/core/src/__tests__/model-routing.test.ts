import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CheckerService } from "../checker/checker-service.ts";
import { Database } from "../db/database.ts";
import { GraphService } from "../graph/graph-service.ts";
import {
  assessActualTaskDifficulty,
  resolveModelForDifficulty,
} from "../orchestrator/model-routing.ts";
import { Orchestrator } from "../orchestrator/orchestrator.ts";
import { TaskRunner } from "../orchestrator/task-runner.ts";
import { WorkspaceManager } from "../orchestrator/workspace.ts";
import { createSqliteRepositories } from "../repositories/sqlite/index.ts";
import { loadRuntimeSettings, saveRuntimeSettings } from "../settings.ts";
import type { AgentRunRecord } from "../types.ts";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()?.();
  }
});

describe("tiered model routing by actual task difficulty", () => {
  it("assesses actual difficulty from static metadata, live causal depth/flags, and struggle escalation", () => {
    const lowStatic = assessActualTaskDifficulty({
      task: { id: "t1", meta: { difficulty: "easy" } },
      causal: {
        tier: "low",
        difficultyScore: 1,
        currentMaxCausalDepth: 0,
        expectedFlagCount: 1,
        acceptedFlagCount: 0,
      },
      priorRuns: [],
    });
    expect(lowStatic.tier).toBe("low");
    expect(lowStatic.escalated).toBe(false);

    // "扮猪吃老虎" easy task failing once / entering round 2 escalates low -> medium
    const escalatedMed = assessActualTaskDifficulty({
      task: { id: "t2", meta: { difficulty: "easy", scheduleRound: 1 } },
      causal: {
        tier: "low",
        difficultyScore: 2,
        currentMaxCausalDepth: 1,
        expectedFlagCount: 1,
        acceptedFlagCount: 0,
      },
      priorRuns: [{ kind: "subagent", status: "timeout" }],
    });
    expect(escalatedMed.tier).toBe("medium");
    expect(escalatedMed.escalated).toBe(true);

    // Repeated failures or resting wake-up escalates all the way to high
    const escalatedHigh = assessActualTaskDifficulty({
      task: { id: "t3", meta: { difficulty: "easy", scheduleRound: 2, restingWakeCount: 1 } },
      causal: {
        tier: "low",
        difficultyScore: 2,
        currentMaxCausalDepth: 1,
        expectedFlagCount: 1,
        acceptedFlagCount: 0,
      },
      priorRuns: [
        { kind: "subagent", status: "timeout" },
        { kind: "subagent", status: "timeout" },
        { kind: "subagent", status: "failed" },
      ],
    });
    expect(escalatedHigh.tier).toBe("high");
    expect(escalatedHigh.escalated).toBe(true);

    // Static medium + high live causal graph upgrades to high
    const causalHigh = assessActualTaskDifficulty({
      task: { id: "t4", meta: { difficulty: "medium" } },
      causal: {
        tier: "high",
        difficultyScore: 9,
        currentMaxCausalDepth: 5,
        expectedFlagCount: 1,
        acceptedFlagCount: 0,
      },
      priorRuns: [],
    });
    expect(causalHigh.tier).toBe("high");
  });

  it("resolves project tier -> project default -> global tier -> global default -> nearest tier", () => {
    const runtime = {
      agentModel: "fallback/base",
      agentModelLow: "openai/gpt-5-mini",
      agentModelMedium: "openai/gpt-5",
      agentModelHigh: "anthropic/claude-opus-4-5",
    };

    expect(resolveModelForDifficulty({ tier: "low", runtime })).toEqual({
      model: "openai/gpt-5-mini",
      source: "runtime_tier",
    });
    expect(resolveModelForDifficulty({ tier: "medium", runtime })).toEqual({
      model: "openai/gpt-5",
      source: "runtime_tier",
    });
    expect(resolveModelForDifficulty({ tier: "high", runtime })).toEqual({
      model: "anthropic/claude-opus-4-5",
      source: "runtime_tier",
    });

    // Project single default overrides global tier, while explicit project tier beats project default
    expect(
      resolveModelForDifficulty({
        tier: "high",
        project: { agentModel: "proj/custom", agentModelHigh: "proj/opus" },
        runtime,
      }),
    ).toEqual({ model: "proj/opus", source: "project_tier" });
    expect(
      resolveModelForDifficulty({
        tier: "medium",
        project: { agentModel: "proj/custom" },
        runtime,
      }),
    ).toEqual({ model: "proj/custom", source: "project_default" });

    // Empty agentModel falls back cleanly to populated neighbor tier
    expect(
      resolveModelForDifficulty({
        tier: "medium",
        runtime: { agentModel: "", agentModelLow: "fast/low", agentModelHigh: "smart/high" },
      }),
    ).toEqual({ model: "smart/high", source: "fallback_tier" });
  });

  it("persists agentModelLow/Medium/High and restingAfterRounds in settings repository", () => {
    const dir = mkdtempSync(join(tmpdir(), "suisei-tier-settings-"));
    const db = new Database(join(dir, "test.db"));
    const repos = createSqliteRepositories(db);
    cleanups.push(() => {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const saved = saveRuntimeSettings(repos.settings, {
      agentModel: "openai/gpt-5-mini",
      agentModelLow: "google/gemini-2.5-flash",
      agentModelMedium: "openai/gpt-5",
      agentModelHigh: "anthropic/claude-opus-4-5",
      restingAfterRounds: 2,
    });
    expect(saved.agentModelLow).toBe("google/gemini-2.5-flash");
    expect(saved.agentModelMedium).toBe("openai/gpt-5");
    expect(saved.agentModelHigh).toBe("anthropic/claude-opus-4-5");
    expect(saved.restingAfterRounds).toBe(2);

    const reloaded = loadRuntimeSettings(repos.settings);
    expect(reloaded.agentModelLow).toBe("google/gemini-2.5-flash");
    expect(reloaded.agentModelMedium).toBe("openai/gpt-5");
    expect(reloaded.agentModelHigh).toBe("anthropic/claude-opus-4-5");
    expect(reloaded.restingAfterRounds).toBe(2);
  });

  it("dispatches tiered agentModel in TaskRunner based on actual task difficulty and escalates on prior timeouts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "suisei-runner-tier-"));
    const db = new Database(join(dir, "test.db"));
    const repos = createSqliteRepositories(db);
    const graph = new GraphService(repos);
    const checker = new CheckerService(graph, repos);
    const workspaces = new WorkspaceManager(dir);
    cleanups.push(() => {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const project = graph.createProject("tier-routing-proj");
    const easyTask = graph.createTask({
      projectId: project.id,
      title: "easy-challenge",
      origin: "easy.local",
      meta: { difficulty: "easy" },
      goals: [{ description: "flag", checkerKind: "manual" }],
    });
    const hardTask = graph.createTask({
      projectId: project.id,
      title: "hard-challenge",
      origin: "hard.local",
      meta: { difficulty: "hard" },
      goals: [{ description: "flag", checkerKind: "manual" }],
    });
    const underestimatedTask = graph.createTask({
      projectId: project.id,
      title: "false-easy-escalated",
      origin: "trap.local",
      meta: { difficulty: "easy", scheduleRound: 2 },
      goals: [{ description: "flag", checkerKind: "manual" }],
    });

    const priorRun: AgentRunRecord = {
      id: "run-prior-timeout",
      taskId: underestimatedTask.id,
      kind: "subagent",
      role: "subagent",
      status: "timeout",
      agentKey: "k1",
      parentAgentId: null,
      possibilityId: null,
      round: 1,
      artifactsDir: "/tmp/a",
      prompt: "p",
      summary: null,
      error: "timeout",
      tokenUsage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0, total: 110 },
      startedAt: "2026-01-01T00:00:00.000Z",
      finishedAt: "2026-01-01T00:15:00.000Z",
    };
    repos.agentRuns.create(priorRun);

    const orchestrator = new Orchestrator({
      graph,
      repos,
      checker,
      workspaces,
      agentModel: "default/base",
    });

    const seenModels: Array<{ taskId: string; agentModel?: string }> = [];
    vi.spyOn(orchestrator, "dispatch").mockImplementation(async (input) => {
      seenModels.push({ taskId: input.taskId, agentModel: input.agentModel });
      return {
        agentId: "ag_mock",
        agentKey: "k_mock",
        possibilityId: input.possibility.id,
        status: "completed",
        committed: [],
        newPossibilities: [],
        claimedGoalIds: [],
        stopReason: "completed",
      };
    });

    const runner = new TaskRunner({
      graph,
      repos,
      checker,
      orchestrator,
      workspaces,
      watchdogIntervalMs: 0,
      getRuntimeSettings: () => ({
        agentModel: "default/base",
        agentModelLow: "tier/low-model",
        agentModelMedium: "tier/medium-model",
        agentModelHigh: "tier/high-model",
      }),
      planner: {
        async plan(input) {
          return {
            declare: [{ description: `Probe ${input.taskId}`, path: "surface/http", from: [] }],
            dispatch: [`Probe ${input.taskId}`],
            reasoning: "single probe",
          };
        },
      },
    });

    await runner.run(easyTask.id, { maxSubagents: 1 });
    await runner.run(hardTask.id, { maxSubagents: 1 });
    await runner.run(underestimatedTask.id, { maxSubagents: 1 });

    expect(seenModels).toEqual([
      { taskId: easyTask.id, agentModel: "tier/low-model" },
      { taskId: hardTask.id, agentModel: "tier/high-model" },
      { taskId: underestimatedTask.id, agentModel: "tier/high-model" },
    ]);
  });
});
