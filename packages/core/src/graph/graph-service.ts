import type { Repositories } from "../repositories/interfaces.ts";
import { computeFactId, newId, now } from "../ids.ts";
import { normalizeLegacyProjectBudgets } from "../settings.ts";
import {
  applyMergedAssetMeta,
  mergeAssetComponents,
  normalizeAssetMetaPatch,
} from "./asset-meta.ts";
import { isReservedFactPath, type FactDeduplicator } from "./fact-dedup.ts";
import { countOpenPossibilities, listOpenPossibilities } from "./open-possibilities.ts";
import {
  RESERVED_PATHS,
  validationPath,
  type Asset,
  type AssetComponent,
  type AssetKind,
  type AssetMeta,
  type AssetState,
  type Branch,
  type CheckerKind,
  type EdgeOperation,
  type Fact,
  type FactRetraction,
  type Goal,
  type Possibility,
  type PossibilityCostProfile,
  type PossibilityWithSources,
  type Project,
  type ProjectSettings,
  type Ref,
  type Task,
  type TaskGraph,
  type TaskMeta,
  type TaskStatus,
} from "../types.ts";

/**
 * GraphService is the **single writer** to the Fact graph (spec §2).
 *
 * Every mutation of `facts`, `possibilities`, `branches` and `refs` goes
 * through here, so the invariants in spec §3.3 are enforced in one place
 * rather than scattered across the orchestrator:
 *
 *  1. Facts are append-only; state changes are expressed as new Facts.
 *  2. A concluded Possibility never changes.
 *  3. `facts.path` is set explicitly, never derived from causality.
 *  4. Origin/Goal Facts are reserved and written at Task creation.
 *  5. A Goal is sealed by at most one Possibility.
 *  6. A Task is `completed` iff every Goal is satisfied.
 *  7. A Possibility has at least one source Fact.
 */
export class GraphService {
  private readonly repos: Repositories;
  private readonly listeners = new Set<(event: GraphEventLike) => void>();
  private factDeduplicator?: FactDeduplicator;
  private readonly factWriteLocks = new Map<string, Promise<unknown>>();

  /**
   * Next Fact insertion sequence. Seeded from the database so that a
   * restarted process keeps producing increasing sequence numbers.
   */
  private seqCounter = 0;

  constructor(
    repos: Repositories,
    emit?: (event: GraphEventLike) => void,
    options?: { factDeduplicator?: FactDeduplicator },
  ) {
    this.repos = repos;
    if (emit) this.listeners.add(emit);
    if (options?.factDeduplicator) {
      this.factDeduplicator = options.factDeduplicator;
    }
    const existing = this.repos.facts.listAllSeq();
    this.seqCounter = existing.length > 0 ? Math.max(...existing) : 0;
  }

  /** Configure or replace the optional semantic Fact deduplicator at runtime. */
  setFactDeduplicator(deduplicator?: FactDeduplicator): void {
    this.factDeduplicator = deduplicator;
  }

  /** Advance `seqCounter` so subsequent writes stay strictly ordered after external imports. */
  bumpSeqCounter(minSeq: number): void {
    if (Number.isFinite(minSeq) && minSeq > this.seqCounter) {
      this.seqCounter = Math.floor(minSeq);
    }
  }

