import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  classifyLlmErrorMessage,
  LlmApiError,
  isLlmApiError,
  isLlmAuthError,
  isLlmDeferrableError,
  isLlmQuotaExhaustedError,
  isLlmRetryExhaustedError,
  runAbortablePrompt,
  runPrompt,
  type AgentSessionHandle,
} from "../agent/pi-runtime.ts";
import { Database } from "../db/database.ts";
import { GraphService } from "../graph/graph-service.ts";
import { TaskScheduler } from "../orchestrator/scheduler.ts";
import { createSqliteRepositories } from "../repositories/sqlite/index.ts";
import { loadRuntimeSettings } from "../settings.ts";

function createFakeSessionHandle(
  driver: (ctx: {
    emit: (event: Record<string, unknown>) => void;
    messages: Array<Record<string, unknown>>;
    setLastText: (text: string | undefined) => void;
  }) => Promise<void>,
): AgentSessionHandle {
  const listeners = new Set<(event: Record<string, unknown>) => void>();
  const messages: Array<Record<string, unknown>> = [];
  let lastText: string | undefined;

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
        await driver({
          emit: (event) => {
            for (const listener of listeners) {
              listener(event);
            }
          },
          messages,
          setLastText: (text) => {
            lastText = text;
          },
        });
      },
      abort: async () => {},
      dispose: () => {},
      getLastAssistantText: () => lastText,
    } as unknown as AgentSessionHandle["session"],
    lastText: () => lastText,
    abort: async () => {},
    dispose: () => {},
  };
}

