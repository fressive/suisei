import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentSessionHandle, PiSessionOptions } from "../agent/pi-runtime.ts";
import { buildPlanPrompt } from "../orchestrator/planner.ts";
import { Suisei } from "../suisei.ts";

interface DriverContext {
  options: PiSessionOptions;
  signal: AbortSignal;
  emit: (event: Record<string, unknown>) => void;
  messages: Array<Record<string, unknown>>;
  setLastText: (text: string | undefined) => void;
}

type SessionDriver = (ctx: DriverContext) => Promise<void>;

let nextSessionDriver: SessionDriver | null = null;

function createDrivenSessionHandle(
  options: PiSessionOptions,
  driver: SessionDriver | null,
): AgentSessionHandle {
  const listeners = new Set<(event: Record<string, unknown>) => void>();
  const messages: Array<Record<string, unknown>> = [];
  const abortController = new AbortController();
  let lastText: string | undefined;

  const emit = (event: Record<string, unknown>): void => {
    for (const listener of listeners) {
      listener(event);
    }
  };

  return {
    session: {
      messages,
      subscribe: (listener: (event: Record<string, unknown>) => void) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      prompt: async () => {
        if (!driver) return;
        await driver({
          options,
          signal: abortController.signal,
          emit,
          messages,
          setLastText: (text) => {
            lastText = text;
          },
        });
      },
    } as unknown as AgentSessionHandle["session"],
    lastText: () => lastText,
    abort: async () => {
      abortController.abort();
    },
    dispose: () => undefined,
  };
}

vi.mock("../agent/pi-runtime.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agent/pi-runtime.ts")>();
  return {
    ...actual,
    createSubagentSession: async (options: PiSessionOptions) => {
      const driver = nextSessionDriver;
      nextSessionDriver = null;
      return createDrivenSessionHandle(options, driver);
    },
    runPrompt: async (handle: AgentSessionHandle) => {
      await handle.session.prompt("");
      return handle.lastText() ?? "";
    },
  };
});

function createTempApp(): { app: Suisei; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "suisei-manual-ctrl-"));
  const app = new Suisei({
    databasePath: join(dir, "test.db"),
    dataRoot: dir,
    log: () => undefined,
  });
  return { app, dir };
}

