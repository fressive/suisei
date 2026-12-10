import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { AgentSessionHandle } from "../agent/pi-runtime.ts";
import { CheckerService } from "../checker/checker-service.ts";
import { CheckerRegistry } from "../checker/types.ts";
import { Database } from "../db/database.ts";
import { GraphService } from "../graph/graph-service.ts";
import {
  LlmFactSummarizer,
  buildFactSummaryPrompt,
  type FactSummarizer,
  type FactSummaryResult,
} from "../orchestrator/fact-summarizer.ts";
import { Orchestrator } from "../orchestrator/orchestrator.ts";
import {
  buildPlanPrompt,
  type Plan,
  type PlanInput,
  type Planner,
} from "../orchestrator/planner.ts";
import { SupervisorRuntime } from "../orchestrator/supervisor-runtime.ts";
import { TaskRunner } from "../orchestrator/task-runner.ts";
import { WorkspaceManager } from "../orchestrator/workspace.ts";
import { createSqliteRepositories } from "../repositories/sqlite/index.ts";
import type { AgentRunRecord, Fact, Goal } from "../types.ts";

interface CapturedSessionOptions {
  tools?: string[];
  thinkingLevel?: string;
  model?: string;
}

let capturedSessionOptions: CapturedSessionOptions[] = [];
let capturedPrompts: string[] = [];
let runPromptHook:
  | ((prompt: string, options: CapturedSessionOptions, signal?: AbortSignal) => Promise<string>)
  | undefined;

vi.mock("../agent/pi-runtime.ts", () => {
  const runPromptFn = vi.fn(
    async (handle: AgentSessionHandle, prompt: string, signal?: AbortSignal) => {
      const ext = handle as AgentSessionHandle & {
        __options?: CapturedSessionOptions;
        __setText?: (t: string) => void;
      };
      capturedPrompts.push(prompt);
      const out = runPromptHook
        ? await runPromptHook(prompt, ext.__options ?? {}, signal)
        : "- summary";
      ext.__setText?.(out);
      return out;
    },
  );

  return {
    createSubagentSession: vi.fn(
      async (options: {
        customTools?: ToolDefinition[];
        tools?: string[];
        thinkingLevel?: string;
        model?: string;
      }) => {
        const opts: CapturedSessionOptions = {
          ...(options.tools !== undefined ? { tools: options.tools } : {}),
          ...(options.thinkingLevel !== undefined ? { thinkingLevel: options.thinkingLevel } : {}),
          ...(options.model !== undefined ? { model: options.model } : {}),
        };
        capturedSessionOptions.push(opts);
        let text = "";
        const handle: AgentSessionHandle = {
          session: {
            messages: [],
            subscribe: () => () => {},
            prompt: async () => {},
            dispose: () => {},
            abort: async () => {},
            getLastAssistantText: () => text,
          } as unknown as AgentSessionHandle["session"],
          lastText: () => text,
          abort: async () => {},
          dispose: () => {},
        };
        (
          handle as AgentSessionHandle & {
            __options?: CapturedSessionOptions;
            __setText?: (t: string) => void;
          }
        ).__options = opts;
        (handle as AgentSessionHandle & { __setText?: (t: string) => void }).__setText = (
          t: string,
        ) => {
          text = t;
        };
        return handle;
      },
    ),
    runPrompt: runPromptFn,
    isAbortError: (error: unknown) =>
      Boolean(
        error && typeof error === "object" && (error as { name?: unknown }).name === "AbortError",
      ),
    runAbortablePrompt: vi.fn(
      async (handle: AgentSessionHandle, prompt: string, signal?: AbortSignal) => {
        if (signal?.aborted) {
          const err = new Error("aborted");
          err.name = "AbortError";
          throw err;
        }
        return runPromptFn(handle, prompt, signal);
      },
    ),
  };
});