  /**
   * Subscribe to graph events.
   *
   * The API server subscribes to broadcast to SSE clients. Subscribing here
   * rather than passing a single callback at construction keeps the graph
   * independent of who is listening.
   */
  onEvent(listener: (event: GraphEventLike) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(event: GraphEventLike): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // A failing listener must not break the write that produced the event.
      }
    }
  }

  // -------------------------------------------------------------------------
  // Projects
  // -------------------------------------------------------------------------

  createProject(
    title: string,
    options?: { description?: string; settings?: ProjectSettings },
  ): Project {
    const trimmed = title.trim();
    if (!trimmed) throw new Error("project title must not be empty");
    const project: Project = {
      id: newId("prj"),
      title: trimmed,
      description: options?.description?.trim() ?? "",
      settings: options?.settings ? mergeProjectSettings({}, options.settings) : {},
      createdAt: now(),
    };
    this.repos.projects.create(project);
    return project;
  }

  listProjects(): Project[] {
    return this.repos.projects.list();
  }

  getProject(id: string): Project | undefined {
    return this.repos.projects.get(id);
  }

  updateProject(
    id: string,
    patch: { title?: string; description?: string; settings?: ProjectSettings },
  ): Project {
    const existing = this.repos.projects.get(id);
    if (!existing) throw new Error(`project ${id} does not exist`);

    const nextPatch: { title?: string; description?: string; settings?: ProjectSettings } = {};
    if (patch.title !== undefined) {
      const trimmed = patch.title.trim();
      if (!trimmed) throw new Error("project title must not be empty");
      nextPatch.title = trimmed;
    }
    if (patch.description !== undefined) {
      nextPatch.description = patch.description.trim();
    }
    if (patch.settings !== undefined) {
      nextPatch.settings = mergeProjectSettings(existing.settings, patch.settings);
    }
    this.repos.projects.update(id, nextPatch);
    return this.repos.projects.get(id) as Project;
  }

  deleteProject(id: string): boolean {
    return this.repos.projects.delete(id);
  }

  // -------------------------------------------------------------------------
  // Tasks
  // -------------------------------------------------------------------------

  /**
   * Create a Task along with its Origin Fact and one Goal Fact per Goal.
   *
   * Origin and Goal Facts are reserved: they carry no source edge and are
   * never produced by a Possibility (spec §3.3 rule 4).
   */
  createTask(input: {
    projectId: string;
    title: string;
    origin: string;
    /**
     * The Task's identifier on the platform it came from. A plugin needs it
     * to submit answers and to drive the platform's own lifecycle for this
     * Task.
     */
    externalId?: string | null;
    status?: TaskStatus;
    meta?: TaskMeta;
    goals: Array<{
      id?: string;
      description: string;
      checkerKind: CheckerKind;
      checkerName?: string | null;
      criteria?: string;
    }>;
  }): Task {
    const createdAt = now();
    const initialStatus: TaskStatus =
      input.status && input.status !== "running" ? input.status : "active";
    const task: Task = {
      id: newId("task"),
      projectId: input.projectId,
      title: input.title,
      status: initialStatus,
      createdAt,
      externalId: input.externalId?.trim() || null,
      meta: input.meta ?? {},
    };
    this.repos.tasks.create(task);

    // Origin Fact — content-addressed, so recreating an identical Task
    // origin yields an identical id. A platform may describe a Task without
    // an origin of its own; fall back to the title so the reserved Fact still
    // carries something instead of failing Task creation.
    this.addFact({
      taskId: task.id,
      content: input.origin?.trim() || input.title,
      path: RESERVED_PATHS.origin,
      origin: "external",
      discoveredBy: null,
      createdAt,
    });

    for (const goal of input.goals ?? []) {
      this.createGoalRecord(task.id, goal, createdAt);
    }

    return task;
  }

  private createGoalRecord(
    taskId: string,
    input: {
      id?: string;
      description: string;
      checkerKind: CheckerKind;
      checkerName?: string | null;
      criteria?: string;
    },
    createdAt = now(),
  ): Goal {
    const goalId = input.id ?? newId("goal");
    const goal: Goal = {
      id: goalId,
      taskId,
      description: input.description,
      checkerKind: input.checkerKind,
      checkerName: input.checkerName ?? null,
      criteria: input.criteria ?? "",
      satisfied: false,
      satisfiedAt: null,
      satisfiedByFactId: null,
      createdAt,
    };
    this.repos.goals.create(goal);
    // Goal Fact — one per Goal, content is the Goal description, so
    // each Goal's id is distinct (spec §3.2).
    this.addFact({
      taskId,
      content: input.description,
      path: RESERVED_PATHS.goal,
      origin: "external",
      discoveredBy: null,
      createdAt,
    });
    return goal;
  }

  getTask(id: string): Task | undefined {
    return this.repos.tasks.get(id);
  }

  listTasks(projectId?: string): Task[] {
    return projectId ? this.repos.tasks.listByProject(projectId) : this.repos.tasks.list();
  }

  updateTaskMeta(taskId: string, patch: Partial<TaskMeta>): Task {
    const existing = this.repos.tasks.get(taskId);
    if (!existing) {
      throw new Error(`task ${taskId} does not exist`);
    }
    const merged: TaskMeta = { ...existing.meta, ...patch };
    this.repos.tasks.updateMeta(taskId, merged);
    return this.repos.tasks.get(taskId)!;
  }

  setTaskStatus(taskId: string, status: TaskStatus): void {
    this.repos.tasks.updateStatus(taskId, status);
    this.emit?.({ type: "task_status", status, taskId });
  }

  deleteTask(id: string): boolean {
    return this.repos.tasks.delete(id);
  }

  // -------------------------------------------------------------------------
  // Goals
  // -------------------------------------------------------------------------

  listGoals(taskId: string): Goal[] {
    return this.repos.goals.listByTask(taskId);
  }

  getGoal(id: string): Goal | undefined {
    return this.repos.goals.get(id);
  }

  /** Add a Goal to an existing Task, writing its reserved Goal Fact. */
  addGoal(input: {
    taskId: string;
    description: string;
    checkerKind: CheckerKind;
    checkerName?: string | null;
    criteria?: string;
  }): Goal {
    const task = this.repos.tasks.get(input.taskId);
    if (!task) throw new Error(`task ${input.taskId} does not exist`);
    const description = input.description.trim();
    if (!description) throw new Error("goal description must not be empty");

    const goal = this.createGoalRecord(input.taskId, {
      ...input,
      description,
    });
    this.emit?.({ type: "goal_added", goal });
    this.syncTaskCompletion(input.taskId);
    return goal;
  }

  /** Update checker configuration on an unsatisfied Goal. */
  updateGoal(
    goalId: string,
    patch: { checkerKind?: CheckerKind; checkerName?: string | null; criteria?: string },
  ): Goal {
    const goal = this.repos.goals.get(goalId);
    if (!goal) throw new Error(`goal ${goalId} does not exist`);
    if (goal.satisfied) {
      throw new Error(`goal ${goalId} is already satisfied`);
    }
    this.repos.goals.update(goalId, patch);
    return this.repos.goals.get(goalId) as Goal;
  }

  /**
   * Reconcile a Task's Goals against what the platform now says they are.
   *
   * A re-sync must be able to correct a Task whose Goals were described
   * wrongly the first time. The concrete case: a multi-flag challenge used
   * to get a single `全部 N 个 flag` Goal, which the per-submission checker
   * can never seal. Re-syncing has to replace it with one Goal per flag, or
   * the Task stays open forever.
   *
   * The rules keep this safe to call on every sync:
   *
   *  - A **satisfied** Goal is never touched. Sealing is terminal, and the
   *    judgment Fact behind it is history (spec §3.3).
   *  - Only **unsatisfied** Goals are removed, and only when their
   *    description is not among the desired ones.
   *  - A desired Goal whose description already exists (satisfied or not) is
   *    left alone, so re-syncing an unchanged challenge is a no-op.
   *  - An unsatisfied Goal carrying a Possibility edge is kept: something is
   *    mid-flight on it, and deleting it would orphan that line.
   *
   * Returns the number of Goals added and removed.
   */
  reconcileTaskGoals(
    taskId: string,
    desired: Array<{
      description: string;
      checkerKind: CheckerKind;
      checkerName?: string | null;
      criteria?: string;
    }>,
  ): { added: number; removed: number } {
    const task = this.repos.tasks.get(taskId);
    if (!task) throw new Error(`task ${taskId} does not exist`);

    const existing = this.repos.goals.listByTask(taskId);
    const desiredByDescription = new Map(
      desired.map((goal) => [goal.description.trim(), goal] as const),
    );
    // A Goal an in-flight Possibility is aiming at must survive: deleting it
    // would leave that line pointing at nothing.
    const claimedGoalIds = new Set(
      this.repos.possibilities
        .listByTask(taskId)
        .map((possibility) => possibility.toGoalId)
        .filter((goalId): goalId is string => Boolean(goalId)),
    );
    let added = 0;
    let removed = 0;

    for (const goal of existing) {
      if (goal.satisfied) continue;
      if (desiredByDescription.has(goal.description.trim())) continue;
      if (claimedGoalIds.has(goal.id)) continue;
      if (this.repos.goals.delete(goal.id)) removed += 1;
    }

    const remaining = new Set(
      this.repos.goals.listByTask(taskId).map((goal) => goal.description.trim()),
    );
    for (const goal of desired) {
      const description = goal.description.trim();
      if (remaining.has(description)) continue;
      const created = this.createGoalRecord(taskId, { ...goal, description });
      this.emit?.({ type: "goal_added", goal: created });
      added += 1;
    }

    if (added > 0 || removed > 0) {
      this.syncTaskCompletion(taskId);
    }
    return { added, removed };
  }

  /**
   * Seal a Goal.
   *
   * Order matters (spec §6.5): the sealing Fact must exist before the
   * Possibility can point at it, because `possibilities.to_fact_id` has a
   * foreign key into `facts`.
   */
  sealGoal(input: { goalId: string; factId: string; possibilityId?: string }): Goal {
    const at = now();
    const goal = this.repos.goals.get(input.goalId);
    if (!goal) throw new Error(`goal ${input.goalId} does not exist`);
    if (goal.satisfied) {
      throw new Error(`goal ${input.goalId} is already satisfied`);
    }
    if (input.possibilityId) {
      this.repos.possibilities.conclude(input.possibilityId, { goalId: input.goalId }, at);
    }
    this.repos.goals.markSatisfied(input.goalId, input.factId, at);
    const updated = this.repos.goals.get(input.goalId) as Goal;
    const fact = this.repos.facts.get(input.factId);
    if (input.possibilityId && fact) {
      const sealed = this.repos.possibilities.get(input.possibilityId);
      if (sealed) {
        const sources = this.repos.possibilities.listSources(input.possibilityId);
        this.emit?.({
          type: "possibility_concluded",
          possibility: { ...sealed, sources },
          fact,
        });
      }
    }
    if (fact) this.emit?.({ type: "goal_satisfied", goal: updated, fact });
    this.syncTaskCompletion(goal.taskId);
    return updated;
  }

  /**
   * Keep the Task completion invariant (spec §3.3 rule 6): a Task transitions
   * to `finished` when all of its Goals are satisfied, and reopens to `active`
   * if an open Goal is later added.
   */
  syncTaskCompletion(taskId: string): void {
    const task = this.repos.tasks.get(taskId);
    if (!task) return;
    const goals = this.repos.goals.listByTask(taskId);
    const allSatisfied = goals.length > 0 && goals.every((goal) => goal.satisfied);
    const next: TaskStatus = allSatisfied
      ? "finished"
      : task.status === "completed" || task.status === "finished"
        ? "active"
        : task.status;
    if (next !== task.status) {
      this.repos.tasks.updateStatus(taskId, next);
      this.emit?.({ type: "task_status", status: next, taskId });
    }
  }

  // -------------------------------------------------------------------------
  // Assets
  // -------------------------------------------------------------------------

  /**
   * Register an asset (target host, domain, url, service, or credential).
   *
   * When `taskId` is omitted or `null`, registers a Project-shared asset visible
   * to all Tasks under the Project. When `taskId` is provided, scopes the asset
   * exclusively to that Task (e.g. an isolated challenge container) so it does
   * not leak into Project-level assets or sibling Tasks.
   */
  createAsset(input: {
    projectId: string;
    taskId?: string | null;
    kind: AssetKind;
    name: string;
    meta?: AssetMeta;
    product?: string | null;
    version?: string | null;
    banner?: string | null;
    components?: readonly AssetComponent[] | null;
    state?: AssetState;
  }): Asset {
    const name = input.name.trim();
    if (!name) {
      throw new Error("asset name cannot be empty");
    }
    const taskId = input.taskId ?? null;
    const incomingMeta = normalizeAssetMetaPatch(input.meta, {
      ...(input.product !== undefined ? { product: input.product } : {}),
      ...(input.version !== undefined ? { version: input.version } : {}),
      ...(input.banner !== undefined ? { banner: input.banner } : {}),
      ...(input.components !== undefined ? { components: input.components } : {}),
    });
    const existing = this.repos.assets.findByName(input.projectId, input.kind, name, taskId);
    if (existing) {
      const mergedComponents =
        input.components === null
          ? undefined
          : mergeAssetComponents(existing.meta["components"], incomingMeta.values["components"]);
      const nextMeta = applyMergedAssetMeta(existing.meta, incomingMeta);
      if (mergedComponents && mergedComponents.length > 0) {
        nextMeta["components"] = mergedComponents;
      } else if (input.components === null) {
        delete nextMeta["components"];
      }
      const hasMetaChange =
        Object.keys(nextMeta).length !== Object.keys(existing.meta).length ||
        Object.entries(nextMeta).some(
          ([key, val]) => JSON.stringify(existing.meta[key]) !== JSON.stringify(val),
        );
      const nextState =
        input.state !== undefined && input.state !== "unknown" && input.state !== existing.state
          ? input.state
          : undefined;
      if (hasMetaChange || nextState !== undefined) {
        return this.updateAsset(existing.id, {
          ...(nextState !== undefined ? { state: nextState } : {}),
          ...(hasMetaChange ? { meta: nextMeta } : {}),
        });
      }
      return existing;
    }

    const asset: Asset = {
      id: newId("asset"),
      projectId: input.projectId,
      taskId,
      kind: input.kind,
      name,
      meta: applyMergedAssetMeta({}, incomingMeta),
      state: input.state ?? "unknown",
    };
    this.repos.assets.create(asset);
    this.emit?.({ type: "asset_updated", asset });
    return asset;
  }

  /** List Project-shared assets (`task_id IS NULL`). Does not include per-task containers. */
  listAssets(projectId: string): Asset[] {
    return this.repos.assets.listByProject(projectId);
  }

  /** List all assets in a Project, including Task-scoped container assets (e.g. for exports). */
  listAllAssets(projectId: string): Asset[] {
    return this.repos.assets.listAllByProject(projectId);
  }

  /** List assets visible to a single Task: its own Task-scoped assets plus Project-shared assets. */
  listTaskAssets(taskId: string): Asset[] {
    const task = this.repos.tasks.get(taskId);
    if (!task) return [];
    return this.repos.assets.listForTask(task.projectId, taskId);
  }

  /** List assets owned exclusively by a single Task (`task_id = taskId`). */
  listTaskOwnedAssets(taskId: string): Asset[] {
    return this.repos.assets.listByTask(taskId);
  }

  getAsset(id: string): Asset | undefined {
    return this.repos.assets.get(id);
  }

  setAssetState(assetId: string, state: AssetState): void {
    this.repos.assets.updateState(assetId, state);
    const updated = this.repos.assets.get(assetId);
    if (updated) this.emit?.({ type: "asset_updated", asset: updated });
  }

  updateAsset(
    assetId: string,
    patch: {
      state?: AssetState;
      meta?: AssetMeta;
      product?: string | null;
      version?: string | null;
      banner?: string | null;
      components?: readonly AssetComponent[] | null;
    },
  ): Asset {
    const existing = this.repos.assets.get(assetId);
    if (!existing) throw new Error(`asset ${assetId} does not exist`);
    if (patch.state !== undefined) {
      this.repos.assets.updateState(assetId, patch.state);
    }
    const hasFingerprintPatch =
      patch.product !== undefined ||
      patch.version !== undefined ||
      patch.banner !== undefined ||
      patch.components !== undefined;
    if (patch.meta !== undefined || hasFingerprintPatch) {
      const baseMeta = patch.meta !== undefined ? { ...patch.meta } : { ...existing.meta };
      const normalized = normalizeAssetMetaPatch(baseMeta, {
        ...(patch.product !== undefined ? { product: patch.product } : {}),
        ...(patch.version !== undefined ? { version: patch.version } : {}),
        ...(patch.banner !== undefined ? { banner: patch.banner } : {}),
        ...(patch.components !== undefined ? { components: patch.components } : {}),
      });
      this.repos.assets.updateMeta(assetId, applyMergedAssetMeta({}, normalized));
    }
    const updated = this.repos.assets.get(assetId) as Asset;
    this.emit?.({ type: "asset_updated", asset: updated });
    return updated;
  }

  // -------------------------------------------------------------------------
  // Facts
  // -------------------------------------------------------------------------

  /**
   * Compute a Fact's id without writing it.
   *
   * The id is a pure function of the task id and the content, so an agent
   * can derive the id of a Fact it is *about to report*. That is what lets
   * it cite its own new findings as the source of a new direction, instead
   * of only citing facts that already exist.
   */
  factId(taskId: string, content: string): string {
    return computeFactId(taskId, content.trim());
  }

  /**
   * Append a Fact.
   *
   * Returns the stored Fact, or `undefined` when an identical content
   * already exists in this Task (content-addressed dedup).
   */
  addFact(input: {
    taskId: string;
    content: string;
    path: string;
    assetId?: string | null;
    origin?: Fact["origin"];
    discoveredBy?: string | null;
    dynamic?: boolean;
    milestone?: boolean;
    containerEpoch?: number;
    createdAt?: string;
  }): Fact | undefined {
    const content = input.content.trim();
    if (!content) throw new Error("fact content must not be empty");
    return this.insertFactRecord(input, content);
  }

  /**
   * Append a Fact with optional LLM semantic deduplication for non-reserved paths,
   * serialized per `taskId` so concurrent Subagents cannot race past each other.
   */
  async addFactDetailedAsync(input: {
    taskId: string;
    content: string;
    path: string;
    assetId?: string | null;
    origin?: Fact["origin"];
    discoveredBy?: string | null;
    dynamic?: boolean;
    milestone?: boolean;
    containerEpoch?: number;
    createdAt?: string;
  }): Promise<{ fact?: Fact; duplicateOf?: Fact; created: boolean }> {
    const content = input.content.trim();
    if (!content) throw new Error("fact content must not be empty");

    return this.withTaskFactLock(input.taskId, async () => {
      const exactId = computeFactId(input.taskId, content);
      const exactExisting = this.repos.facts.get(exactId);
      if (exactExisting) {
        return { fact: exactExisting, duplicateOf: exactExisting, created: false };
      }

      const origin = input.origin ?? "agent";
      if (this.factDeduplicator && !isReservedFactPath(input.path, origin)) {
        const candidates = this.repos.facts
          .listByTask(input.taskId)
          .filter((item) => !isReservedFactPath(item.path, item.origin));
        if (candidates.length > 0) {
          const decision = await this.factDeduplicator({
            taskId: input.taskId,
            content,
            path: input.path,
            assetId: input.assetId ?? null,
            origin,
            existingFacts: candidates,
          });
          if (decision?.duplicateOfFactId) {
            const matched = candidates.find((item) => item.id === decision.duplicateOfFactId);
            if (matched) {
              return { fact: matched, duplicateOf: matched, created: false };
            }
          }
        }
      }

      const inserted = this.insertFactRecord(input, content);
      if (inserted) {
        return { fact: inserted, created: true };
      }
      const fallback = this.repos.facts.get(exactId);
      return fallback
        ? { fact: fallback, duplicateOf: fallback, created: false }
        : { created: false };
    });
  }

  async addFactAsync(input: {
    taskId: string;
    content: string;
    path: string;
    assetId?: string | null;
    origin?: Fact["origin"];
    discoveredBy?: string | null;
    dynamic?: boolean;
    milestone?: boolean;
    containerEpoch?: number;
    createdAt?: string;
  }): Promise<Fact | undefined> {
    const outcome = await this.addFactDetailedAsync(input);
    return outcome.created ? outcome.fact : undefined;
  }

  /**
   * Append a non-reserved Fact and attach it to a causal anchor Fact (explicit
   * `from`, or the task's challenge metadata / `__origin__` root) via a
   * concluded Possibility edge so external updates never float disconnected.
   */
  addAnchoredFact(input: {
    taskId: string;
    content: string;
    path: string;
    assetId?: string | null;
    origin?: Fact["origin"];
    discoveredBy?: string | null;
    dynamic?: boolean;
    milestone?: boolean;
    containerEpoch?: number;
    createdAt?: string;
    from?: string[];
    edgeDescription?: string;
    edgeCreator?: string;
    edgePath?: string;
    operations?: EdgeOperation[];
  }): Fact | undefined {
    const fact = this.addFact(input);
    if (!fact || fact.path.startsWith("__")) {
      return fact;
    }
    this.anchorFactRecord(fact, input);
    return fact;
  }

  async addAnchoredFactDetailedAsync(input: {
    taskId: string;
    content: string;
    path: string;
    assetId?: string | null;
    origin?: Fact["origin"];
    discoveredBy?: string | null;
    dynamic?: boolean;
    containerEpoch?: number;
    createdAt?: string;
    from?: string[];
    edgeDescription?: string;
    edgeCreator?: string;
    edgePath?: string;
    operations?: EdgeOperation[];
  }): Promise<{ fact?: Fact; duplicateOf?: Fact; created: boolean }> {
    const outcome = await this.addFactDetailedAsync(input);
    if (outcome.created && outcome.fact && !outcome.fact.path.startsWith("__")) {
      this.anchorFactRecord(outcome.fact, input);
    }
    return outcome;
  }

  async addAnchoredFactAsync(input: {
    taskId: string;
    content: string;
    path: string;
    assetId?: string | null;
    origin?: Fact["origin"];
    discoveredBy?: string | null;
    dynamic?: boolean;
    containerEpoch?: number;
    createdAt?: string;
    from?: string[];
    edgeDescription?: string;
    edgeCreator?: string;
    edgePath?: string;
    operations?: EdgeOperation[];
  }): Promise<Fact | undefined> {
    const outcome = await this.addAnchoredFactDetailedAsync(input);
    return outcome.created ? outcome.fact : undefined;
  }

  private insertFactRecord(
    input: {
      taskId: string;
      path: string;
      assetId?: string | null;
      origin?: Fact["origin"];
      discoveredBy?: string | null;
      dynamic?: boolean;
      milestone?: boolean;
      containerEpoch?: number;
      createdAt?: string;
    },
    content: string,
  ): Fact | undefined {
    const taskEpoch = input.containerEpoch ?? this.repos.tasks.get(input.taskId)?.meta?.containerEpoch;
    const isDynamic = Boolean(input.dynamic);
    const lowPath = input.path.trim().toLowerCase();
    const isMilestone =
      Boolean(input.milestone) &&
      !lowPath.startsWith("negative/") &&
      !lowPath.startsWith("blocked/") &&
      !lowPath.startsWith("infra/") &&
      !lowPath.startsWith("__");
    const fact: Fact = {
      id: computeFactId(input.taskId, content),
      taskId: input.taskId,
      content,
      path: input.path,
      assetId: input.assetId ?? null,
      origin: input.origin ?? "agent",
      discoveredBy: input.discoveredBy ?? null,
      createdAt: input.createdAt ?? now(),
      ...(isDynamic ? { dynamic: true } : {}),
      ...(isMilestone ? { milestone: true } : {}),
      ...(taskEpoch !== undefined ? { containerEpoch: taskEpoch } : {}),
      seq: this.nextSeq(),
    };
    const inserted = this.repos.facts.insert(fact);
    if (!inserted) return undefined;
    this.emit?.({ type: "fact_added", fact });
    return fact;
  }

  private anchorFactRecord(
    fact: Fact,
    input: {
      taskId: string;
      from?: string[];
      edgeDescription?: string;
      edgeCreator?: string;
      edgePath?: string;
      operations?: EdgeOperation[];
    },
  ): void {
    let sources: string[] = [];
    if (input.from && input.from.length > 0) {
      sources = Array.from(new Set(this.resolveFactIds(input.taskId, input.from))).filter(
        (id) => id !== fact.id,
      );
    } else {
      const existing = this.repos.facts.listByTask(input.taskId);
      const challengeAnchor = existing.find(
        (item) =>
          item.id !== fact.id && item.origin === "external" && item.path.startsWith("challenge/"),
      );
      const originAnchor = existing.find(
        (item) => item.id !== fact.id && item.path === RESERVED_PATHS.origin,
      );
      const anchor = challengeAnchor ?? originAnchor;
      if (anchor) {
        sources = [anchor.id];
      }
    }

    if (sources.length > 0) {
      const edge = this.declarePossibility({
        taskId: input.taskId,
        description: input.edgeDescription ?? `记录 ${fact.path}`,
        from: sources,
        path: input.edgePath ?? fact.path,
        creator: input.edgeCreator ?? "system",
      });
      this.concludePossibility({
        possibilityId: edge.id,
        factId: fact.id,
        ...(input.operations ? { operations: input.operations } : {}),
      });
    }
  }

  private async withTaskFactLock<T>(taskId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.factWriteLocks.get(taskId) ?? Promise.resolve();
    const current = previous.catch(() => undefined).then(fn);
    this.factWriteLocks.set(taskId, current);
    try {
      return await current;
    } finally {
      if (this.factWriteLocks.get(taskId) === current) {
        this.factWriteLocks.delete(taskId);
      }
    }
  }

  /**
   * Next insertion sequence number.
   *
   * A single monotonic counter per database gives Facts a total order that
   * survives same-millisecond writes. The context delta depends on it.
   */
  private nextSeq(): number {
    this.seqCounter += 1;
    return this.seqCounter;
  }

  getFact(id: string): Fact | undefined {
    return this.repos.facts.get(id);
  }

  listFacts(taskId: string): Fact[] {
    return this.repos.facts.listByTask(taskId);
  }

  // -------------------------------------------------------------------------
  // Possibilities
  // -------------------------------------------------------------------------

  /**
   * Resolve Fact references to full ids.
   *
   * Agents and the planner refer to Facts by the short prefix shown in
   * prompts (`fact.id.slice(0, 8)`) — a 64-character hash is impractical
   * to copy. An exact id is accepted too, and an ambiguous prefix is an
   * error rather than a guess.
   */
  resolveFactIds(taskId: string, references: string[]): string[] {
    const facts = this.repos.facts.listByTask(taskId);
    return resolveReferences(
      facts.map((fact) => fact.id),
      references,
    );
  }

  /**
   * Resolve Fact references, falling back to matching the Fact's content.
   *
   * An agent may cite a fact by id, by id prefix, or — when it cannot
   * compute the id of a fact it is about to report — by a phrase of that
   * fact's content. The id forms are exact; the content form is a last
   * resort, and only when it matches exactly one fact.
   *
   * Returns the ids that resolved and the references that did not, so the
   * caller can report the misses instead of silently dropping them.
   */
  resolveFactReferences(
    taskId: string,
    references: string[],
  ): { resolved: string[]; unresolved: string[] } {
    const facts = this.repos.facts.listByTask(taskId);
    const resolved: string[] = [];
    const unresolved: string[] = [];

    for (const reference of references) {
      const trimmed = reference.trim();
      if (!trimmed) continue;

      try {
        resolved.push(
          ...resolveReferences(
            facts.map((f) => f.id),
            [trimmed],
          ),
        );
        continue;
      } catch {
        // Fall through to the content match.
      }

      // Content match: the reference is a substring of exactly one fact.
      const matches = facts.filter((fact) => fact.content.includes(trimmed));
      if (matches.length === 1 && matches[0]) {
        resolved.push(matches[0].id);
      } else {
        unresolved.push(trimmed);
      }
    }

    return { resolved, unresolved };
  }

  /**
   * Declare an exploration direction.
   *
   * A Possibility is simultaneously a plan (while unclaimed) and a causal
   * edge (once concluded). Both share one record, so a plan can never
   * drift out of sync with the fact it produced (spec §3.3 rule 7).
   */
  declarePossibility(input: {
    taskId: string;
    description: string;
    from: string[];
    path?: string;
    creator?: string;
    costProfile?: PossibilityCostProfile;
    dormantAt?: string | null;
    dormantByFactId?: string | null;
    dormantReason?: string | null;
  }): Possibility {
    if (input.from.length === 0) {
      throw new Error("a possibility must have at least one source fact");
    }
    // Resolve and verify every source Fact before declaring, so the graph
    // never holds a dangling hyperedge.
    const sources = this.resolveFactIds(input.taskId, input.from);
    if (sources.length === 0) {
      throw new Error("a possibility must have at least one source fact");
    }
    const at = now();
    const possibility: Possibility = {
      id: newId("pos"),
      taskId: input.taskId,
      description: input.description,
      creator: input.creator ?? "main-agent",
      owner: null,
      claimedAt: null,
      lastSeenAt: null,
      toFactId: null,
      toGoalId: null,
      path: input.path ?? "",
      createdAt: at,
      concludedAt: null,
      supersededAt: null,
      ...(input.dormantAt ? { dormantAt: input.dormantAt } : {}),
      ...(input.dormantByFactId ? { dormantByFactId: input.dormantByFactId } : {}),
      ...(input.dormantReason ? { dormantReason: input.dormantReason } : {}),
      seq: this.nextSeq(),
      ...(input.costProfile && Object.keys(input.costProfile).length > 0
        ? { costProfile: input.costProfile }
        : {}),
    };
    this.repos.possibilities.insert(possibility);
    this.repos.possibilities.addSources(possibility.id, sources, input.taskId);
    this.emit?.({ type: "possibility_added", possibility: { ...possibility, sources } });
    return possibility;
  }

  getPossibility(id: string): Possibility | undefined {
    return this.repos.possibilities.get(id);
  }

  listPossibilities(taskId: string): PossibilityWithSources[] {
    return this.repos.possibilities.listByTaskWithSources(taskId);
  }

  listUnclaimedPossibilities(taskId: string): Possibility[] {
    return this.repos.possibilities.listUnclaimed(taskId);
  }

  listOpenPossibilities(taskId: string): PossibilityWithSources[] {
    return listOpenPossibilities(this.listPossibilities(taskId));
  }

  countOpenPossibilities(taskId: string): number {
    return countOpenPossibilities(this.repos.possibilities.listByTask(taskId));
  }

  /**
   * Claim a Possibility for an agent. Returns false when another agent
   * claimed it first — the caller should move on to another Possibility.
   */
  claimPossibility(id: string, owner: string): boolean {
    return this.repos.possibilities.claim(id, owner, now());
  }

  releasePossibility(id: string): void {
    this.repos.possibilities.release(id);
  }

  /**
   * Retire an unconcluded Possibility (e.g. Supervisor terminated it as a
   * duplicate) so it cannot re-enter the `open` dispatch pool on the next round.
   */
  supersedePossibility(id: string): boolean {
    return this.repos.possibilities.supersede(id, now());
  }

  /** Soft-freeze an unconcluded Possibility into the dormant backup pool. */
  freezePossibility(id: string, byFactId: string | null, reason: string | null): boolean {
    return this.repos.possibilities.freeze?.(id, now(), byFactId, reason) ?? false;
  }

  /** Restore dormant Possibilities back into the active open dispatch pool. */
  unfreezePossibilities(
    taskId: string,
    options?: { ids?: readonly string[]; byFactId?: string },
  ): string[] {
    return this.repos.possibilities.unfreeze?.(taskId, options) ?? [];
  }

  /** List currently dormant Possibilities for a Task. */
  listDormantPossibilities(taskId: string): Possibility[] {
    return this.repos.possibilities.listDormant?.(taskId) ?? [];
  }

  touchPossibility(id: string): void {
    this.repos.possibilities.touch(id, now());
  }

  /**
   * Conclude a Possibility with the Fact(s) it produced.
   *
   * All target Facts must already exist — conclusion records causal edges, it
   * does not create Facts. `toFactId` stores the primary target while
   * `possibility_targets` preserves every Fact discovered in that exploration.
   */
  concludePossibility(input: {
    possibilityId: string;
    factId?: string;
    factIds?: string[];
    operations?: EdgeOperation[];
  }): Possibility {
    const targetIds = Array.from(
      new Set([...(input.factId ? [input.factId] : []), ...(input.factIds ?? [])]),
    ).filter(Boolean);
    if (targetIds.length === 0) {
      throw new Error("cannot conclude without at least one target fact");
    }

    const facts: Fact[] = [];
    for (const factId of targetIds) {
      const fact = this.repos.facts.get(factId);
      if (!fact) {
        throw new Error(`cannot conclude with fact ${factId}: it does not exist yet`);
      }
      facts.push(fact);
    }

    this.repos.possibilities.conclude(
      input.possibilityId,
      { factId: targetIds[0]!, factIds: targetIds },
      now(),
      input.operations,
    );
    const possibility = this.repos.possibilities.get(input.possibilityId) as Possibility;
    const sources = this.repos.possibilities.listSources(input.possibilityId);
    this.emit?.({
      type: "possibility_concluded",
      possibility: { ...possibility, sources, targets: targetIds },
      fact: facts[0]!,
      facts,
    });
    return possibility;
  }

  /** Attach or update structured operations on a Possibility edge. */
  setPossibilityOperations(possibilityId: string, operations: EdgeOperation[]): void {
    this.repos.possibilities.setOperations(possibilityId, operations);
  }

  /**
   * Link prerequisite Facts (`from`) to an existing target Fact (`toFactId`) via a
   * concluded `causal-link` Possibility edge, deduplicating sources already wired
   * to `toFactId`.
   */
  linkFactsCausal(input: {
    taskId: string;
    from: readonly string[];
    toFactId: string;
    path?: string;
    description?: string;
    creator?: string;
    operations?: EdgeOperation[];
  }): Possibility | undefined {
    const resolved = Array.from(new Set(this.resolveFactIds(input.taskId, [...input.from]))).filter(
      (id) => id !== input.toFactId,
    );
    if (resolved.length === 0) return undefined;

    const existingConcluding = this.repos.possibilities.listConcluding(input.toFactId);
    const coveredSources = new Set<string>();
    for (const possibility of existingConcluding) {
      for (const src of this.repos.possibilities.listSources(possibility.id)) {
        coveredSources.add(src);
      }
    }
    const freshSources = resolved.filter((src) => !coveredSources.has(src));
    if (freshSources.length === 0) return undefined;

    const edge = this.declarePossibility({
      taskId: input.taskId,
      description: input.description ?? `基于前置发现推导 (${input.path ?? "fact"})`,
      from: freshSources,
      path: input.path ?? "",
      creator: input.creator ?? "causal-link",
    });
    return this.concludePossibility({
      possibilityId: edge.id,
      factId: input.toFactId,
      ...(input.operations ? { operations: input.operations } : {}),
    });
  }

  // -------------------------------------------------------------------------
  // Logical Fact Retractions & Negative-State Branch Rollback
  // -------------------------------------------------------------------------

  listRetractedFactIds(taskId: string): string[] {
    return this.repos.facts.listRetractedIds(taskId);
  }

  listRetractions(taskId: string): FactRetraction[] {
    return this.repos.facts.listRetractions(taskId);
  }

  listActiveFacts(taskId: string): Fact[] {
    const retracted = new Set(this.repos.facts.listRetractedIds(taskId));
    const all = this.repos.facts.listByTask(taskId);
    return retracted.size === 0 ? all : all.filter((f) => !retracted.has(f.id));
  }

  retractFacts(input: {
    taskId: string;
    factIds: readonly string[];
    retractedByPossibilityId?: string | null;
    reason: string;
    containerEpoch?: number | null;
  }): FactRetraction[] {
    const uniqueIds = Array.from(new Set(input.factIds.filter(Boolean)));
    if (uniqueIds.length === 0) return [];
    const at = now();
    const entries: FactRetraction[] = [];
    for (const factId of uniqueIds) {
      const fact = this.repos.facts.get(factId);
      if (!fact || fact.taskId !== input.taskId) continue;
      if (isReservedFactPath(fact.path) || fact.path.startsWith("validation/")) continue;
      entries.push({
        factId,
        taskId: input.taskId,
        retractedByPossibilityId: input.retractedByPossibilityId ?? null,
        reason: input.reason,
        containerEpoch: input.containerEpoch ?? null,
        createdAt: at,
      });
    }
    if (entries.length > 0) {
      this.repos.facts.retract(entries);
      this.emit?.({
        type: "facts_retracted",
        taskId: input.taskId,
        factIds: entries.map((e) => e.factId),
        reason: input.reason,
      });
    }
    return entries;
  }

  /**
   * Roll back cognitive state from a negative/polluting Possibility edge:
   *  1. Retract downstream Facts produced along or causally after `badPossibilityId`
   *     (plus optional concurrent `negative/*` Facts produced after a destructive edge's seq).
   *  2. Retire unconcluded child Possibilities whose sources were retracted.
   *  3. Move the active Branch head back to `targetHeadFactId` (or the parent source Fact)
   *     and append an auditable `reflog` entry.
   */
  rollbackNegativeBranch(input: {
    taskId: string;
    badPossibilityId: string;
    reason: string;
    branchId?: string;
    targetHeadFactId?: string | null;
    containerEpoch?: number | null;
    retractPollutedNegativesAfterSeq?: boolean;
    /** When false, keep `badPossibilityId`'s own non-negative target Fact and only retract negative fallout. */
    includeTargetAndDescendants?: boolean;
  }): {
    retractedFactIds: string[];
    supersededPossibilityIds: string[];
    branchId: string;
    newHeadFactId: string | null;
  } {
    const allPoss = this.repos.possibilities.listByTaskWithSources(input.taskId);
    const allFacts = this.repos.facts.listByTask(input.taskId);
    const factById = new Map(allFacts.map((f) => [f.id, f]));
    const possById = new Map(allPoss.map((p) => [p.id, p]));
    const badPoss = possById.get(input.badPossibilityId);

    const toRetract = new Set<string>();
    if (input.includeTargetAndDescendants !== false) {
      const seedFactIds = badPoss
        ? Array.from(
            new Set([...(badPoss.toFactId ? [badPoss.toFactId] : []), ...(badPoss.targets ?? [])]),
          )
        : [];
      for (const fid of seedFactIds) {
        toRetract.add(fid);
      }

      // Walk causal descendants via Possibility edges whose sources are retracted.
      let changed = true;
      while (changed) {
        changed = false;
        for (const p of allPoss) {
          if (p.sources.length === 0) continue;
          if (!p.sources.some((src) => toRetract.has(src))) continue;
          const targets = Array.from(
            new Set([...(p.toFactId ? [p.toFactId] : []), ...(p.targets ?? [])]),
          );
          for (const tfid of targets) {
            if (!toRetract.has(tfid)) {
              toRetract.add(tfid);
              changed = true;
            }
          }
        }
      }
    }

    // Optionally retract negative/* observations emitted after a destructive edge
    // in the same runtime window, since they often reflect a broken target.
    if (input.retractPollutedNegativesAfterSeq && badPoss) {
      const badTargetSeq = badPoss.toFactId ? (factById.get(badPoss.toFactId)?.seq ?? badPoss.seq) : badPoss.seq;
      const cutoffSeq = Math.min(badPoss.seq, badTargetSeq);
      for (const fact of allFacts) {
        if (fact.seq >= cutoffSeq && fact.path.startsWith("negative/")) {
          toRetract.add(fact.id);
        }
      }
    }

    const retracted = this.retractFacts({
      taskId: input.taskId,
      factIds: Array.from(toRetract),
      retractedByPossibilityId: input.badPossibilityId,
      reason: input.reason,
      ...(input.containerEpoch !== undefined ? { containerEpoch: input.containerEpoch } : {}),
    });
    const retractedSet = new Set(retracted.map((r) => r.factId));

    const supersededPossibilityIds: string[] = [];
    for (const p of allPoss) {
      if (p.toFactId || p.toGoalId || p.supersededAt) continue;
      if (p.id === input.badPossibilityId || p.sources.some((src) => retractedSet.has(src))) {
        if (this.supersedePossibility(p.id)) {
          supersededPossibilityIds.push(p.id);
        }
      }
    }

    let safeParentFactId: string | null =
      input.targetHeadFactId !== undefined ? input.targetHeadFactId : null;
    if (safeParentFactId === null && badPoss) {
      const parentCandidate = badPoss.sources.find((src) => !retractedSet.has(src));
      safeParentFactId = parentCandidate ?? null;
    }
    if (safeParentFactId === null) {
      const latestActive = [...allFacts]
        .reverse()
        .find((f) => !retractedSet.has(f.id) && !f.path.startsWith("__") && !f.path.startsWith("negative/"));
      safeParentFactId = latestActive?.id ?? factById.keys().next().value ?? null;
    }

    const branches = this.repos.branches.listByTask(input.taskId);
    const headRef = this.repos.refs.get(input.taskId, "HEAD");
    let targetBranch =
      (input.branchId ? branches.find((b) => b.id === input.branchId) : undefined) ??
      (headRef ? branches.find((b) => b.id === headRef.branchId) : undefined) ??
      branches.find((b) => b.name === "main") ??
      branches[0];
    if (!targetBranch) {
      targetBranch = this.createBranch({
        taskId: input.taskId,
        name: "main",
        headFactId: safeParentFactId,
      });
    } else {
      this.moveBranchHead(targetBranch.id, safeParentFactId);
    }

    this.moveRef({
      taskId: input.taskId,
      name: "HEAD",
      branchId: targetBranch.id,
      reason: input.reason,
    });

    return {
      retractedFactIds: retracted.map((r) => r.factId),
      supersededPossibilityIds,
      branchId: targetBranch.id,
      newHeadFactId: safeParentFactId,
    };
  }

  // -------------------------------------------------------------------------
  // Branches / Refs
  // -------------------------------------------------------------------------

  createBranch(input: { taskId: string; name: string; headFactId?: string | null }): Branch {
    const at = now();
    const branch: Branch = {
      id: newId("branch"),
      taskId: input.taskId,
      name: input.name,
      headFactId: input.headFactId ?? null,
      state: "active",
      createdAt: at,
      updatedAt: at,
    };
    this.repos.branches.insert(branch);
    return branch;
  }

  listBranches(taskId: string): Branch[] {
    return this.repos.branches.listByTask(taskId);
  }

  /** Advance a branch's frontier. */
  moveBranchHead(branchId: string, headFactId: string | null): void {
    this.repos.branches.updateHead(branchId, headFactId, now());
  }

  setBranchState(branchId: string, state: Branch["state"]): void {
    this.repos.branches.updateState(branchId, state, now());
  }

  getRef(taskId: string, name: string): Ref | undefined {
    return this.repos.refs.get(taskId, name);
  }

  listRefs(taskId: string): Ref[] {
    return this.repos.refs.listByTask(taskId);
  }

  /**
   * Move a ref to another branch and record the move in the reflog.
   *
   * The reflog is what makes "which line was dropped, and why" auditable
   * long after the fact.
   */
  moveRef(input: { taskId: string; name: string; branchId: string; reason: string }): Ref {
    const at = now();
    const previous = this.repos.refs.get(input.taskId, input.name);
    this.repos.refs.set(input.taskId, input.name, input.branchId, at);
    this.repos.refs.appendReflog({
      taskId: input.taskId,
      refName: input.name,
      fromBranch: previous?.branchId ?? null,
      toBranch: input.branchId,
      reason: input.reason,
      at,
    });
    const ref = this.repos.refs.get(input.taskId, input.name) as Ref;
    this.emit?.({ type: "ref_moved", ref, reason: input.reason });
    return ref;
  }

  listReflog(taskId: string) {
    return this.repos.refs.listReflog(taskId);
  }

  // -------------------------------------------------------------------------
  // Seen facts (context delta, spec §5.2)
  // -------------------------------------------------------------------------

  markSeen(agentKey: string, factIds: string[]): void {
    this.repos.seen.markSeen(agentKey, factIds, now());
  }

  listSeen(agentKey: string): string[] {
    return this.repos.seen.listSeen(agentKey);
  }

  // -------------------------------------------------------------------------
  // Graph snapshot
  // -------------------------------------------------------------------------

  /** Full snapshot for the frontend (spec §8.2). */
  getGraph(taskId: string): TaskGraph {
    const task = this.repos.tasks.get(taskId);
    if (!task) throw new Error(`task ${taskId} does not exist`);
    return {
      facts: this.repos.facts.listByTask(taskId),
      possibilities: this.repos.possibilities.listByTaskWithSources(taskId),
      assets: this.repos.assets.listForTask(task.projectId, taskId),
      branches: this.repos.branches.listByTask(taskId),
      refs: this.repos.refs.listByTask(taskId),
      goals: this.repos.goals.listByTask(taskId),
    };
  }

  /** Path used to record a checker judgment. */
  static validationPath(goalId: string): string {
    return validationPath(goalId);
  }
}