describe("runPrompt LLM retry-exhausted detection", () => {
  it("throws LlmApiError(retryExhausted=true) when 3 consecutive Pi retries fail", async () => {
    const handle = createFakeSessionHandle(async ({ emit, messages, setLastText }) => {
      emit({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 2000 });
      emit({ type: "auto_retry_start", attempt: 2, maxAttempts: 3, delayMs: 4000 });
      emit({ type: "auto_retry_start", attempt: 3, maxAttempts: 3, delayMs: 8000 });
      emit({
        type: "auto_retry_end",
        success: false,
        attempt: 3,
        finalError: "429 Too Many Requests",
      });
      messages.push({
        role: "assistant",
        content: [],
        stopReason: "error",
        errorMessage: "429 Too Many Requests",
      });
      setLastText(undefined);
    });

    await expect(runPrompt(handle, "hello")).rejects.toSatisfy((err: unknown) => {
      return (
        isLlmApiError(err) &&
        isLlmRetryExhaustedError(err) &&
        err instanceof LlmApiError &&
        err.retryExhausted === true &&
        err.retryAttempts === 3 &&
        err.message.includes("429 Too Many Requests")
      );
    });
  });

  it("resets retry state across successful turns instead of accumulating across the session", async () => {
    const chunks: string[] = [];
    const handle = createFakeSessionHandle(async ({ emit, messages, setLastText }) => {
      // Turn 1 hits 2 retries then recovers.
      emit({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 2000 });
      emit({ type: "auto_retry_start", attempt: 2, maxAttempts: 3, delayMs: 4000 });
      emit({ type: "auto_retry_end", success: true, attempt: 2 });
      messages.push({ role: "assistant", content: [], stopReason: "toolUse" });

      // Turn 2 hits 2 more retries (cumulative 4, consecutive 2) then recovers.
      emit({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 2000 });
      emit({ type: "auto_retry_start", attempt: 2, maxAttempts: 3, delayMs: 4000 });
      emit({ type: "auto_retry_end", success: true, attempt: 2 });
      emit({
        type: "message_update",
        assistantMessageEvent: { type: "text_delta", delta: "ok" },
      });
      messages.push({
        role: "assistant",
        content: [{ type: "text", text: "ok" }],
        stopReason: "stop",
      });
      setLastText("ok");
    });

    const out = await runPrompt(handle, "hello", (d) => chunks.push(d));
    expect(out).toBe("ok");
    expect(chunks).toEqual(["ok"]);
  });

  it("marks retryExhausted=false for non-retryable assistant error (no auto_retry_end)", async () => {
    const handle = createFakeSessionHandle(async ({ messages }) => {
      messages.push({
        role: "assistant",
        content: [],
        stopReason: "error",
        errorMessage: "401 Unauthorized: invalid api key",
      });
    });

    await expect(runPrompt(handle, "hello")).rejects.toSatisfy((err: unknown) => {
      return isLlmApiError(err) && !isLlmRetryExhaustedError(err) && err.retryAttempts === 0;
    });
  });

  it("prioritizes external AbortError over LlmApiError in runAbortablePrompt", async () => {
    const controller = new AbortController();
    const handle = createFakeSessionHandle(async ({ emit, messages }) => {
      emit({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 2000 });
      emit({ type: "auto_retry_end", success: false, attempt: 1, finalError: "500 Server Error" });
      messages.push({
        role: "assistant",
        content: [],
        stopReason: "error",
        errorMessage: "500 Server Error",
      });
      controller.abort("task_paused");
    });

    await expect(runAbortablePrompt(handle, "hello", controller.signal)).rejects.toSatisfy(
      (err: unknown) => (err as { name?: unknown })?.name === "AbortError",
    );
  });

  it("classifies quota exhaustion (including MiniMax Token Plan 2056) vs auth errors and cancels retry sleep", async () => {
    const minimaxMsg =
      '429 {"type":"error","error":{"type":"rate_limit_error","message":"已达到 Token Plan 用量上限：请升级 Token Plan 套餐或购买积分补充用量。 (2056)"}}';
    expect(classifyLlmErrorMessage(minimaxMsg)).toBe("quota_exhausted");
    expect(classifyLlmErrorMessage("insufficient_quota: billing limit")).toBe("quota_exhausted");
    expect(
      classifyLlmErrorMessage('Mistral Vibe Code: API budget exhausted. (HTTP 402, 2303)'),
    ).toBe("quota_exhausted");
    expect(classifyLlmErrorMessage('{"code":"1308","message":"usage limit"}')).toBe(
      "quota_exhausted",
    );
    expect(
      classifyLlmErrorMessage(
        '403: {"message":"Insufficient user balance. Please top up your user balance.","type":"billing_error"}',
      ),
    ).toBe("quota_exhausted");
    expect(classifyLlmErrorMessage('403: {"message":"账户余额不足，请充值"}')).toBe(
      "quota_exhausted",
    );
    expect(
      classifyLlmErrorMessage(
        '403: {"message":"内容审计命中风险规则","type":"invalid_request_error"}',
      ),
    ).toBe("other");
    expect(classifyLlmErrorMessage("403 Forbidden: permission_error")).toBe("auth_error");
    expect(classifyLlmErrorMessage("403 Forbidden")).toBe("auth_error");
    expect(classifyLlmErrorMessage("401 Unauthorized: invalid api key")).toBe("auth_error");

    const billingErr = new LlmApiError(
      '403: {"message":"Insufficient user balance. Please top up your user balance.","type":"billing_error"}',
      { retryExhausted: false },
    );
    expect(isLlmQuotaExhaustedError(billingErr)).toBe(true);
    expect(isLlmDeferrableError(billingErr)).toBe(true);
    expect(isLlmAuthError(billingErr)).toBe(false);

    const quotaErr = new LlmApiError(minimaxMsg, { retryExhausted: false, retryAttempts: 0 });
    expect(isLlmQuotaExhaustedError(quotaErr)).toBe(true);
    expect(isLlmDeferrableError(quotaErr)).toBe(true);
    expect(isLlmAuthError(quotaErr)).toBe(false);

    const authErr = new LlmApiError("401 Unauthorized", { retryExhausted: false });
    expect(isLlmAuthError(authErr)).toBe(true);
    expect(isLlmQuotaExhaustedError(authErr)).toBe(false);
    expect(isLlmDeferrableError(authErr)).toBe(true);

    let abortRetryCalled = false;
    const handle = createFakeSessionHandle(async ({ emit, messages }) => {
      emit({
        type: "auto_retry_start",
        attempt: 1,
        maxAttempts: 3,
        delayMs: 2000,
        errorMessage: minimaxMsg,
      });
      await Promise.resolve();
      messages.push({
        role: "assistant",
        content: [],
        stopReason: "error",
        errorMessage: minimaxMsg,
      });
    });
    (handle.session as unknown as { abortRetry?: () => void }).abortRetry = () => {
      abortRetryCalled = true;
    };

    await expect(runPrompt(handle, "hello")).rejects.toSatisfy(
      (err: unknown) => isLlmQuotaExhaustedError(err) && isLlmDeferrableError(err),
    );
    expect(abortRetryCalled).toBe(true);
  });
});