function makeFact(seq: number, content: string, path = "recon/web", taskId = "task-1"): Fact {
  return {
    id: `fact000${seq}-aaaa-bbbb-cccc-00000000000${seq}`,
    taskId,
    seq,
    path,
    content,
    assetId: null,
    origin: "agent",
    discoveredBy: null,
    createdAt: new Date(1_700_000_000_000 + seq * 1000).toISOString(),
  };
}

function makeGoal(id: string, taskId: string, description: string): Goal {
  return {
    id,
    taskId,
    description,
    checkerKind: "manual",
    checkerName: null,
    criteria: "",
    satisfied: false,
    satisfiedAt: null,
    satisfiedByFactId: null,
    createdAt: new Date(1_700_000_000_000).toISOString(),
  };
}

function setupEnv(tempDir: string) {
  const db = new Database(":memory:");
  const repos = createSqliteRepositories(db);
  const graph = new GraphService(repos);
  const checker = new CheckerService(graph, repos, new CheckerRegistry());
  const workspaces = new WorkspaceManager(tempDir);
  const updates: AgentRunRecord[] = [];
  const logs: Array<{ level: string; message: string }> = [];

  const project = graph.createProject("Fact Summarizer Test");
  const task = graph.createTask({
    projectId: project.id,
    title: "Multi-round recon",
    origin: "Target host 10.0.0.5",
    goals: [{ description: "Find flag", checkerKind: "manual" }],
  });

  const orchestrator = new Orchestrator({
    graph,
    repos,
    checker,
    workspaces,
    onAgentUpdate: (run) => updates.push(run),
    log: (level, message) => logs.push({ level, message }),
  });

  return { db, repos, graph, checker, workspaces, updates, logs, task, orchestrator };
}

