import { GraphService } from "../graph/graph-service.ts";
import { ProgressLog } from "../agent/progress-log.ts";
import { now } from "../ids.ts";
import type { WorkspaceManager } from "../orchestrator/workspace.ts";
import type { Repositories } from "../repositories/interfaces.ts";
import type { Asset, Fact, Project, Task } from "../types.ts";
import type {
  InputPlugin,
  PlatformContainerPlugin,
  PlatformProvider,
  PluginRegistry,
} from "./types.ts";

export interface PlatformSyncSummary {
  fetched: number;
  created: number;
  existing: number;
  assetsAdded: number;
  factsAdded: number;
  /** Existing Tasks whose Goal set was corrected during this sync. */
  goalsReconciled: number;
  taskIds: string[];
}

export interface ContainerRecordSummary {
  assetsAdded: number;
  factsAdded: number;
  restarted: boolean;
  previousAddresses: string[];
  containerEpoch?: number;
  archivedProgressPath?: string;
}

export interface RecordContainerAddressOptions {
  workspaces?: WorkspaceManager;
  /** When true, emit an anchored Fact noting container restart when epoch increments. */
  recordResetFact?: boolean;
  /** Optional hook invoked when a new container Fact is written. */
  onFact?: (fact: Fact) => void;
}

const projectSyncLocks = new WeakMap<object, Map<string, Promise<unknown>>>();

async function withProjectSyncLock<T>(
  repos: object,
  projectId: string,
  fn: () => Promise<T>,
): Promise<T> {
  let perRepo = projectSyncLocks.get(repos);
  if (!perRepo) {
    perRepo = new Map();
    projectSyncLocks.set(repos, perRepo);
  }
  const previous = perRepo.get(projectId) ?? Promise.resolve();
  const current = previous.catch(() => undefined).then(fn);
  perRepo.set(projectId, current);
  try {
    return await current;
  } finally {
    if (perRepo.get(projectId) === current) {
      perRepo.delete(projectId);
    }
  }
}

/**
 * Pull tasks, assets, and initial external facts from an InputPlugin into a project.
 *
 * Existing tasks matched by `externalId` within the target project are preserved
 * rather than duplicated, while newly discovered assets and facts are appended idempotently.
 */