/** Structural type of the event emitter, kept local to avoid a circular import. */
export type GraphEventLike =
  | { type: "fact_added"; fact: Fact }
  | { type: "possibility_added"; possibility: Possibility & { sources?: string[] } }
  | {
      type: "possibility_concluded";
      possibility: Possibility & { sources?: string[]; targets?: string[] };
      fact: Fact;
      facts?: Fact[];
    }
  | { type: "ref_moved"; ref: Ref; reason: string }
  | { type: "facts_retracted"; taskId: string; factIds: string[]; reason: string }
  | { type: "goal_added"; goal: Goal }
  | { type: "goal_satisfied"; goal: Goal; fact: Fact }
  | { type: "asset_updated"; asset: Asset }
  | { type: "task_status"; status: TaskStatus; taskId?: string };

/**
 * Resolve references against a set of full ids.
 *
 * A reference may be a full id or any unambiguous prefix of one. An
 * ambiguous prefix is an error rather than a guess — silently picking one of
 * two candidates would attach a causal edge to the wrong Fact.
 */
export function resolveReferences(knownIds: string[], references: string[]): string[] {
  const resolved: string[] = [];

  for (const reference of references) {
    const trimmed = reference.trim();
    if (!trimmed) continue;

    if (knownIds.includes(trimmed)) {
      resolved.push(trimmed);
      continue;
    }

    const matches = knownIds.filter((id) => id.startsWith(trimmed));
    if (matches.length === 1 && matches[0]) {
      resolved.push(matches[0]);
      continue;
    }
    if (matches.length > 1) {
      throw new Error(`fact reference "${trimmed}" is ambiguous (${matches.length} matches)`);
    }
    throw new Error(`source fact ${trimmed} does not exist`);
  }
  return resolved;
}

