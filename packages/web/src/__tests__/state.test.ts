import { describe, expect, it } from "vitest";
import type { AgentRunSummary, FactSourceLink, Task, TaskGraph } from "../api.ts";
import {
  applyEvent,
  applyTaskEventToList,
  collectTaskCategories,
  DEFAULT_UI_PREFERENCES,
  filterTaskItems,
  loadUiPreferences,
  mergeProjectTasks,
  parseTaskDifficultyRank,
  resolveFactJumpTarget,
  selectTaskSortField,
  sortSidebarTasks,
  sortTaskItems,
  summarizeMultiFactPaths,
  touchTaskActivityInList,
  UNCATEGORIZED_TASK_CATEGORY,
} from "../state.ts";

function emptyGraph(): TaskGraph {
  return {
    facts: [],
    possibilities: [],
    assets: [],
    branches: [],
    refs: [],
    goals: [],
  };
}

describe("applyEvent", () => {
  it("returns null when graph snapshot is not loaded", () => {
    const res = applyEvent(null, {
      type: "fact_added",
      fact: {
        id: "f1",
        taskId: "t1",
        content: "hello",
        path: "recon",
        assetId: null,
        origin: "agent",
        discoveredBy: null,
        createdAt: "2026-01-01T00:00:00Z",
        seq: 1,
      },
    });
    expect(res).toBeNull();
  });

  it("appends new facts and deduplicates repeated fact_added events", () => {
    const fact = {
      id: "f1",
      taskId: "t1",
      content: "port 22 open",
      path: "recon/net",
      assetId: null,
      origin: "agent" as const,
      discoveredBy: "agent-1",
      createdAt: "2026-01-01T00:00:00Z",
      seq: 1,
    };

    const g1 = applyEvent(emptyGraph(), { type: "fact_added", fact });
    expect(g1?.facts).toHaveLength(1);

    const g2 = applyEvent(g1, { type: "fact_added", fact });
    expect(g2).toBe(g1);
    expect(g2?.facts).toHaveLength(1);
  });

  it("tracks possibilities and preserves sources when possibility_concluded arrives", () => {
    const initial = applyEvent(emptyGraph(), {
      type: "possibility_added",
      possibility: {
        id: "p1",
        taskId: "t1",
        description: "check ssh",
        creator: "planner",
        owner: null,
        claimedAt: null,
        lastSeenAt: null,
        toFactId: null,
        toGoalId: null,
        path: "recon/net",
        createdAt: "2026-01-01T00:00:00Z",
        concludedAt: null,
        seq: 1,
        sources: ["f1"],
      },
    });
    expect(initial?.possibilities).toHaveLength(1);

    const concluded = applyEvent(initial, {
      type: "possibility_concluded",
      possibility: {
        id: "p1",
        taskId: "t1",
        description: "check ssh",
        creator: "planner",
        owner: "agent-1",
        claimedAt: "2026-01-01T00:00:05Z",
        lastSeenAt: "2026-01-01T00:00:10Z",
        toFactId: "f2",
        toGoalId: null,
        path: "recon/net",
        createdAt: "2026-01-01T00:00:00Z",
        concludedAt: "2026-01-01T00:00:10Z",
        seq: 1,
      },
      fact: {
        id: "f2",
        taskId: "t1",
        content: "ssh confirmed",
        path: "recon/net",
        assetId: null,
        origin: "agent",
        discoveredBy: "agent-1",
        createdAt: "2026-01-01T00:00:10Z",
        seq: 2,
      },
    });

    expect(concluded?.possibilities).toHaveLength(1);
    expect(concluded?.possibilities[0]?.toFactId).toBe("f2");
    expect(concluded?.possibilities[0]?.sources).toEqual(["f1"]);
  });

  it("handles goal_added, goal_satisfied, asset_updated, and ref_moved", () => {
    let graph: TaskGraph | null = emptyGraph();

    graph = applyEvent(graph, {
      type: "goal_added",
      goal: {
        id: "g1",
        taskId: "t1",
        description: "reach admin",
        checkerKind: "manual",
        checkerName: null,
        criteria: "login page bypassed",
        satisfied: false,
        satisfiedAt: null,
        satisfiedByFactId: null,
        createdAt: "2026-01-01T00:00:00Z",
      },
    });
    expect(graph?.goals).toHaveLength(1);

    graph = applyEvent(graph, {
      type: "goal_satisfied",
      goal: {
        id: "g1",
        taskId: "t1",
        description: "reach admin",
        checkerKind: "manual",
        checkerName: null,
        criteria: "login page bypassed",
        satisfied: true,
        satisfiedAt: "2026-01-01T00:05:00Z",
        satisfiedByFactId: "f9",
        createdAt: "2026-01-01T00:00:00Z",
      },
      fact: {
        id: "f9",
        taskId: "t1",
        content: "admin cookie captured",
        path: "__goal__",
        assetId: null,
        origin: "system",
        discoveredBy: null,
        createdAt: "2026-01-01T00:05:00Z",
        seq: 9,
      },
    });
    expect(graph?.goals[0]?.satisfied).toBe(true);
    expect(graph?.goals[0]?.satisfiedByFactId).toBe("f9");

    graph = applyEvent(graph, {
      type: "asset_updated",
      asset: {
        id: "a1",
        projectId: "proj1",
        kind: "host",
        name: "10.0.0.5",
        meta: {},
        state: "alive",
      },
    });
    graph = applyEvent(graph, {
      type: "asset_updated",
      asset: {
        id: "a1",
        projectId: "proj1",
        kind: "host",
        name: "10.0.0.5",
        meta: {},
        state: "compromised",
      },
    });
    expect(graph?.assets).toHaveLength(1);
    expect(graph?.assets[0]?.state).toBe("compromised");

    graph = applyEvent(graph, {
      type: "ref_moved",
      ref: { taskId: "t1", name: "explore", branchId: "b1", updatedAt: "2026-01-01T00:00:00Z" },
      reason: "init",
    });
    graph = applyEvent(graph, {
      type: "ref_moved",
      ref: { taskId: "t1", name: "explore", branchId: "b2", updatedAt: "2026-01-01T00:01:00Z" },
      reason: "pivot",
    });
    expect(graph?.refs).toHaveLength(1);
    expect(graph?.refs[0]?.branchId).toBe("b2");
  });
});