async function pollUntil(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

describe("manual control & manual agent", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    nextSessionDriver = null;
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  it("allows manual takeover on finished tasks via HTTP /run while preserving strict direct check", async () => {
    const { app, dir } = createTempApp();
    cleanups.push(async () => {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const project = app.graph.createProject("proj");
    const task = app.graph.createTask({
      projectId: project.id,
      title: "solved-chal",
      origin: "target.local",
      goals: [{ description: "Capture flag", checkerKind: "manual" }],
    });
    app.graph.setTaskStatus(task.id, "finished");

    // Invariant: direct non-manual startTaskRun must still reject finished tasks.
    expect(() => app.startTaskRun(task.id)).toThrow(/checker/);

    const spyRun = vi.spyOn(app.taskRunner, "run").mockImplementation(async (tid, opts) => {
      expect(opts?.manualControl).toBe(true);
      expect(app.graph.getTask(tid)?.status).toBe("running");
      return {
        taskId: tid,
        rounds: 1,
        completed: false,
        factsAdded: 0,
        possibilitiesDeclared: 0,
        goalsSatisfied: [],
      };
    });

    const { port } = await app.serve(0, "127.0.0.1");
    const baseUrl = `http://127.0.0.1:${port}`;
    const res = await fetch(`${baseUrl}/api/tasks/${task.id}/run`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.ok).toBe(true);
    const body = (await res.json()) as {
      started: boolean;
      taskId: string;
      manualControl?: boolean;
    };
    expect(body.started).toBe(true);
    expect(body.manualControl).toBe(true);

    await pollUntil(() => !app.isTaskRunning(task.id));
    expect(spyRun).toHaveBeenCalledTimes(1);
    // Normal completion of manual run restores finished status and never queues into scheduler.
    expect(app.graph.getTask(task.id)?.status).toBe("finished");
    expect(app.repos.schedulerQueue.get(task.id)).toBeUndefined();
  });

  it("lets user manually stop a finished task started under manualControl without restoring finished", async () => {
    const { app, dir } = createTempApp();
    cleanups.push(async () => {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const project = app.graph.createProject("proj");
    const task = app.graph.createTask({
      projectId: project.id,
      title: "manual-stop",
      origin: "target.local",
      goals: [{ description: "Capture flag", checkerKind: "manual" }],
    });
    app.graph.setTaskStatus(task.id, "finished");

    let runResolved = false;
    vi.spyOn(app.taskRunner, "run").mockImplementation(
      (tid, opts) =>
        new Promise((resolve) => {
          opts?.signal?.addEventListener(
            "abort",
            () => {
              runResolved = true;
              resolve({
                taskId: tid,
                rounds: 1,
                completed: false,
                factsAdded: 0,
                possibilitiesDeclared: 0,
                goalsSatisfied: [],
              });
            },
            { once: true },
          );
        }),
    );

    const { port } = await app.serve(0, "127.0.0.1");
    const baseUrl = `http://127.0.0.1:${port}`;
    const startRes = await fetch(`${baseUrl}/api/tasks/${task.id}/run`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ manualControl: true }),
    });
    expect(startRes.ok).toBe(true);
    expect(app.getTaskRunInfo(task.id)?.manualControl).toBe(true);

    const stopRes = await fetch(`${baseUrl}/api/tasks/${task.id}/status`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "stopped" }),
    });
    expect(stopRes.ok).toBe(true);

    await pollUntil(() => !app.isTaskRunning(task.id));
    expect(runResolved).toBe(true);
    expect(app.graph.getTask(task.id)?.status).toBe("stopped");
  });

  it("includes manual takeover guidance in Planner prompt only when manualControl is true", () => {
    const goals = [
      {
        id: "g1",
        taskId: "t1",
        description: "flag",
        checkerKind: "llm" as const,
        checkerConfig: {},
        satisfied: true,
        satisfiedAt: "2026-01-01",
        createdAt: "2026-01-01",
      },
    ];
    const promptWithManual = buildPlanPrompt({
      taskId: "t1",
      taskTitle: "T",
      goals,
      facts: [],
      possibilities: [],
      manualControl: true,
    });
    expect(promptWithManual).toContain("用户人工接管续跑模式");

    const normalPrompt = buildPlanPrompt({
      taskId: "t1",
      taskTitle: "T",
      goals,
      facts: [],
      possibilities: [],
    });
    expect(normalPrompt).not.toContain("用户人工接管续跑模式");
  });

  it("launches a manual agent via API, records facts, and supports stopping an active manual agent", async () => {
    const { app, dir } = createTempApp();
    cleanups.push(async () => {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const project = app.graph.createProject("proj");
    const task = app.graph.createTask({
      projectId: project.id,
      title: "finished-chal",
      origin: "target.local",
      goals: [{ description: "Capture flag", checkerKind: "manual" }],
    });
    app.graph.setTaskStatus(task.id, "finished");

    const { port } = await app.serve(0, "127.0.0.1");
    const baseUrl = `http://127.0.0.1:${port}`;

    // Empty prompt fails with 400.
    const badRes = await fetch(`${baseUrl}/api/tasks/${task.id}/agents/manual`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "   " }),
    });
    expect(badRes.status).toBe(400);

    // 1. Complete a manual agent run that commits a Fact via record_fact tool.
    nextSessionDriver = async ({ options, emit, messages, setLastText }) => {
      const factTool = options.customTools?.find((t) => t.name === "record_fact");
      expect(factTool).toBeDefined();
      await factTool!.execute("tc_manual_1", {
        content: "Verified manual follow-up check passed",
        path: "manual/check",
      });
      const assistantMsg = {
        role: "assistant",
        timestamp: Date.now(),
        model: "gpt-4o",
        stopReason: "stop",
        content: [{ type: "text", text: "Manual verification complete." }],
      };
      messages.push(assistantMsg);
      emit({ type: "message_end", message: assistantMsg });
      setLastText("Manual verification complete.");
    };

    const launchRes = await fetch(`${baseUrl}/api/tasks/${task.id}/agents/manual`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "复核服务健康检查与产出文件", includeContext: true }),
    });
    expect(launchRes.status).toBe(200);
    const created = (await launchRes.json()) as {
      started: boolean;
      agentId: string;
      taskId: string;
    };
    expect(created.started).toBe(true);
    expect(created.taskId).toBe(task.id);

    await pollUntil(() => app.repos.agentRuns.get(created.agentId)?.status === "completed");
    const completedRun = app.repos.agentRuns.get(created.agentId);
    expect(completedRun?.kind).toBe("manual");
    expect(completedRun?.possibilityId).toBeNull();
    expect(completedRun?.factIds.length).toBe(1);
    expect(
      app.graph
        .listFacts(task.id)
        .some((f) => f.content.toLowerCase().includes("manual follow-up")),
    ).toBe(true);

    // 2. Launch a long-running manual agent and stop it via POST .../stop.
    let manualStarted!: () => void;
    const startedPromise = new Promise<void>((r) => {
      manualStarted = r;
    });
    nextSessionDriver = ({ signal }) =>
      new Promise<void>((resolve) => {
        manualStarted();
        if (signal.aborted) {
          resolve();
          return;
        }
        signal.addEventListener("abort", () => resolve(), { once: true });
      });

    const slowRes = await fetch(`${baseUrl}/api/tasks/${task.id}/agents/manual`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "长期后台分析任务", includeContext: false }),
    });
    expect(slowRes.status).toBe(200);
    const slowCreated = (await slowRes.json()) as { agentId: string };
    await startedPromise;

    const stopRes = await fetch(
      `${baseUrl}/api/tasks/${task.id}/agents/${slowCreated.agentId}/stop`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      },
    );
    expect(stopRes.ok).toBe(true);
    const stopBody = (await stopRes.json()) as { stopped: boolean };
    expect(stopBody.stopped).toBe(true);

    await pollUntil(() => app.repos.agentRuns.get(slowCreated.agentId)?.status === "failed");
    const stoppedRun = app.repos.agentRuns.get(slowCreated.agentId);
    expect(stoppedRun?.error).toBe("已手动停止");
  });

  it("TaskRunner runs rounds when manualControl is true even if all goals are already satisfied", async () => {
    const { app, dir } = createTempApp();
    cleanups.push(async () => {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const project = app.graph.createProject("proj");
    const task = app.graph.createTask({
      projectId: project.id,
      title: "finished-taskrunner",
      origin: "target.local",
      goals: [{ description: "Capture flag", checkerKind: "manual" }],
    });
    const goal = app.graph.listGoals(task.id)[0]!;
    await app.checker.commitVerdict({
      taskId: task.id,
      goalId: goal.id,
      passed: true,
      reason: "verified",
    });
    app.graph.setTaskStatus(task.id, "finished");

    let sawManualControlFlag = false;
    const planSpy = vi.spyOn(app.planner, "plan").mockImplementation(async (input) => {
      sawManualControlFlag = Boolean(input.manualControl);
      return {
        declare: [],
        dispatch: [],
        reasoning: "No-op round for verification",
      };
    });

    // Normal TaskRunner run exits at round 1 without invoking planner when all goals are satisfied.
    const normalSummary = await app.taskRunner.run(task.id, { maxRounds: 1 });
    expect(normalSummary.rounds).toBe(1);
    expect(normalSummary.completed).toBe(true);
    expect(planSpy).not.toHaveBeenCalled();

    // Manual takeover calls planner even with 0 open goals.
    const manualSummary = await app.taskRunner.run(task.id, {
      manualControl: true,
      maxRounds: 1,
    });
    expect(planSpy).toHaveBeenCalledTimes(1);
    expect(sawManualControlFlag).toBe(true);
    expect(manualSummary.rounds).toBe(1);
    expect(manualSummary.completed).toBe(true);
    expect(manualSummary.maxRoundsExhausted).toBeUndefined();
  });
});