export async function syncPlatformTasks(
  graph: GraphService,
  repos: Repositories,
  projectId: string,
  plugin: InputPlugin,
): Promise<PlatformSyncSummary> {
  return withProjectSyncLock(repos, projectId, async () => {
    const project = graph.getProject(projectId);
    if (!project) {
      throw new Error(`project ${projectId} does not exist`);
    }

    const specs = await plugin.fetchTasks();
    const existingTasks = graph.listTasks(projectId);
    const taskByExternalId = new Map<string, Task>();
    for (const task of existingTasks) {
      const extId = task.externalId?.trim();
      if (extId) {
        taskByExternalId.set(extId, task);
      }
    }

    let created = 0;
    let existing = 0;
    let assetsAdded = 0;
    let factsAdded = 0;
    let goalsReconciled = 0;
    const taskIds: string[] = [];

    for (const spec of specs) {
      const specExtId = spec.externalId?.trim() || null;
      let task = specExtId ? taskByExternalId.get(specExtId) : undefined;
      if (!task) {
        task = graph.createTask({
          projectId,
          title: spec.title,
          origin: spec.origin?.trim() || spec.title,
          externalId: specExtId,
          status: "pending",
          ...(spec.meta ? { meta: spec.meta } : {}),
          goals: spec.goals.map((goal) => ({
            description: goal.description,
            checkerKind: goal.checkerKind,
            checkerName: goal.checkerName ?? null,
            criteria: goal.criteria ?? "",
          })),
        });
        if (specExtId) {
          taskByExternalId.set(specExtId, task);
        }
        created += 1;
      } else {
        existing += 1;
        // Goals are reconciled rather than frozen: a challenge re-synced with a
        // different `flag_count` must gain the Goals it is actually judged by.
        // Without this, a Task created before a multi-flag challenge was split
        // into per-flag Goals keeps its unsealable lump Goal forever, so the
        // per-submission checker can never complete it.
        const reconciled = graph.reconcileTaskGoals(
          task.id,
          spec.goals.map((goal) => ({
            description: goal.description,
            checkerKind: goal.checkerKind,
            checkerName: goal.checkerName ?? null,
            criteria: goal.criteria ?? "",
          })),
        );
        if (reconciled.added > 0 || reconciled.removed > 0) {
          goalsReconciled += 1;
        }
        if (spec.meta) {
          const merged = {
            ...spec.meta,
            ...task.meta,
            ...(spec.meta.flagCount !== undefined ? { flagCount: spec.meta.flagCount } : {}),
            ...(task.meta?.requiresContainer !== undefined
              ? { requiresContainer: task.meta.requiresContainer }
              : {}),
          };
          task = graph.updateTaskMeta(task.id, merged);
        }
      }
      taskIds.push(task.id);

      const discovered = (await plugin.discoverAssets?.(spec)) ?? {
        assets: spec.assets,
        facts: [],
      };

      const assetIdByName = new Map<string, string>();
      for (const assetSpec of discovered.assets) {
        const existingAsset = repos.assets.findByName(
          projectId,
          assetSpec.kind,
          assetSpec.name,
          task.id,
        );
        if (existingAsset) {
          assetIdByName.set(assetSpec.name, existingAsset.id);
          if (assetSpec.meta) {
            graph.updateAsset(existingAsset.id, {
              meta: { ...existingAsset.meta, ...assetSpec.meta },
            });
          }
        } else {
          const createdAsset = graph.createAsset({
            projectId,
            taskId: task.id,
            kind: assetSpec.kind,
            name: assetSpec.name,
            ...(assetSpec.meta ? { meta: assetSpec.meta } : {}),
          });
          assetIdByName.set(assetSpec.name, createdAsset.id);
          assetsAdded += 1;
        }
      }

      for (const factSpec of discovered.facts) {
        // A platform may report a Task without describing it. Such a Fact
        // carries no information and would fail the graph's non-empty content
        // invariant, so it is dropped instead of aborting the whole sync.
        const content = factSpec.content?.trim();
        if (!content) continue;
        const linkedAssetId = factSpec.asset ? (assetIdByName.get(factSpec.asset) ?? null) : null;
        const added = await graph.addAnchoredFactAsync({
          taskId: task.id,
          content,
          path: factSpec.path,
          ...(linkedAssetId ? { assetId: linkedAssetId } : {}),
          origin: factSpec.origin ?? "external",
          edgeDescription: "同步平台题目信息",
          edgeCreator: "sync",
        });
        if (added) factsAdded += 1;
      }
    }

    return {
      fetched: specs.length,
      created,
      existing,
      assetsAdded,
      factsAdded,
      goalsReconciled,
      taskIds,
    };
  });
}

function sameAddressSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const setA = new Set(a);
  return b.every((item) => setA.has(item));
}

/**
 * Record live container addresses returned by a platform into Task-owned Assets
 * and the Task's Fact graph, retiring stale container assets and rotating
 * `progress.log` when a container instance restarts or swaps addresses.
 */