function makeTask(id: string, projectId: string, status: Task["status"], title = id): Task {
  return {
    id,
    projectId,
    title,
    status,
    createdAt: "2026-01-01T00:00:00Z",
    externalId: null,
  };
}

describe("applyTaskEventToList", () => {
  it("updates any task status in the list and preserves identity when unchanged", () => {
    const initial = [
      makeTask("t1", "p1", "active"),
      makeTask("t2", "p1", "pending"),
      makeTask("t3", "p2", "running"),
    ];

    const res1 = applyTaskEventToList(initial, {
      type: "task_status",
      taskId: "t2",
      status: "running",
    });
    expect(res1.unknownTaskId).toBeNull();
    expect(res1.tasks.map((t) => t.status)).toEqual(["active", "running", "running"]);

    // Duplicate status event preserves the exact array reference.
    const resDup = applyTaskEventToList(res1.tasks, {
      type: "task_status",
      taskId: "t2",
      status: "running",
    });
    expect(resDup.tasks).toBe(res1.tasks);
    expect(resDup.unknownTaskId).toBeNull();

    const resFinished = applyTaskEventToList(res1.tasks, {
      type: "task_status",
      taskId: "t3",
      status: "finished",
    });
    expect(resFinished.tasks[2]?.status).toBe("finished");
  });

  it("handles task_run start/finish events and signals refresh for missing tasks", () => {
    const initial = [makeTask("t1", "p1", "active")];

    const started = applyTaskEventToList(initial, {
      type: "task_run",
      taskId: "t1",
      running: true,
    });
    expect(started.tasks[0]?.status).toBe("running");
    expect(started.unknownTaskId).toBeNull();

    // If task_run: false arrives without a prior terminal task_status, ask caller to refresh.
    const missedStatus = applyTaskEventToList(started.tasks, {
      type: "task_run",
      taskId: "t1",
      running: false,
    });
    expect(missedStatus.unknownTaskId).toBe("t1");

    // Normal flow where task_status already updated to finished returns no refresh needed.
    const terminal = applyTaskEventToList(started.tasks, {
      type: "task_status",
      taskId: "t1",
      status: "finished",
    });
    const cleanEnd = applyTaskEventToList(terminal.tasks, {
      type: "task_run",
      taskId: "t1",
      running: false,
    });
    expect(cleanEnd.unknownTaskId).toBeNull();
    expect(cleanEnd.tasks).toBe(terminal.tasks);

    // Unknown task triggers background task list refresh.
    const unknown = applyTaskEventToList(initial, {
      type: "task_status",
      taskId: "t_new",
      status: "running",
    });
    expect(unknown.unknownTaskId).toBe("t_new");
  });
});