describe("TaskScheduler requeueToBack and cooldown", () => {
  it("moves deferred task to tail, runs next task immediately, and respects cooldown when solo", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-sched-defer-"));
    const db = new Database(join(tempDir, "test.db"));

    try {
      const repos = createSqliteRepositories(db);
      const graph = new GraphService(repos);
      const project = graph.createProject("proj");
      const t1 = graph.createTask({
        projectId: project.id,
        title: "t1",
        origin: "t1",
        meta: { difficulty: "easy" },
        goals: [],
      });
      const t2 = graph.createTask({
        projectId: project.id,
        title: "t2",
        origin: "t2",
        meta: { difficulty: "hard" },
        goals: [],
      });
      const t3 = graph.createTask({
        projectId: project.id,
        title: "t3",
        origin: "t3",
        meta: { difficulty: "medium" },
        goals: [],
      });

      const settings = {
        ...loadRuntimeSettings(repos.settings),
        autoScheduleEnabled: true,
        schedulePolicy: "difficulty_asc" as const,
        maxConcurrentTasks: 1,
        maxConcurrentRemoteTasks: 1,
        maxConcurrentLocalTasks: 1,
      };
      const started: string[] = [];
      const running = new Set<string>();
      const logs: Array<{ level: string; message: string }> = [];

      const scheduler = new TaskScheduler({
        graph,
        repos,
        getSettings: () => settings,
        isTaskRunning: (id) => running.has(id),
        listRunningTaskIds: () => Array.from(running),
        llmRetryBackoffMs: 80,
        startTask: (taskId) => {
          started.push(taskId);
          running.add(taskId);
          graph.setTaskStatus(taskId, "running");
        },
        onLog: (level, message) => {
          logs.push({ level, message });
        },
      });

      // t1 (easy) starts first under difficulty_asc.
      scheduler.enqueue([t1.id, t2.id, t3.id]);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(started).toEqual([t1.id]);

      // t1 exhausts 3 LLM retries -> moved to back of queue & deferred, next runnable task starts immediately.
      running.delete(t1.id);
      graph.setTaskStatus(t1.id, "active");
      scheduler.onTaskRunFinished(t1.id, {
        deferToBack: true,
        reason: "429 Too Many Requests",
      });
      await new Promise((resolve) => setTimeout(resolve, 20));

      // t1 moved to the very last position with status='queued', while t3 (medium) dispatched ahead of t2 (hard).
      expect(repos.schedulerQueue.list().map((e) => ({ id: e.taskId, status: e.status }))).toEqual([
        { id: t2.id, status: "queued" },
        { id: t3.id, status: "dispatched" },
        { id: t1.id, status: "queued" },
      ]);
      expect(started).toEqual([t1.id, t3.id]);
      expect(logs.some((entry) => entry.level === "warn" && entry.message.includes("429"))).toBe(
        true,
      );

      // Finish t3 and t2 cleanly -> only t1 remains, still within its 80ms cooldown so it does not spin immediately.
      running.delete(t3.id);
      graph.setTaskStatus(t3.id, "finished");
      scheduler.onTaskRunFinished(t3.id);
      await new Promise((resolve) => setTimeout(resolve, 15));
      expect(started).toEqual([t1.id, t3.id, t2.id]);

      running.delete(t2.id);
      graph.setTaskStatus(t2.id, "finished");
      scheduler.onTaskRunFinished(t2.id);
      await new Promise((resolve) => setTimeout(resolve, 15));
      expect(started).toEqual([t1.id, t3.id, t2.id]);

      // After cooldown expires, solo t1 automatically re-dispatches cleanly.
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(started).toEqual([t1.id, t3.id, t2.id, t1.id]);

      scheduler.dispose();
    } finally {
      db.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("pauses whole scheduler across tasks when provider quota is exhausted until cooldown or config change", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-sched-quota-"));
    const db = new Database(join(tempDir, "test.db"));

    try {
      const repos = createSqliteRepositories(db);
      const graph = new GraphService(repos);
      const project = graph.createProject("proj");
      const t1 = graph.createTask({ projectId: project.id, title: "t1", origin: "t1", goals: [] });
      const t2 = graph.createTask({ projectId: project.id, title: "t2", origin: "t2", goals: [] });

      const settings = {
        ...loadRuntimeSettings(repos.settings),
        autoScheduleEnabled: true,
        maxConcurrentTasks: 1,
        maxConcurrentLocalTasks: 1,
      };
      const started: string[] = [];
      const running = new Set<string>();
      const logs: Array<{ level: string; message: string }> = [];

      const scheduler = new TaskScheduler({
        graph,
        repos,
        getSettings: () => settings,
        isTaskRunning: (id) => running.has(id),
        listRunningTaskIds: () => Array.from(running),
        llmRetryBackoffMs: 40,
        llmQuotaCooldownMs: 250,
        startTask: (taskId) => {
          started.push(taskId);
          running.add(taskId);
          graph.setTaskStatus(taskId, "running");
        },
        onLog: (level, message) => {
          logs.push({ level, message });
        },
      });

      scheduler.enqueue([t1.id, t2.id]);
      await new Promise((resolve) => setTimeout(resolve, 15));
      expect(started).toEqual([t1.id]);

      // t1 hits provider quota exhaustion -> t2 must NOT immediately spin into the same wall.
      running.delete(t1.id);
      graph.setTaskStatus(t1.id, "active");
      scheduler.onTaskRunFinished(t1.id, {
        deferToBack: true,
        llmQuotaExhausted: true,
        reason: "Token Plan 用量上限 (2056)",
      });
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(started).toEqual([t1.id]);
      expect(logs.some((entry) => entry.message.includes("暂停自动调度"))).toBe(true);

      // Updating configuration / calling notifyConfigChanged immediately clears the quota pause and dispatches t2.
      scheduler.notifyConfigChanged();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(started).toEqual([t1.id, t2.id]);

      scheduler.dispose();
    } finally {
      db.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("applies exponential backoff on consecutive LLM deferrals and resets on progress or config change", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-sched-exp-"));
    const db = new Database(join(tempDir, "test.db"));

    try {
      const repos = createSqliteRepositories(db);
      const graph = new GraphService(repos);
      const project = graph.createProject("proj-exp");
      const t1 = graph.createTask({ projectId: project.id, title: "t1", origin: "t1", goals: [] });

      const settings = {
        ...loadRuntimeSettings(repos.settings),
        autoScheduleEnabled: true,
        maxConcurrentTasks: 1,
        maxConcurrentLocalTasks: 1,
      };
      const started: string[] = [];
      const running = new Set<string>();
      const logs: string[] = [];

      const scheduler = new TaskScheduler({
        graph,
        repos,
        getSettings: () => settings,
        isTaskRunning: (id) => running.has(id),
        listRunningTaskIds: () => Array.from(running),
        llmRetryBackoffMs: 45,
        llmMaxRetryBackoffMs: 110,
        startTask: (taskId) => {
          started.push(taskId);
          running.add(taskId);
          graph.setTaskStatus(taskId, "running");
        },
        onLog: (_level, message) => {
          logs.push(message);
        },
      });

      scheduler.enqueue([t1.id]);
      await new Promise((resolve) => setTimeout(resolve, 15));
      expect(started.length).toBe(1);

      // 1st deferral -> base backoff (45ms).
      running.delete(t1.id);
      graph.setTaskStatus(t1.id, "active");
      scheduler.onTaskRunFinished(t1.id, { deferToBack: true, reason: "socket error 1" });
      await new Promise((resolve) => setTimeout(resolve, 65));
      expect(started.length).toBe(2);

      // 2nd consecutive deferral without progress -> doubled backoff (90ms).
      running.delete(t1.id);
      graph.setTaskStatus(t1.id, "active");
      scheduler.onTaskRunFinished(t1.id, { deferToBack: true, reason: "socket error 2" });
      await new Promise((resolve) => setTimeout(resolve, 55));
      expect(started.length).toBe(2);
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(started.length).toBe(3);

      // 3rd consecutive deferral -> capped at llmMaxRetryBackoffMs (110ms), not 180ms.
      running.delete(t1.id);
      graph.setTaskStatus(t1.id, "active");
      scheduler.onTaskRunFinished(t1.id, { deferToBack: true, reason: "socket error 3" });
      await new Promise((resolve) => setTimeout(resolve, 75));
      expect(started.length).toBe(3);
      await new Promise((resolve) => setTimeout(resolve, 65));
      expect(started.length).toBe(4);
      expect(logs.some((msg) => msg.includes("第 2 次延后"))).toBe(true);
      expect(logs.some((msg) => msg.includes("第 3 次延后"))).toBe(true);

      // Deferral after making round progress resets attempt counter back to 1 (base 45ms).
      running.delete(t1.id);
      graph.setTaskStatus(t1.id, "active");
      scheduler.onTaskRunFinished(t1.id, {
        deferToBack: true,
        hadProgress: true,
        reason: "socket error 4",
      });
      await new Promise((resolve) => setTimeout(resolve, 65));
      expect(started.length).toBe(5);

      scheduler.dispose();
    } finally {
      db.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("caps default scheduler retry backoff and quota cooldown at 60s across repeated deferrals", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-sched-cap-60s-"));
    const db = new Database(join(tempDir, "test.db"));

    try {
      const repos = createSqliteRepositories(db);
      const graph = new GraphService(repos);
      const project = graph.createProject("proj");
      const t1 = graph.createTask({
        projectId: project.id,
        title: "t1",
        origin: "t1",
        goals: [],
      });

      const settings = {
        ...loadRuntimeSettings(repos.settings),
        autoScheduleEnabled: true,
        maxConcurrentTasks: 1,
        maxConcurrentRemoteTasks: 1,
        maxConcurrentLocalTasks: 1,
      };
      const logs: string[] = [];

      const scheduler = new TaskScheduler({
        graph,
        repos,
        getSettings: () => settings,
        isTaskRunning: () => false,
        listRunningTaskIds: () => [],
        startTask: () => {},
        onLog: (_level, message) => {
          logs.push(message);
        },
      });

      scheduler.enqueue([t1.id]);
      for (let i = 1; i <= 5; i += 1) {
        graph.setTaskStatus(t1.id, "active");
        scheduler.onTaskRunFinished(t1.id, {
          deferToBack: true,
          llmQuotaExhausted: i === 5,
          reason: `llm error ${i}`,
        });
      }

      const backoffLogs = logs.filter((msg) => msg.includes("移至调度队列末尾"));
      expect(backoffLogs.length).toBe(5);
      expect(backoffLogs[0]).toContain("冷却 30s");
      for (const msg of backoffLogs.slice(1)) {
        expect(msg).toContain("60s 后可重排");
      }
      expect(logs.some((msg) => msg.includes("已暂停自动调度 60s"))).toBe(true);

      scheduler.dispose();
    } finally {
      db.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