describe("LlmFactSummarizer & Planner/TaskRunner integration", () => {
  afterEach(() => {
    capturedSessionOptions = [];
    capturedPrompts = [];
    runPromptHook = undefined;
  });

  it("skips summarization below minFactsToSummarize (default 12) and throttles small incremental deltas (< 5) to reuse cached summary", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-fact-sum-skip-"));
    try {
      const { repos, task, updates } = setupEnv(tempDir);
      const summarizer = new LlmFactSummarizer({
        repos,
        cwd: tempDir,
        onAgentUpdate: (run) => updates.push(run),
      });

      const smallFacts = Array.from({ length: 11 }, (_, idx) =>
        makeFact(idx + 1, `port ${80 + idx} open`, "recon/port", task.id),
      );
      const res = await summarizer.summarize({
        taskId: task.id,
        taskTitle: task.title,
        facts: smallFacts,
        goals: [],
        round: 1,
      });

      expect(res).toBeUndefined();
      expect(capturedPrompts).toHaveLength(0);
      expect(
        repos.agentRuns.listByTask(task.id).filter((r) => r.kind === "summarizer"),
      ).toHaveLength(0);

      // Once >= 12 facts exist, initial summarization runs once.
      const twelveFacts = [
        ...smallFacts,
        makeFact(12, "robots.txt exposes /admin", "recon/web", task.id),
      ];
      runPromptHook = async () => "### 已确立入口与利用链\n- `fact0012` /admin found";
      const first = await summarizer.summarize({
        taskId: task.id,
        taskTitle: task.title,
        facts: twelveFacts,
        goals: [],
        round: 2,
      });
      expect(first?.coveredUpToSeq).toBe(12);
      expect(capturedPrompts).toHaveLength(1);

      // Adding 1..4 new facts reuses cached summary so Planner appends them raw without LLM call.
      const fifteenFacts = [
        ...twelveFacts,
        makeFact(13, "delta 1", "recon/web", task.id),
        makeFact(14, "delta 2", "recon/web", task.id),
        makeFact(15, "delta 3", "recon/web", task.id),
        makeFact(16, "delta 4", "recon/web", task.id),
      ];
      const throttled = await summarizer.summarize({
        taskId: task.id,
        taskTitle: task.title,
        facts: fifteenFacts,
        goals: [],
        round: 3,
        previousSummary: first,
      });
      expect(throttled?.cached).toBe(true);
      expect(throttled?.coveredUpToSeq).toBe(12);
      expect(capturedPrompts).toHaveLength(1);

      // Adding a 5th uncovered fact (>= 5) triggers incremental re-summarization.
      const seventeenFacts = [
        ...fifteenFacts,
        makeFact(17, "delta 5", "exploit/web", task.id),
      ];
      runPromptHook = async () => "### 已确立入口与利用链\n- `fact0017` exploit path";
      const second = await summarizer.summarize({
        taskId: task.id,
        taskTitle: task.title,
        facts: seventeenFacts,
        goals: [],
        round: 4,
        previousSummary: throttled,
      });
      expect(second?.cached).toBeUndefined();
      expect(second?.coveredUpToSeq).toBe(17);
      expect(capturedPrompts).toHaveLength(2);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("summarizes facts with tools=[], thinkingLevel=off, caches unchanged seq, and rolls forward incrementally", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-fact-sum-inc-"));
    try {
      const { repos, task, updates } = setupEnv(tempDir);
      const summarizer = new LlmFactSummarizer({
        repos,
        cwd: tempDir,
        onAgentUpdate: (run) => updates.push(run),
        minFactsToSummarize: 3,
        minDeltaFactsToSummarize: 2,
      });

      const facts1 = [
        makeFact(1, "80/tcp http open", "recon/port", task.id),
        makeFact(2, "22/tcp ssh open", "recon/port", task.id),
        makeFact(3, "robots.txt exposes /admin", "recon/web", task.id),
      ];

      runPromptHook = async () =>
        "### 已确立入口与利用链\n- `fact0001` HTTP 80 & `fact0003` /admin";

      const first = await summarizer.summarize({
        taskId: task.id,
        taskTitle: task.title,
        facts: facts1,
        goals: [makeGoal("g1", task.id, "Find flag")],
        round: 1,
      });

      expect(first).toBeDefined();
      expect(first?.coveredUpToSeq).toBe(3);
      expect(first?.coveredCount).toBe(3);
      expect(first?.cached).toBeUndefined();
      expect(capturedSessionOptions).toHaveLength(1);
      expect(capturedSessionOptions[0]?.tools).toEqual([]);
      expect(capturedSessionOptions[0]?.thinkingLevel).toBe("off");

      const runsAfterFirst = repos.agentRuns
        .listByTask(task.id)
        .filter((r) => r.kind === "summarizer");
      expect(runsAfterFirst).toHaveLength(1);
      expect(runsAfterFirst[0]?.status).toBe("completed");
      expect(runsAfterFirst[0]?.round).toBe(1);

      // Reusing with no new facts returns cached summary without invoking LLM.
      const cached = await summarizer.summarize({
        taskId: task.id,
        taskTitle: task.title,
        facts: facts1,
        goals: [],
        round: 2,
        previousSummary: first,
      });

      expect(cached).toMatchObject({
        summary: first?.summary,
        coveredUpToSeq: 3,
        coveredCount: 3,
        cached: true,
      });
      expect(capturedPrompts).toHaveLength(1);

      // Adding new facts (seq 4, 5) passes previousSummary + only delta facts into prompt.
      const facts2 = [
        ...facts1,
        makeFact(4, "/admin login uses weak creds", "cred/web", task.id),
        makeFact(5, "admin:admin works on /admin", "cred/web", task.id),
      ];
      runPromptHook = async () => "### 凭据、密钥与会话\n- `fact0005` admin:admin valid on /admin";

      const second = await summarizer.summarize({
        taskId: task.id,
        taskTitle: task.title,
        facts: facts2,
        goals: [],
        round: 3,
        previousSummary: first,
      });

      expect(second?.coveredUpToSeq).toBe(5);
      expect(second?.coveredCount).toBe(5);
      expect(second?.cached).toBeUndefined();
      expect(capturedPrompts).toHaveLength(2);
      const secondPrompt = capturedPrompts[1]!;
      expect(secondPrompt).toContain(first!.summary);
      expect(secondPrompt).toContain("fact0004");
      expect(secondPrompt).toContain("fact0005");
      expect(secondPrompt).not.toContain("fact0001` (recon/port)");
      expect(secondPrompt).not.toContain("fact0002` (recon/port)");
      expect(secondPrompt).not.toContain("fact0003` (recon/web)");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("buildFactSummaryPrompt handles initial vs incremental mode", () => {
    const facts = [
      makeFact(1, "port 80 open", "recon/port"),
      makeFact(2, "port 443 open", "recon/port"),
      makeFact(3, "admin panel found", "recon/web"),
    ];
    const initialPrompt = buildFactSummaryPrompt({
      taskId: "task-1",
      taskTitle: "Web Audit",
      facts,
      goals: [],
    });
    expect(initialPrompt).toContain("- `fact0001` (recon/port): port 80 open");
    expect(initialPrompt).toContain("- `fact0002` (recon/port): port 443 open");
    expect(initialPrompt).toContain("- `fact0003` (recon/web): admin panel found");

    const incPrompt = buildFactSummaryPrompt({
      taskId: "task-1",
      taskTitle: "Web Audit",
      facts,
      goals: [],
      previousSummary: {
        summary: "Earlier summary text",
        coveredUpToSeq: 2,
        coveredCount: 2,
      },
    });
    expect(incPrompt).toContain("Earlier summary text");
    expect(incPrompt).toContain("- `fact0003` (recon/web): admin panel found");
    expect(incPrompt).not.toContain("fact0001");
    expect(incPrompt).not.toContain("fact0002");
  });

  it("buildPlanPrompt renders factSummary instead of covered raw facts and keeps trailing delta facts", () => {
    const facts = [
      makeFact(1, "old covered fact one", "recon/port"),
      makeFact(2, "old covered fact two", "recon/port"),
      makeFact(3, "brand new uncovered fact", "exploit/web"),
    ];
    const prompt = buildPlanPrompt({
      taskId: "task-1",
      taskTitle: "Web Audit",
      facts,
      factSummary: {
        summary: "- Summary bullet keeping `fact0001`",
        coveredUpToSeq: 2,
        coveredCount: 2,
      },
      possibilities: [],
      goals: [],
      round: 2,
      budget: { remainingRounds: 5, openPossibilities: 0 },
    });

    expect(prompt).toContain("## 已知事实摘要 (覆盖 2 条事实)");
    expect(prompt).toContain("Summary bullet keeping `fact0001`");
    expect(prompt).toContain("## 最新未摘要事实");
    expect(prompt).toContain("brand new uncovered fact");
    expect(prompt).not.toContain("old covered fact one");
    expect(prompt).not.toContain("old covered fact two");
  });

  it("TaskRunner calls factSummarizer before planner.plan across rounds, propagates previousSummary, and falls back gracefully on non-fatal errors", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-runner-fact-sum-"));
    try {
      const { repos, graph, checker, workspaces, updates, logs, task, orchestrator } =
        setupEnv(tempDir);
      const originFact = graph.listFacts(task.id)[0]!;

      const p1 = graph.declarePossibility({
        taskId: task.id,
        description: "Probe port 80",
        from: [originFact.id],
        path: "recon/http",
      });
      const p2 = graph.declarePossibility({
        taskId: task.id,
        description: "Probe port 22",
        from: [originFact.id],
        path: "recon/ssh",
      });

      const summarizeCalls: Array<{ round: number; previous?: FactSummaryResult }> = [];
      const plannerInputs: PlanInput[] = [];

      const factSummarizer: FactSummarizer = {
        async summarize(input) {
          summarizeCalls.push({ round: input.round, previous: input.previousSummary });
          if (input.round === 2) {
            throw new Error("transient summarizer parse hiccup");
          }
          return {
            summary: `Summary for round ${input.round}`,
            coveredUpToSeq: input.facts.at(-1)?.seq ?? 0,
            coveredCount: input.facts.length,
          };
        },
      };

      const planner: Planner = {
        async plan(input): Promise<Plan> {
          plannerInputs.push(input);
          return {
            declare: [],
            dispatch: input.round === 1 ? [p1.id] : [p2.id],
            reasoning: `Round ${input.round}`,
          };
        },
      };

      runPromptHook = async () =>
        JSON.stringify({
          facts: ["Discovered new service detail"],
          possibilities: [],
        });

      const supervisor = new SupervisorRuntime({
        graph,
        orchestrator,
        repos,
        workspaces,
        onAgentUpdate: (run) => updates.push(run),
        log: (level, message) => logs.push({ level, message }),
      });

      const runner = new TaskRunner({
        graph,
        repos,
        checker,
        orchestrator,
        planner,
        factSummarizer,
        supervisor,
        maxRounds: 2,
        maxDispatchPerRound: 1,
        watchdogIntervalMs: 0,
        onAgentUpdate: (run) => updates.push(run),
        log: (level, message) => logs.push({ level, message }),
      });

      await runner.run(task.id);

      expect(summarizeCalls).toHaveLength(2);
      expect(summarizeCalls[0]).toEqual({ round: 1, previous: undefined });
      expect(summarizeCalls[1]?.round).toBe(2);
      expect(summarizeCalls[1]?.previous?.summary).toBe("Summary for round 1");

      expect(plannerInputs).toHaveLength(2);
      expect(plannerInputs[0]?.factSummary?.summary).toBe("Summary for round 1");
      // Round 2 keeps the previous summary as fallback while trailing new facts remain uncapped in buildPlanPrompt.
      expect(plannerInputs[1]?.factSummary?.summary).toBe("Summary for round 1");
      expect(
        logs.some(
          (entry) => entry.level === "warn" && entry.message.includes("fact summarizer failed"),
        ),
      ).toBe(true);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("aborts a hung summarizer call after timeoutMs and falls back to previous summary", async () => {
    const db = new Database(":memory:");
    const repos = createSqliteRepositories(db);
    const graph = new GraphService(repos);
    const project = graph.createProject("timeout-proj");
    const task = graph.createTask({
      projectId: project.id,
      title: "hung-summarizer",
      origin: "target.local",
      goals: [{ description: "goal", checkerKind: "manual" }],
    });
    const facts = Array.from({ length: 8 }, (_, idx) =>
      graph.addFact({ taskId: task.id, content: `fact ${idx}`, path: "recon/web", origin: "agent" })!,
    );

    runPromptHook = async (_prompt, _opts, signal) =>
      await new Promise<string>((_resolve, reject) => {
        signal?.addEventListener(
          "abort",
          () => {
            const err = new Error("aborted");
            err.name = "AbortError";
            reject(err);
          },
          { once: true },
        );
      });

    try {
      const summarizer = new LlmFactSummarizer({
        repos,
        timeoutMs: 30,
        minFactsToSummarize: 8,
      });
      const prev: FactSummaryResult = { summary: "Prev digest", coveredUpToSeq: 2, coveredCount: 2 };
      const result = await summarizer.summarize({
        taskId: task.id,
        taskTitle: task.title,
        facts,
        goals: graph.listGoals(task.id),
        round: 2,
        previousSummary: prev,
      });

      expect(result).toEqual(prev);
      const run = repos.agentRuns.listByTask(task.id).find((r) => r.kind === "summarizer");
      expect(run?.status).toBe("failed");
      expect(run?.error).toContain("Fact 摘要超时");
    } finally {
      runPromptHook = undefined;
    }
  });

  it("skips summarization when factSummaryEnabled / isEnabled is false and clears cached summary on mid-task disable", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-fact-sum-toggle-"));
    try {
      const { repos, graph, checker, workspaces, updates, logs, task, orchestrator } =
        setupEnv(tempDir);
      const originFact = graph.listFacts(task.id)[0]!;
      const extraFacts: Fact[] = [];
      for (let i = 1; i <= 15; i++) {
        const f = graph.addFact({
          taskId: task.id,
          content: `Observed service endpoint #${i}`,
          path: `recon/endpoint-${i}`,
          origin: "agent",
        });
        if (f) extraFacts.push(f);
      }

      let llmCalls = 0;
      runPromptHook = async () => {
        llmCalls += 1;
        return "### 已确立入口与利用链\n- summary";
      };

      let enabled = false;
      const summarizer = new LlmFactSummarizer({
        repos,
        minFactsToSummarize: 5,
        isEnabled: () => enabled,
      });

      const disabledRes = await summarizer.summarize({
        taskId: task.id,
        taskTitle: task.title,
        facts: extraFacts,
        goals: graph.listGoals(task.id),
        round: 1,
      });
      expect(disabledRes).toBeUndefined();
      expect(llmCalls).toBe(0);

      enabled = true;
      const enabledRes = await summarizer.summarize({
        taskId: task.id,
        taskTitle: task.title,
        facts: extraFacts,
        goals: graph.listGoals(task.id),
        round: 2,
      });
      expect(enabledRes?.summary).toContain("summary");
      expect(llmCalls).toBe(1);

      // Verify TaskRunner clears stale lastFactSummary when toggled off between rounds.
      const p1 = graph.declarePossibility({
        taskId: task.id,
        description: "Probe port 80",
        from: [originFact.id],
        path: "recon/http",
      });
      const p2 = graph.declarePossibility({
        taskId: task.id,
        description: "Probe port 22",
        from: [originFact.id],
        path: "recon/ssh",
      });

      let runnerSummaryEnabled = true;
      const summarizeCalls: number[] = [];
      const plannerInputs: PlanInput[] = [];
      const dynamicSummarizer: FactSummarizer = {
        isEnabled: () => runnerSummaryEnabled,
        async summarize(input) {
          summarizeCalls.push(input.round);
          return {
            summary: `Summary round ${input.round}`,
            coveredUpToSeq: input.facts.at(-1)?.seq ?? 0,
            coveredCount: input.facts.length,
          };
        },
      };
      const planner: Planner = {
        async plan(input): Promise<Plan> {
          plannerInputs.push(input);
          if (input.round === 1) {
            runnerSummaryEnabled = false;
          }
          return {
            declare: [],
            dispatch: input.round === 1 ? [p1.id] : [p2.id],
            reasoning: `Round ${input.round}`,
          };
        },
      };
      runPromptHook = async () =>
        JSON.stringify({ facts: ["Discovered extra detail"], possibilities: [] });

      const supervisor = new SupervisorRuntime({
        graph,
        orchestrator,
        repos,
        workspaces,
        onAgentUpdate: (run) => updates.push(run),
        log: (level, message) => logs.push({ level, message }),
      });
      const runner = new TaskRunner({
        graph,
        repos,
        checker,
        orchestrator,
        planner,
        factSummarizer: dynamicSummarizer,
        supervisor,
        maxRounds: 2,
        maxDispatchPerRound: 1,
        watchdogIntervalMs: 0,
        onAgentUpdate: (run) => updates.push(run),
        log: (level, message) => logs.push({ level, message }),
      });

      await runner.run(task.id);

      expect(summarizeCalls).toEqual([1]);
      expect(plannerInputs).toHaveLength(2);
      expect(plannerInputs[0]?.factSummary?.summary).toBe("Summary round 1");
      expect(plannerInputs[1]?.factSummary).toBeUndefined();
    } finally {
      runPromptHook = undefined;
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