describe("mergeProjectTasks", () => {
  it("reconciles project tasks while keeping other projects untouched", () => {
    const initial = [
      makeTask("p1-a", "p1", "running", "A"),
      makeTask("p2-a", "p2", "pending", "Other"),
      makeTask("p1-b", "p1", "active", "B"),
    ];

    // Identical snapshot preserves reference.
    expect(
      mergeProjectTasks(initial, "p1", [
        makeTask("p1-a", "p1", "running", "A"),
        makeTask("p1-b", "p1", "active", "B"),
      ]),
    ).toBe(initial);

    // Status update + deletion + addition scoped strictly to p1.
    const merged = mergeProjectTasks(initial, "p1", [
      makeTask("p1-a", "p1", "finished", "A"),
      makeTask("p1-c", "p1", "active", "C"),
    ]);
    expect(merged.map((t) => `${t.id}:${t.status}`)).toEqual([
      "p1-c:active",
      "p1-a:finished",
      "p2-a:pending",
    ]);
  });
});

describe("sortSidebarTasks", () => {
  it("orders tasks by running -> pending -> active -> stopped -> finished and preserves ties", () => {
    const input = [
      makeTask("t-fin-1", "p1", "finished"),
      makeTask("t-pend-1", "p1", "pending"),
      makeTask("t-comp-1", "p1", "completed"),
      makeTask("t-run-1", "p1", "running"),
      makeTask("t-act-1", "p1", "active"),
      makeTask("t-pend-2", "p1", "pending"),
      makeTask("t-stop-1", "p1", "stopped"),
      makeTask("t-run-2", "p1", "running"),
      makeTask("t-fin-2", "p1", "finished"),
    ];

    const sorted = sortSidebarTasks(input);
    expect(sorted.map((t) => t.id)).toEqual([
      "t-run-1",
      "t-run-2",
      "t-pend-1",
      "t-pend-2",
      "t-act-1",
      "t-stop-1",
      "t-fin-1",
      "t-comp-1",
      "t-fin-2",
    ]);
    // Input array must not be mutated.
    expect(input[0]?.id).toBe("t-fin-1");
  });
});

describe("resolveFactJumpTarget", () => {
  const agents: AgentRunSummary[] = [
    {
      id: "agent_sub_1",
      taskId: "t1",
      kind: "subagent",
      parentAgentId: "planner_1",
      possibilityId: "p1",
      round: 2,
      model: "openai/gpt-5",
      status: "completed",
      startedAt: "2026-11-22T00:00:00Z",
      finishedAt: "2026-11-22T00:00:10Z",
      factIds: ["f_fallback"],
      spawnedPossibilityIds: [],
      claimedGoalIds: [],
      messageCount: 2,
      thinkingCount: 1,
      toolCallCount: 1,
      totalTokens: 100,
      durationMs: 10_000,
    },
  ];

  it("prefers server-resolved tool call provenance and falls back to AgentRunSummary", () => {
    const directLink: FactSourceLink = {
      factId: "f_direct",
      agentId: "agent_sub_1",
      agentKind: "subagent",
      round: 2,
      status: "completed",
      toolCallId: "call_record_1",
      toolName: "record_fact",
      messageIndex: 1,
      blockIndex: 0,
      sourceKind: "record_fact",
    };

    expect(
      resolveFactJumpTarget(
        { id: "f_direct", path: "recon/web", discoveredBy: "agent_sub_1" },
        { f_direct: directLink },
        agents,
      ),
    ).toEqual(directLink);

    expect(
      resolveFactJumpTarget(
        { id: "f_fallback", path: "recon/web", discoveredBy: null },
        {},
        agents,
      ),
    ).toMatchObject({
      factId: "f_fallback",
      agentId: "agent_sub_1",
      toolCallId: null,
      sourceKind: "agent_summary",
    });

    expect(
      resolveFactJumpTarget({ id: "f_origin", path: "__origin__", discoveredBy: null }, {}, agents),
    ).toBeNull();
    expect(
      resolveFactJumpTarget(
        { id: "f_manual", path: "manual/note", discoveredBy: "operator" },
        {},
        agents,
      ),
    ).toBeNull();
  });
});