export function recordContainerAddresses(
  graph: GraphService,
  repos: Repositories,
  task: Task,
  addresses: string[],
  options?: RecordContainerAddressOptions,
): ContainerRecordSummary {
  let assetsAdded = 0;
  let factsAdded = 0;
  const code = task.externalId;
  const path = code ? `recon/${code}` : "recon/container";

  const seenAddresses = new Set<string>();
  const cleanAddresses: string[] = [];
  for (const address of addresses) {
    const clean = address.trim();
    if (!clean || seenAddresses.has(clean)) continue;
    seenAddresses.add(clean);
    cleanAddresses.push(clean);
  }

  const taskHostAssets = repos.assets.listByTask(task.id).filter((asset) => asset.kind === "host");
  const isContainerAsset = (asset: Asset): boolean =>
    typeof asset.meta["container_status"] === "string" ||
    Boolean(code && asset.meta["unique_code"] === code);
  const priorContainerAssets = taskHostAssets.filter(isContainerAsset);
  const priorAvailable = priorContainerAssets.filter(
    (asset) => asset.meta["container_status"] === "available",
  );
  const priorStopped = priorContainerAssets.filter(
    (asset) => asset.meta["container_status"] === "stopped",
  );

  const priorAvailableNames = priorAvailable.map((asset) => asset.name);
  const priorStoppedNames = priorStopped.map((asset) => asset.name);
  const switchedWhileActive =
    priorAvailableNames.length > 0 &&
    cleanAddresses.length > 0 &&
    !sameAddressSet(priorAvailableNames, cleanAddresses);
  const restartedFromStopped =
    priorAvailableNames.length === 0 && priorStoppedNames.length > 0 && cleanAddresses.length > 0;
  const restarted = switchedWhileActive || restartedFromStopped;
  const previousAddresses = switchedWhileActive
    ? priorAvailableNames
    : restartedFromStopped
      ? priorStoppedNames
      : [];

  // Retire previously `available` container assets no longer returned by the platform.
  for (const stale of priorAvailable) {
    if (!seenAddresses.has(stale.name)) {
      graph.updateAsset(stale.id, {
        state: "unknown",
        meta: { ...stale.meta, container_status: "stopped" },
      });
    }
  }

  for (const clean of cleanAddresses) {
    const existing = taskHostAssets.find((asset) => asset.name === clean);
    let primaryAsset;
    if (existing) {
      primaryAsset = graph.updateAsset(existing.id, {
        state: "alive",
        meta: {
          ...existing.meta,
          ...(code ? { unique_code: code } : {}),
          container_status: "available",
        },
      });
    } else {
      assetsAdded += 1;
      primaryAsset = graph.createAsset({
        projectId: task.projectId,
        taskId: task.id,
        kind: "host",
        name: clean,
        state: "alive",
        meta: {
          ...(code ? { unique_code: code } : {}),
          container_status: "available",
        },
      });
    }

    if (!primaryAsset) continue;

    const added = graph.addAnchoredFact({
      taskId: task.id,
      content: `靶场容器已就绪，入口地址 ${clean}`,
      path,
      assetId: primaryAsset.id,
      origin: "external",
      edgeDescription: "靶场容器就绪",
      edgeCreator: "sync",
    });
    if (added) {
      factsAdded += 1;
      options?.onFact?.(added);
    }
  }

  let containerEpoch = task.meta?.containerEpoch;
  let archivedProgressPath: string | undefined;

  if (cleanAddresses.length > 0) {
    const currentTask = graph.getTask(task.id) ?? task;
    const baseEpoch = currentTask.meta?.containerEpoch ?? 1;
    const nextEpoch = restarted ? baseEpoch + 1 : baseEpoch;
    containerEpoch = nextEpoch;

    if (restarted || currentTask.meta?.containerEpoch === undefined) {
      graph.updateTaskMeta(task.id, {
        containerEpoch: nextEpoch,
        lastContainerAddresses: cleanAddresses,
        ...(restarted ? { containerRestartedAt: now() } : {}),
      });
    }

    if (restarted) {
      // Retire stale unclaimed coordinate-bound Possibilities from the dead container
      // instance (e.g. dynamic 172.x service IPs or ephemeral /tmp relay paths) so
      // the Planner does not keep dispatching dead coordinates in the new epoch.
      const prevAddrTokens = previousAddresses
        .map((addr) => addr.split(":")[0]?.trim())
        .filter((host): host is string => Boolean(host));
      const stalePattern =
        /(?:\b172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+\b|\/tmp\/\S+|relay\d*\.(?:php|pl|py)|127\.0\.0\.1:\d{4,5})/;
      const staleControlPlanePattern =
        /(?:^|\/)(?:instance-restart|platform-control-plane|gateway-recovery)(?:\/|$)/i;
      const unclaimed = repos.possibilities.listUnclaimed(task.id);
      const keepIds = unclaimed
        .filter((p) => {
          if (staleControlPlanePattern.test(p.path)) return false;
          const text = `${p.path} ${p.description}`;
          if (stalePattern.test(text)) return false;
          if (prevAddrTokens.some((host) => text.includes(host))) return false;
          return true;
        })
        .map((p) => p.id);
      if (keepIds.length < unclaimed.length) {
        repos.possibilities.supersedeUnclaimed(task.id, keepIds, now());
      }

      // If any concluded Possibility in the outgoing epoch ran a destructive
      // operation, retract negative/* conclusions recorded during or after it
      // so the next epoch starts from a clean pre-pollution cognitive frontier.
      const existingRetracted = new Set(repos.facts.listRetractedIds(task.id));
      const allPoss = repos.possibilities.listByTaskWithSources(task.id);
      for (const p of allPoss) {
        if (!p.operations?.some((op) => op.sideEffect === "destructive")) continue;
        if (p.toFactId && existingRetracted.has(p.toFactId)) continue;
        const rollback = graph.rollbackNegativeBranch({
          taskId: task.id,
          badPossibilityId: p.id,
          reason: `容器进入第 ${nextEpoch} 实例，自动回退破坏性边 ${p.id.slice(0, 8)} 之后的污染负结论`,
          containerEpoch: baseEpoch,
          retractPollutedNegativesAfterSeq: true,
          includeTargetAndDescendants: false,
        });
        for (const fid of rollback.retractedFactIds) {
          existingRetracted.add(fid);
        }
      }

      if (options?.workspaces) {
        archivedProgressPath = new ProgressLog(
          options.workspaces.taskRoot(task.id),
        ).archiveForContainerReset({
          epoch: nextEpoch,
          previousAddresses,
          newAddresses: cleanAddresses,
        });
      }
      if (options?.recordResetFact) {
        const primary = cleanAddresses[0]!;
        const primaryAsset = repos.assets
          .listByTask(task.id)
          .find((asset) => asset.kind === "host" && asset.name === primary);
        const resetAdded = graph.addAnchoredFact({
          taskId: task.id,
          content:
            `靶场容器已重启进入第 ${nextEpoch} 个实例（新入口: ${cleanAddresses.join(", ")}` +
            `${previousAddresses.length > 0 ? `；原入口 ${previousAddresses.join(", ")} 已失效` : ""}）。` +
            "此前动态内网 IP、内存中临时 webshell 与动态生成 flag 可能已变更，需在新实例通过单脚本快速复验既有利用链与刷新环境坐标；静态代码逻辑与已证伪向量保持有效，勿从零重扫基础端口与目录。",
          path,
          ...(primaryAsset ? { assetId: primaryAsset.id } : {}),
          origin: "external",
          edgeDescription: "容器实例变更重置",
          edgeCreator: "sync",
        });
        if (resetAdded) {
          factsAdded += 1;
          options?.onFact?.(resetAdded);
        }
      }
    }
  }

  return {
    assetsAdded,
    factsAdded,
    restarted,
    previousAddresses,
    ...(containerEpoch !== undefined ? { containerEpoch } : {}),
    ...(archivedProgressPath ? { archivedProgressPath } : {}),
  };
}