function mergeProjectSettings(existing: ProjectSettings, patch: ProjectSettings): ProjectSettings {
  const normExisting = normalizeLegacyProjectBudgets(existing);
  const normPatch = normalizeLegacyProjectBudgets(patch);
  const next: ProjectSettings = { ...normExisting, ...normPatch };
  for (const field of [
    "softTimeBudgetMinutes",
    "hardTimeBudgetMinutes",
    "softCostBudgetUsd",
    "hardCostBudgetUsd",
    "softTokenBudgetM",
    "hardTokenBudgetM",
    "possibilitySelectionMode",
    "autoHintAfterMinutes",
    "autoHintAfterRounds",
    "autoHintAfterTokensM",
  ] as const) {
    if (field in normPatch && (normPatch[field] === null || normPatch[field] === undefined)) {
      delete next[field];
    }
  }
  if (patch.platform === undefined) {
    return next;
  }

  const kind = patch.platform.kind?.trim() ?? "";
  if (!kind || kind === "none") {
    delete next.platform;
    return next;
  }

  const prev = existing.platform;
  const sameKind = prev?.kind === kind;
  const token = patch.platform.token?.trim() || (sameKind ? prev?.token : undefined);
  const teamId =
    patch.platform.teamId !== undefined
      ? patch.platform.teamId.trim() || undefined
      : sameKind
        ? prev?.teamId
        : undefined;
  const lastSyncedAt = patch.platform.lastSyncedAt ?? (sameKind ? prev?.lastSyncedAt : undefined);
  const maxContainers =
    "maxContainers" in patch.platform
      ? typeof patch.platform.maxContainers === "number" &&
        Number.isFinite(patch.platform.maxContainers) &&
        patch.platform.maxContainers >= 1
        ? Math.floor(patch.platform.maxContainers)
        : undefined
      : sameKind
        ? prev?.maxContainers
        : undefined;

  next.platform = {
    kind,
    baseUrl: patch.platform.baseUrl?.trim() ?? "",
    ...(token ? { token } : {}),
    ...(teamId ? { teamId } : {}),
    ...(maxContainers !== undefined ? { maxContainers } : {}),
    ...(lastSyncedAt ? { lastSyncedAt } : {}),
  };
  return next;
}