describe("project task filtering", () => {
  const sampleTasks: Task[] = [
    {
      id: "t_sqli_1",
      projectId: "p1",
      title: "Easy SQLi Challenge",
      status: "pending",
      createdAt: "2026-11-22T00:00:00Z",
      externalId: "chal-101",
      meta: { category: "Web", difficulty: "easy", requiresContainer: true },
    },
    {
      id: "t_pwn_2",
      projectId: "p1",
      title: "Heap Note",
      status: "active",
      createdAt: "2026-11-22T00:01:00Z",
      externalId: "chal-202",
      meta: { category: "pwn", difficulty: "hard", requiresContainer: true },
    },
    {
      id: "t_rev_3",
      projectId: "p1",
      title: "XOR Crackme",
      status: "finished",
      createdAt: "2026-11-22T00:02:00Z",
      meta: { category: "rev", difficulty: "medium", requiresContainer: false },
    },
    {
      id: "t_misc_4",
      projectId: "p1",
      title: "Uncategorized Local Script",
      status: "running",
      createdAt: "2026-11-22T00:03:00Z",
    },
  ];

  it("collects deduplicated sorted categories and detects uncategorized tasks", () => {
    expect(collectTaskCategories(sampleTasks)).toEqual({
      categories: ["pwn", "rev", "Web"],
      hasUncategorized: true,
    });
  });

  it("filters by keyword tokens, status, category, execution mode, and queue state", () => {
    const wrapped = sampleTasks.map((task, idx) => ({
      task,
      running: task.status === "running",
      requiresRemote: Boolean(task.meta?.requiresContainer),
      queueStatus: idx === 0 ? ("queued" as const) : null,
      extraSearchText: idx === 1 ? "use-after-free" : undefined,
    }));

    expect(
      filterTaskItems(wrapped, (w) => w, { query: "web easy" }).map((w) => w.task.id),
    ).toEqual(["t_sqli_1"]);

    expect(
      filterTaskItems(wrapped, (w) => w, { query: "use-after-free", category: "PWN" }).map(
        (w) => w.task.id,
      ),
    ).toEqual(["t_pwn_2"]);

    expect(
      filterTaskItems(wrapped, (w) => w, { category: UNCATEGORIZED_TASK_CATEGORY }).map(
        (w) => w.task.id,
      ),
    ).toEqual(["t_misc_4"]);

    expect(
      filterTaskItems(wrapped, (w) => w, { status: "finished" }).map((w) => w.task.id),
    ).toEqual(["t_rev_3"]);

    expect(
      filterTaskItems(wrapped, (w) => w, { execution: "local" }).map((w) => w.task.id),
    ).toEqual(["t_rev_3", "t_misc_4"]);

    expect(
      filterTaskItems(wrapped, (w) => w, { queue: "queued" }).map((w) => w.task.id),
    ).toEqual(["t_sqli_1"]);

    expect(
      filterTaskItems(wrapped, (w) => w, { queue: "unqueued", execution: "remote" }).map(
        (w) => w.task.id,
      ),
    ).toEqual(["t_pwn_2"]);
  });

  it("enables 5s home auto-refresh by default and safely falls back on loadUiPreferences", () => {
    expect(DEFAULT_UI_PREFERENCES.autoRefreshSec).toBe(5);
    expect(loadUiPreferences().autoRefreshSec).toBe(5);
    expect(DEFAULT_UI_PREFERENCES.taskSortField).toBe("default");
    expect(DEFAULT_UI_PREFERENCES.taskSortDirection).toBe("asc");
    expect(loadUiPreferences().taskSortField).toBe("default");
    expect(loadUiPreferences().taskSortDirection).toBe("asc");
  });

  it("sorts project task items in asc/desc order by default, title, difficulty, and score", () => {
    const items: Task[] = [
      { ...makeTask("t10", "p1", "pending", "web-10"), meta: { difficulty: "hard", score: 400 } },
      { ...makeTask("t2", "p1", "running", "web-2"), meta: { difficulty: "easy", score: 100 } },
      { ...makeTask("t3", "p1", "finished", "pwn-1"), meta: { difficulty: "中等", score: 250 } },
      { ...makeTask("t4", "p1", "active", "misc-no-meta") },
      { ...makeTask("t5", "p1", "pending", "crypto-9"), meta: { difficulty: "insane", score: 500 } },
    ];

    // Default preserve + desc reverses order without mutating input.
    expect(
      sortTaskItems(items, (t) => t, { field: "default", direction: "asc" }, "preserve").map(
        (t) => t.id,
      ),
    ).toEqual(["t10", "t2", "t3", "t4", "t5"]);
    expect(
      sortTaskItems(items, (t) => t, { field: "default", direction: "desc" }, "preserve").map(
        (t) => t.id,
      ),
    ).toEqual(["t5", "t4", "t3", "t2", "t10"]);

    // Natural numeric sorting by title asc/desc.
    expect(
      sortTaskItems(items, (t) => t, { field: "title", direction: "asc" }).map((t) => t.title),
    ).toEqual(["crypto-9", "misc-no-meta", "pwn-1", "web-2", "web-10"]);
    expect(
      sortTaskItems(items, (t) => t, { field: "title", direction: "desc" }).map((t) => t.title),
    ).toEqual(["web-10", "web-2", "pwn-1", "misc-no-meta", "crypto-9"]);

    // Difficulty normalization + missing values stay last in both asc and desc.
    expect(parseTaskDifficultyRank("easy")).toBe(1);
    expect(parseTaskDifficultyRank("中等")).toBe(2);
    expect(parseTaskDifficultyRank("hard")).toBe(3);
    expect(parseTaskDifficultyRank("极难")).toBe(4);
    expect(parseTaskDifficultyRank("lv 2.5")).toBe(2.5);
    expect(parseTaskDifficultyRank(undefined)).toBeNull();

    expect(
      sortTaskItems(items, (t) => t, { field: "difficulty", direction: "asc" }).map((t) => t.id),
    ).toEqual(["t2", "t3", "t10", "t5", "t4"]);
    expect(
      sortTaskItems(items, (t) => t, { field: "difficulty", direction: "desc" }).map((t) => t.id),
    ).toEqual(["t5", "t10", "t3", "t2", "t4"]);

    // Score sorting asc/desc with missing score pushed last.
    expect(
      sortTaskItems(items, (t) => t, { field: "score", direction: "asc" }).map((t) => t.id),
    ).toEqual(["t2", "t3", "t10", "t5", "t4"]);
    expect(
      sortTaskItems(items, (t) => t, { field: "score", direction: "desc" }).map((t) => t.id),
    ).toEqual(["t5", "t10", "t3", "t2", "t4"]);
  });

  it("sorts by lastActive desc/asc using lastActivityAt or fallback to createdAt", () => {
    const tOld: Task = {
      ...makeTask("t-old", "p1", "finished", "old-task"),
      createdAt: "2026-12-01T08:00:00Z",
      lastActivityAt: "2026-12-01T09:00:00Z",
    };
    const tFreshFact: Task = {
      ...makeTask("t-fresh", "p1", "running", "fresh-task"),
      createdAt: "2026-12-01T07:00:00Z",
      lastActivityAt: "2026-12-02T12:00:00Z",
    };
    const tCreatedFallback: Task = {
      ...makeTask("t-fallback", "p1", "pending", "fallback-task"),
      createdAt: "2026-12-02T10:00:00Z",
    };
    const items = [tOld, tFreshFact, tCreatedFallback];

    expect(
      sortTaskItems(items, (t) => t, { field: "lastActive", direction: "desc" }).map((t) => t.id),
    ).toEqual(["t-fresh", "t-fallback", "t-old"]);

    expect(
      sortTaskItems(items, (t) => t, { field: "lastActive", direction: "asc" }).map((t) => t.id),
    ).toEqual(["t-old", "t-fallback", "t-fresh"]);

    // Custom last-activity accessor overrides Task.createdAt/lastActivityAt when provided.
    const customSorted = sortTaskItems(
      items,
      (t) => t,
      { field: "lastActive", direction: "desc" },
      "preserve",
      (t) => (t.id === "t-old" ? "2026-12-03T00:00:00Z" : t.lastActivityAt),
    );
    expect(customSorted.map((t) => t.id)).toEqual(["t-old", "t-fresh", "t-fallback"]);

    expect(selectTaskSortField({ field: "default", direction: "asc" }, "lastActive")).toEqual({
      field: "lastActive",
      direction: "desc",
    });
    expect(selectTaskSortField({ field: "lastActive", direction: "asc" }, "lastActive")).toEqual({
      field: "lastActive",
      direction: "asc",
    });

    const touched = touchTaskActivityInList(items, "t-old", "2026-12-02T15:00:00Z");
    expect(touched[0]?.lastActivityAt).toBe("2026-12-02T15:00:00Z");
    expect(touchTaskActivityInList(touched, "t-old", "2026-12-02T14:00:00Z")).toBe(touched);
  });

  it("summarizes merged causal paths and shared ancestor facts for multiple selected facts", () => {
    const graph = emptyGraph();
    graph.facts = [
      { id: "f1", taskId: "t1", content: "origin", path: "__origin__", assetId: null, origin: "system", discoveredBy: null, createdAt: "2026-01-01T00:00:00Z", seq: 1 },
      { id: "f2", taskId: "t1", content: "shared pivot", path: "recon/api", assetId: null, origin: "agent", discoveredBy: "a1", createdAt: "2026-01-01T00:01:00Z", seq: 2 },
      { id: "f3", taskId: "t1", content: "vuln A", path: "vuln/a", assetId: null, origin: "agent", discoveredBy: "a2", createdAt: "2026-01-01T00:02:00Z", seq: 3 },
      { id: "f4", taskId: "t1", content: "vuln B", path: "vuln/b", assetId: null, origin: "agent", discoveredBy: "a3", createdAt: "2026-01-01T00:03:00Z", seq: 4 },
      { id: "f5", taskId: "t1", content: "unrelated", path: "negative/xss", assetId: null, origin: "agent", discoveredBy: "a4", createdAt: "2026-01-01T00:04:00Z", seq: 5 },
    ];
    graph.possibilities = [
      { id: "p1", taskId: "t1", description: "probe api", creator: "planner", owner: "a1", claimedAt: null, lastSeenAt: null, toFactId: "f2", targets: ["f2"], sources: ["f1"], toGoalId: null, path: "recon/api", createdAt: "2026-01-01T00:00:30Z", concludedAt: "2026-01-01T00:01:00Z", seq: 1 },
      { id: "p2", taskId: "t1", description: "exploit A", creator: "planner", owner: "a2", claimedAt: null, lastSeenAt: null, toFactId: "f3", targets: ["f3"], sources: ["f2"], toGoalId: null, path: "vuln/a", createdAt: "2026-01-01T00:01:30Z", concludedAt: "2026-01-01T00:02:00Z", seq: 2 },
      { id: "p3", taskId: "t1", description: "exploit B", creator: "planner", owner: "a3", claimedAt: null, lastSeenAt: null, toFactId: "f4", targets: ["f4"], sources: ["f2"], toGoalId: null, path: "vuln/b", createdAt: "2026-01-01T00:02:30Z", concludedAt: "2026-01-01T00:03:00Z", seq: 3 },
      { id: "p4", taskId: "t1", description: "dead check", creator: "planner", owner: "a4", claimedAt: null, lastSeenAt: null, toFactId: "f5", targets: ["f5"], sources: ["f1"], toGoalId: null, path: "negative/xss", createdAt: "2026-01-01T00:03:30Z", concludedAt: "2026-01-01T00:04:00Z", seq: 4 },
    ];

    const summary = summarizeMultiFactPaths(graph, ["f3", "f4", "f3", "missing"]);
    expect(summary.targetFacts.map((f) => f.id)).toEqual(["f3", "f4"]);
    expect(summary.allFacts.map((f) => f.id)).toEqual(["f1", "f2", "f3", "f4"]);
    expect(summary.sharedAncestorFacts.map((f) => f.id)).toEqual(["f1", "f2"]);
    expect(summary.possibilities.map((p) => p.id)).toEqual(["p1", "p2", "p3"]);
  });
});