export interface ResolvedPlatform {
  provider: PlatformProvider;
  plugin: PlatformContainerPlugin | null;
}

/**
 * Resolve the configured platform provider and authenticated plugin instance
 * for a Project, if any.
 */
export function resolveProjectPlatform(
  project: Project,
  plugins?: PluginRegistry,
): ResolvedPlatform | null {
  if (!plugins) return null;
  const saved = project.settings.platform;
  if (!saved?.kind) return null;
  const provider = plugins.providers.get(saved.kind);
  if (!provider) return null;
  const plugin =
    saved.baseUrl && saved.token
      ? provider.createPlugin({
          baseUrl: saved.baseUrl,
          token: saved.token,
          ...(saved.teamId ? { teamId: saved.teamId } : {}),
        })
      : null;
  return { provider, plugin };
}

/**
 * Resolve the platform provider and plugin associated with a Task,
 * checking its Project configuration first and falling back to checker names.
 */
export function resolveTaskPlatform(
  task: Task,
  graph: GraphService,
  plugins?: PluginRegistry,
): ResolvedPlatform | null {
  if (!plugins) return null;

  const project = graph.getProject(task.projectId);
  if (project) {
    const resolved = resolveProjectPlatform(project, plugins);
    if (resolved) return resolved;
  }

  if (!task.externalId) return null;
  const goals = graph.listGoals(task.id);
  const checkerNames = new Set(
    goals.map((goal) => goal.checkerName).filter((name): name is string => Boolean(name)),
  );
  for (const provider of plugins.providers.values()) {
    if (provider.checkerName && checkerNames.has(provider.checkerName)) {
      const envPlugin = plugins.inputs.get(provider.kind) as PlatformContainerPlugin | undefined;
      return { provider, plugin: envPlugin ?? null };
    }
  }
  return null;
}

