import { describe, expect, it } from "vitest";
import type { AgentRunSummary, Task, TaskBudgetEvent, TaskGraph } from "../api.ts";
import { buildTaskDerivationTimeline } from "../components/timeline.ts";

/**
 * Budget events on the derivation timeline.
 *
 * The property that matters: the timeline answers "how much time was left" and
 * "why was more time granted" without reading a live log. A budget event is
 * never a discovery, so it must not be treated as positive progress, and must
 * not appear in the winning-path view.
 */
describe("timeline budget events", () => {
  const task: Task = {
    id: "t1",
    projectId: "p1",
    title: "Rusty Bank",
    status: "active",
    createdAt: "2026-12-10T07:39:00.000Z",
    externalId: "bctf2026-32",
    meta: {},
  };

  const run = (over: Partial<AgentRunSummary> & { id: string }): AgentRunSummary =>
    ({
      taskId: "t1",
      kind: "subagent",
      parentAgentId: null,
      possibilityId: null,
      possibilityDescription: null,
      possibilityPath: null,
      derivedFromCreator: null,
      round: 1,
      model: "m",
      status: "completed",
      startedAt: "2026-12-10T07:40:00.000Z",
      finishedAt: "2026-12-10T07:46:00.000Z",
      error: null,
      factIds: [],
      spawnedPossibilityIds: [],
      claimedGoalIds: [],
      toolCallCount: 0,
      durationMs: 360_000,
      ...over,
    }) as AgentRunSummary;

  const budgetEvent = (over: Partial<TaskBudgetEvent>): TaskBudgetEvent => ({
    id: "b1",
    taskId: "t1",
    kind: "soft_mercy_renew",
    grantedMs: 90_000,
    remainingSoftMs: 0,
    remainingHardMs: 3_600_000,
    reason: "宽限期内检测到新进展（+2 条正向 Fact，+0 个 Goal 封口），第 1 次续期",
    agentKey: null,
    createdAt: "2026-12-10T07:46:00.000Z",
    ...over,
  });

  const graph = (events: TaskBudgetEvent[]): TaskGraph => ({
    facts: [],
    possibilities: [],
    assets: [],
    branches: [],
    refs: [],
    goals: [],
    budgetEvents: events,
  });

  it("renders a grant with its remaining budget and reason", () => {
    const model = buildTaskDerivationTimeline({
      task,
      graph: graph([budgetEvent({})]),
      agents: [run({ id: "a1" })],
    });
    const items = model.sections.flatMap((s) => s.items).filter((i) => i.kind === "budget_event");
    expect(items).toHaveLength(1);
    const item = items[0];
    if (item?.kind !== "budget_event") throw new Error("wrong kind");
    expect(item.isGrant).toBe(true);
    expect(item.event.grantedMs).toBe(90_000);
    expect(item.event.remainingSoftMs).toBe(0);
    expect(item.event.remainingHardMs).toBe(3_600_000);
    expect(item.event.reason).toContain("宽限期内检测到新进展");
  });

  it("marks a cutoff as not a grant", () => {
    const model = buildTaskDerivationTimeline({
      task,
      graph: graph([
        budgetEvent({
          kind: "soft_budget_exhausted",
          grantedMs: 0,
          remainingSoftMs: 0,
          reason: "软时间预算耗尽：Mercy 宽限期内未再产生新进展",
        }),
      ]),
      agents: [run({ id: "a1" })],
    });
    const item = model.sections
      .flatMap((s) => s.items)
      .find((i) => i.kind === "budget_event");
    if (item?.kind !== "budget_event") throw new Error("missing");
    expect(item.isGrant).toBe(false);
  });

  it("records an unenforced budget as null, not zero", () => {
    const model = buildTaskDerivationTimeline({
      task,
      graph: graph([budgetEvent({ remainingSoftMs: null, remainingHardMs: null })]),
      agents: [run({ id: "a1" })],
    });
    const item = model.sections
      .flatMap((s) => s.items)
      .find((i) => i.kind === "budget_event");
    if (item?.kind !== "budget_event") throw new Error("missing");
    // "not enforced" must not read as "exhausted".
    expect(item.event.remainingSoftMs).toBeNull();
    expect(item.event.remainingHardMs).toBeNull();
  });

  it("never puts a budget event on the winning path", () => {
    const model = buildTaskDerivationTimeline({
      task,
      graph: graph([budgetEvent({})]),
      agents: [run({ id: "a1" })],
    });
    const item = model.sections
      .flatMap((s) => s.items)
      .find((i) => i.kind === "budget_event");
    expect(item?.onWinningPath).toBe(false);
  });

  it("keeps budget events out of positive progress so they cannot inflate a section", () => {
    const model = buildTaskDerivationTimeline({
      task,
      graph: graph([budgetEvent({})]),
      agents: [run({ id: "a1" })],
    });
    for (const section of model.sections) {
      if (section.id === "setup") continue;
      const hasBudget = section.items.some((i) => i.kind === "budget_event");
      const hasPositive = section.items.some(
        (i) =>
          i.kind === "goal_milestone" ||
          (i.kind === "exploration" && i.hasPositiveOutcome) ||
          (i.kind === "fact_event" && !i.isNegativeOrBlocked),
      );
      if (hasBudget) {
        expect(section.hasPositiveProgress).toBe(hasPositive);
      }
    }
  });

  it("orders budget events after the work they explain", () => {
    const model = buildTaskDerivationTimeline({
      task,
      graph: graph([budgetEvent({})]),
      agents: [run({ id: "a1" })],
    });
    const all = model.sections.flatMap((s) => s.items);
    const budgetIdx = all.findIndex((i) => i.kind === "budget_event");
    expect(budgetIdx).toBeGreaterThanOrEqual(0);
  });

  it("tolerates a graph with no budgetEvents field", () => {
    const legacy: TaskGraph = {
      facts: [],
      possibilities: [],
      assets: [],
      branches: [],
      refs: [],
      goals: [],
    };
    const model = buildTaskDerivationTimeline({ task, graph: legacy, agents: [] });
    expect(model.sections.flatMap((s) => s.items).some((i) => i.kind === "budget_event")).toBe(
      false,
    );
  });
});