/**
 * Ensure a remote challenge container is started and its addresses are recorded
 * as alive host assets and external facts before task execution.
 */
export async function prepareTaskContainer(
  graph: GraphService,
  repos: Repositories,
  task: Task,
  plugins?: PluginRegistry,
  workspaces?: WorkspaceManager,
): Promise<{ started: boolean; addresses: string[]; containerStatus?: string }> {
  if (!task.externalId) {
    return { started: false, addresses: [] };
  }
  const resolved = resolveTaskPlatform(task, graph, plugins);
  const plugin = resolved?.plugin;
  if (!resolved?.provider.supportsContainer || !plugin) {
    return { started: false, addresses: [] };
  }

  const recordOptions: RecordContainerAddressOptions = {
    ...(workspaces ? { workspaces } : {}),
    recordResetFact: true,
  };
  if (plugin.getChallengeStatus) {
    try {
      const existing = await plugin.getChallengeStatus(task.externalId);
      if (existing.containerStatus === "available" && existing.addresses?.length) {
        recordContainerAddresses(graph, repos, task, existing.addresses, recordOptions);
        return {
          started: false,
          addresses: existing.addresses,
          containerStatus: existing.containerStatus,
        };
      }
    } catch {
      // Fall through to explicit startContainer call.
    }
  }

  if (!plugin.startContainer) {
    return { started: false, addresses: [] };
  }
  try {
    const res = await plugin.startContainer(task.externalId);
    if (res.addresses.length > 0) {
      recordContainerAddresses(graph, repos, task, res.addresses, recordOptions);
    }
    return {
      started: true,
      addresses: res.addresses,
      containerStatus: res.status ?? (res.addresses.length > 0 ? "available" : "pending"),
    };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    const skipStatusProbe =
      isPlatformRunFinishedError(error) ||
      /max\s+(?:active\s+)?(?:challenge\s+)?(?:instances|containers?)\s+reached/i.test(msg);
    if (plugin.getChallengeStatus && !skipStatusProbe) {
      try {
        const current = await plugin.getChallengeStatus(task.externalId);
        if (current.containerStatus === "available" && current.addresses?.length) {
          recordContainerAddresses(graph, repos, task, current.addresses, recordOptions);
          return {
            started: true,
            addresses: current.addresses,
            containerStatus: current.containerStatus,
          };
        }
      } catch {
        // Ignore probe failure and rethrow the original startContainer error.
      }
    }
    throw error;
  }
}

/**
 * Detect upstream platform errors indicating that the benchmark run/task has already ended
 * (so previously opened containers no longer exist on the remote platform).
 */
export function isPlatformRunFinishedError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /\b(already\s+finished|already\s+ended|task_finished|run\s+finished)\b|任务已结束|运行任务已结束/i.test(
    message,
  );
}

/**
 * Mark host assets linked to `task.externalId` as `container_status = "stopped"`
 * so cached overviews no longer report closed containers as available.
 */
export function markContainerAssetsStopped(graph: GraphService, task: Task): number {
  const code = task.externalId;
  let updated = 0;
  for (const asset of graph.listTaskAssets(task.id)) {
    const isOwnedContainer =
      asset.taskId === task.id && typeof asset.meta["container_status"] === "string";
    const matchesCode = Boolean(code && asset.meta["unique_code"] === code);
    if ((isOwnedContainer || matchesCode) && (asset.meta["container_status"] !== "stopped" || asset.state === "alive")) {
      graph.updateAsset(asset.id, {
        ...(asset.state === "alive" ? { state: "unknown" } : {}),
        meta: { ...asset.meta, container_status: "stopped" },
      });
      updated += 1;
    }
  }
  return updated;
}

const inFlightContainerCloses = new WeakMap<GraphService, Map<string, Promise<boolean>>>();

/**
 * Transient failures of the platform close call (504/gateway timeouts, socket
 * resets, rate limits). These MUST be retried: a single swallowed 504 leaves the
 * challenge instance alive on the platform while the Task is already terminal,
 * permanently burning one of the (usually 3) active-container slots and
 * deadlocking the whole remote scheduler.
 */
function isRetryableCloseError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  const status = (error as { status?: unknown })?.status;
  if (typeof status === "number" && (status === 429 || status === 502 || status === 503 || status === 504)) {
    return true;
  }
  return /\b(?:429|500|502|503|504)\b|timeout|timed out|超时|socket hang up|ECONNRESET|ETIMEDOUT|EAI_AGAIN|fetch failed|gateway|resource_unavailable|rate\s*limit/i.test(
    message,
  );
}

const CLOSE_RETRY_DELAYS_MS = [0, 1_000, 3_000, 8_000];

async function closeWithRetry(
  close: () => Promise<{ closed: boolean }>,
): Promise<{ closed: boolean; lastError?: unknown }> {
  let lastError: unknown;
  for (const delayMs of CLOSE_RETRY_DELAYS_MS) {
    if (delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
    try {
      return { closed: (await close()).closed };
    } catch (error) {
      if (isPlatformRunFinishedError(error)) {
        // The platform already considers the run over — the slot is free.
        return { closed: true };
      }
      lastError = error;
      if (!isRetryableCloseError(error)) break;
    }
  }
  return { closed: false, ...(lastError ? { lastError } : {}) };
}

/**
 * Remember that `task`'s remote container is still alive on the platform so a
 * later reconciliation pass can close it once the platform API recovers.
 */
function markContainerOrphaned(graph: GraphService, task: Task, reason: string): void {
  const assets = graph.listTaskAssets(task.id).filter(
    (asset) =>
      asset.taskId === task.id &&
      (asset.meta["container_status"] === "available" ||
        asset.meta["unique_code"] === task.externalId),
  );
  for (const asset of assets) {
    graph.updateAsset(asset.id, {
      meta: {
        ...asset.meta,
        container_close_pending: true,
        container_close_reason: reason.slice(0, 200),
      },
    });
  }
}

/**
 * Attempt to close the remote container associated with a finished/completed Task
 * so platform container quota is released for subsequent queued tasks.
 *
 * When `options.force` is true (e.g. Task marked `finished`), skip status
 * pre-checks and unconditionally invoke `plugin.closeContainer`.
 */
export async function closeTaskContainerIfActive(
  graph: GraphService,
  task: Task,
  plugins?: PluginRegistry,
  options?: { force?: boolean },
): Promise<boolean> {
  if (!task.externalId) return false;
  let byTask = inFlightContainerCloses.get(graph);
  if (!byTask) {
    byTask = new Map();
    inFlightContainerCloses.set(graph, byTask);
  }
  const existing = byTask.get(task.id);
  if (existing) {
    return existing;
  }

  const run = (async (): Promise<boolean> => {
    const resolved = resolveTaskPlatform(task, graph, plugins);
    const plugin = resolved?.plugin;
    if (!resolved?.provider.supportsContainer || !plugin?.closeContainer) {
      if (options?.force) {
        markContainerAssetsStopped(graph, task);
      }
      return false;
    }

    if (!options?.force && plugin.getChallengeStatus) {
      try {
        const status = await plugin.getChallengeStatus(task.externalId!);
        if (status.containerStatus === "stopped" || status.containerStatus === "none") {
          markContainerAssetsStopped(graph, task);
          return false;
        }
      } catch {
        // Proceed to close attempt.
      }
    }

    const outcome = await closeWithRetry(() => plugin.closeContainer!(task.externalId!));
    if (outcome.closed) {
      markContainerAssetsStopped(graph, task);
      return true;
    }
    // Could not confirm the platform released the instance: flag the asset so a
    // later reconciliation pass closes it instead of leaking the quota slot.
    markContainerOrphaned(
      graph,
      task,
      outcome.lastError instanceof Error ? outcome.lastError.message : String(outcome.lastError ?? "unknown"),
    );
    if (options?.force) {
      // The task is terminal regardless; do not keep claiming a close we failed.
      return false;
    }
    throw outcome.lastError instanceof Error
      ? outcome.lastError
      : new Error(`关闭远程容器失败: ${String(outcome.lastError ?? "unknown")}`);
  })().finally(() => {
    if (byTask.get(task.id) === run) {
      byTask.delete(task.id);
    }
  });

  byTask.set(task.id, run);
  return run;
}
