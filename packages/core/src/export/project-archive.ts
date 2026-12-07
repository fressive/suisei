import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve, sep } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { SCHEMA_VERSION } from "../db/schema.ts";
import { parseEdgeOperations } from "../graph/edge-operations.ts";
import { parsePossibilityCostProfile } from "../graph/possibility-cost.ts";
import type { GraphService } from "../graph/graph-service.ts";
import { computeFactId, newId, now, verifyFactId } from "../ids.ts";
import { normalizeLegacyProjectBudgets } from "../settings.ts";
import type { WorkspaceManager } from "../orchestrator/workspace.ts";
import type { Repositories } from "../repositories/interfaces.ts";
import type {
  AgentRunRecord,
  AgentRunStatus,
  Asset,
  AssetKind,
  AssetState,
  Branch,
  CheckerKind,
  ExportedPossibility,
  ExportedSeenFact,
  ExportedTaskData,
  ExportProjectOptions,
  Fact,
  FactOrigin,
  Goal,
  ImportConflictStrategy,
  ImportProjectOptions,
  ImportProjectResult,
  Project,
  ProjectExportBundle,
  ProjectExportFormat,
  ProjectExportVersion,
  ProjectSettings,
  Ref,
  ReflogEntry,
  Task,
  TaskStatus,
} from "../types.ts";

export const PROJECT_EXPORT_FORMAT: ProjectExportFormat = "suisei-project-export";
export const PROJECT_EXPORT_VERSION: ProjectExportVersion = 1;

const MAX_BUNDLE_UNCOMPRESSED_BYTES = 512 * 1024 * 1024;
const SAFE_ID_PATTERN = /^[A-Za-z0-9_.-]+$/;
const VALID_TASK_STATUSES = new Set<TaskStatus>([
  "pending",
  "active",
  "running",
  "stopped",
  "completed",
  "finished",
]);
const VALID_CHECKER_KINDS = new Set<CheckerKind>(["programmatic", "llm", "manual"]);
const VALID_FACT_ORIGINS = new Set<FactOrigin>(["agent", "external", "system"]);
const VALID_ASSET_KINDS = new Set<AssetKind>(["host", "domain", "url", "service", "credential"]);
const VALID_ASSET_STATES = new Set<AssetState>(["unknown", "alive", "suspicious", "compromised"]);
const VALID_BRANCH_STATES = new Set<Branch["state"]>(["active", "abandoned", "done"]);
const VALID_AGENT_KINDS = new Set<AgentRunRecord["kind"]>([
  "planner",
  "subagent",
  "judge",
  "supervisor",
  "summarizer",
  "reporter",
  "manual",
  "recover",
]);
const VALID_AGENT_STATUSES = new Set<AgentRunStatus>(["running", "completed", "failed", "timeout"]);

export class ProjectImportValidationError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ProjectImportValidationError";
  }
}

export class ProjectImportConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProjectImportConflictError";
  }
}

/** Build portable `.suisei.json` or `.suisei.json.gz` download filenames. */
export function buildProjectExportFilename(
  projectTitle: string,
  format: "json" | "gzip",
  atIso: string = now(),
): { filename: string; asciiFallback: string } {
  const stamp = atIso
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "Z")
    .replace("T", "-");
  const noControl = Array.from(projectTitle.trim(), (ch) =>
    ch.charCodeAt(0) < 32 ? "-" : ch,
  ).join("");
  const cleanTitle = noControl
    .replace(/[\\/:*?"<>|]+/g, "-")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 64);
  const ext = format === "gzip" ? "suisei.json.gz" : "suisei.json";
  const baseName = cleanTitle || "suisei-project";
  const asciiBase =
    baseName
      .replace(/[^\x20-\x7e]/g, "")
      .replace(/[^A-Za-z0-9._-]+/g, "-")
      .replace(/^-|-$/g, "") || "suisei-project";
  return {
    filename: `${baseName}-${stamp}.${ext}`,
    asciiFallback: `${asciiBase}-${stamp}.${ext}`,
  };
}

/** Export a project's full graph, tasks, assets, runs, and progress logs as a portable bundle. */
export function exportProjectBundle(input: {
  projectId: string;
  repos: Repositories;
  workspaces?: WorkspaceManager;
  options?: ExportProjectOptions;
  schemaVersion?: number;
  exportedAt?: string;
}): ProjectExportBundle {
  const { projectId, repos, workspaces } = input;
  const project = repos.projects.get(projectId);
  if (!project) {
    throw new Error(`project ${projectId} does not exist`);
  }

  const includeAgentRuns = input.options?.includeAgentRuns !== false;
  const includeSecrets = input.options?.includeSecrets === true;
  const includeProgressLogs = input.options?.includeProgressLogs !== false;
  const exportedAt = input.exportedAt ?? now();

  const exportedProject: Project = {
    ...project,
    settings: prepareProjectSettingsForExport(project.settings, includeSecrets),
  };

  const assets = repos.assets.listAllByProject(projectId);
  const projectTasks = repos.tasks.listByProject(projectId);

  const tasks: ExportedTaskData[] = projectTasks.map((task) => {
    const goals = repos.goals.listByTask(task.id);
    const facts = repos.facts
      .listByTask(task.id)
      .slice()
      .sort((a, b) => a.seq - b.seq);
    const possibilities: ExportedPossibility[] = repos.possibilities
      .listByTaskWithSources(task.id)
      .slice()
      .sort((a, b) => a.seq - b.seq)
      .map(({ sources, targets, ...possibility }) => ({
        ...possibility,
        sourceFactIds: [...sources],
        targetFactIds:
          targets && targets.length > 0
            ? [...targets]
            : possibility.toFactId
              ? [possibility.toFactId]
              : [],
      }));
    const branches = repos.branches.listByTask(task.id);
    const refs = repos.refs.listByTask(task.id);
    const reflog = repos.refs.listReflog(task.id);
    const agentRuns = includeAgentRuns ? repos.agentRuns.listByTask(task.id) : [];
    const seenFacts = includeAgentRuns ? repos.seen.listByTask(task.id) : [];
    const progressLog = includeProgressLogs ? readTaskProgressLog(workspaces, task.id) : undefined;

    return {
      task,
      goals,
      facts,
      possibilities,
      branches,
      refs,
      reflog,
      agentRuns,
      seenFacts,
      ...(progressLog !== undefined ? { progressLog } : {}),
    };
  });

  return {
    format: PROJECT_EXPORT_FORMAT,
    version: PROJECT_EXPORT_VERSION,
    schemaVersion: input.schemaVersion ?? SCHEMA_VERSION,
    exportedAt,
    options: {
      includeAgentRuns,
      includeSecrets,
      includeProgressLogs,
    },
    project: exportedProject,
    assets,
    tasks,
  };
}

/** Serialize an exported project bundle as compact JSON or gzipped JSON bytes. */
export function serializeProjectBundle(
  bundle: ProjectExportBundle,
  format: "json" | "gzip" = "json",
): Buffer {
  const json = JSON.stringify(bundle);
  if (format === "gzip") {
    return gzipSync(Buffer.from(json, "utf8"));
  }
  return Buffer.from(json, "utf8");
}

/**
 * Decode and strictly validate an exported project bundle from raw bytes
 * (plain UTF-8 JSON or gzip-compressed JSON), JSON string, or parsed object.
 */
export function parseProjectBundle(raw: Buffer | string | unknown): ProjectExportBundle {
  let parsed: unknown = raw;
  if (Buffer.isBuffer(raw)) {
    const isGzip = raw.length >= 2 && raw[0] === 0x1f && raw[1] === 0x8b;
    let jsonBuf = raw;
    if (isGzip) {
      try {
        jsonBuf = gunzipSync(raw, { maxOutputLength: MAX_BUNDLE_UNCOMPRESSED_BYTES });
      } catch (error) {
        throw new ProjectImportValidationError(
          `无法解压 gzip 项目归档: ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
      }
    }
    try {
      parsed = JSON.parse(jsonBuf.toString("utf8"));
    } catch (error) {
      throw new ProjectImportValidationError("导入文件不是有效的 JSON 格式", { cause: error });
    }
  } else if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new ProjectImportValidationError("导入文本不是有效的 JSON 格式", { cause: error });
    }
  }

  return validateProjectBundle(parsed);
}

/** Validate and import a `ProjectExportBundle` into SQLite + Task workspaces. */
export function importProjectBundle(input: {
  bundle: ProjectExportBundle | Buffer | string | unknown;
  graph: GraphService;
  repos: Repositories;
  workspaces?: WorkspaceManager;
  options?: ImportProjectOptions;
  isTaskRunning?: (taskId: string) => boolean;
  onProjectReplaced?: (projectId: string, removedTaskIds: string[]) => void;
  nowIso?: string;
}): ImportProjectResult {
  const bundle = parseProjectBundle(input.bundle);

  const strategy: ImportConflictStrategy = input.options?.onConflict ?? "copy";
  const includeAgentRuns = input.options?.includeAgentRuns !== false;
  const includeSecrets = input.options?.includeSecrets !== false;
  const includeProgressLogs = input.options?.includeProgressLogs !== false;
  const importTimestamp = input.nowIso ?? now();
  const warnings: string[] = [];

  const existingProject = input.repos.projects.get(bundle.project.id);

  let replacedExisting = false;
  let oldReplacedTaskIds: string[] = [];
  let remapIds = false;

  if (strategy === "replace") {
    if (existingProject) {
      const existingProjectTasks = input.repos.tasks.listByProject(existingProject.id);
      for (const existingTask of existingProjectTasks) {
        if (input.isTaskRunning?.(existingTask.id) || existingTask.status === "running") {
          throw new ProjectImportConflictError(
            `无法覆盖项目 "${existingProject.title}"：任务 "${existingTask.title}" (${existingTask.id}) 正在运行中`,
          );
        }
      }
      oldReplacedTaskIds = existingProjectTasks.map((t) => t.id);
      replacedExisting = true;
    }

    assertNoForeignProjectCollisions(bundle, input.repos, includeAgentRuns);
  } else if (strategy === "fail") {
    assertNoCollisionsForFail(bundle, input.repos, includeAgentRuns);
  } else if (strategy === "clone") {
    remapIds = true;
  } else {
    // "copy": preserve original IDs when zero entity ID collisions exist;
    // otherwise remap into an independent project copy.
    remapIds = hasAnyPrimaryKeyCollision(bundle, input.repos, includeAgentRuns);
  }

  const projectId = remapIds ? newId("prj") : bundle.project.id;
  const projectTitle = resolveImportedProjectTitle({
    requestedTitle: input.options?.title,
    bundleTitle: bundle.project.title,
    remapIds,
    excludeProjectId: replacedExisting ? bundle.project.id : undefined,
    repos: input.repos,
  });

  const importedProject: Project = {
    id: projectId,
    title: projectTitle,
    description: bundle.project.description,
    settings: prepareProjectSettingsForImport(bundle.project.settings, includeSecrets),
    createdAt: bundle.project.createdAt,
  };

  // Build ID translation maps cleanly before writing anything.
  const taskIdMap = new Map<string, string>();
  const importedTaskIdByExternalId = new Map<string, string>();
  const goalIdMap = new Map<string, string>();
  const factIdMap = new Map<string, string>();
  const possIdMap = new Map<string, string>();
  const branchIdMap = new Map<string, string>();
  const agentIdMap = new Map<string, string>();
  const assetFactRefCount = new Map<string, number>();

  for (const entry of bundle.tasks) {
    const newTaskId = remapIds ? newId("task") : entry.task.id;
    taskIdMap.set(entry.task.id, newTaskId);
    if (entry.task.externalId) {
      importedTaskIdByExternalId.set(entry.task.externalId, newTaskId);
    }

    for (const goal of entry.goals) {
      goalIdMap.set(goal.id, remapIds ? newId("goal") : goal.id);
    }
    for (const fact of entry.facts) {
      const nextFactId = remapIds ? remapFactId(entry.task.id, newTaskId, fact) : fact.id;
      factIdMap.set(fact.id, nextFactId);
      if (fact.assetId) {
        assetFactRefCount.set(fact.assetId, (assetFactRefCount.get(fact.assetId) ?? 0) + 1);
      }
    }
    for (const possibility of entry.possibilities) {
      possIdMap.set(possibility.id, remapIds ? newId("poss") : possibility.id);
    }
    for (const branch of entry.branches) {
      branchIdMap.set(branch.id, remapIds ? newId("branch") : branch.id);
    }
    if (includeAgentRuns) {
      for (const run of entry.agentRuns) {
        agentIdMap.set(run.id, remapIds ? newId("agent") : run.id);
      }
    }
  }

  // Scope container assets to their owning Task (preserving explicit taskId or
  // migrating legacy archives via meta.unique_code) and deduplicate repeated
  // (taskId/project, kind, name) rows cleanly.
  const assetGroups = new Map<string, { mappedTaskId: string | null; items: Asset[] }>();
  for (const asset of bundle.assets) {
    let mappedTaskId: string | null = null;
    if (asset.taskId) {
      mappedTaskId = taskIdMap.get(asset.taskId) ?? null;
    } else if (
      typeof asset.meta["unique_code"] === "string" &&
      importedTaskIdByExternalId.has(asset.meta["unique_code"])
    ) {
      mappedTaskId = importedTaskIdByExternalId.get(asset.meta["unique_code"]) ?? null;
    }
    const key = `${mappedTaskId ?? ""}\0${asset.kind}\0${asset.name.trim()}`;
    const existingGroup = assetGroups.get(key);
    if (existingGroup) {
      existingGroup.items.push(asset);
    } else {
      assetGroups.set(key, { mappedTaskId, items: [asset] });
    }
  }

  const assetIdMap = new Map<string, string>();
  const importedAssets: Asset[] = [];
  let mergedDuplicateAssetCount = 0;

  for (const { mappedTaskId, items: group } of assetGroups.values()) {
    let canonical = group[0]!;
    let bestRefs = assetFactRefCount.get(canonical.id) ?? 0;
    for (let i = 1; i < group.length; i += 1) {
      const candidate = group[i]!;
      const refs = assetFactRefCount.get(candidate.id) ?? 0;
      if (refs > bestRefs) {
        canonical = candidate;
        bestRefs = refs;
      }
    }

    const id = remapIds ? newId("asset") : canonical.id;
    let mergedMeta: Record<string, unknown> = {};
    let mergedState = canonical.state;
    for (const item of group) {
      assetIdMap.set(item.id, id);
      mergedMeta = { ...mergedMeta, ...item.meta };
      if (mergedState === "unknown" && item.state !== "unknown") {
        mergedState = item.state;
      }
    }
    mergedMeta = { ...mergedMeta, ...canonical.meta };
    if (group.length > 1) {
      mergedDuplicateAssetCount += group.length - 1;
    }

    importedAssets.push({
      id,
      projectId,
      taskId: mappedTaskId,
      kind: canonical.kind,
      name: canonical.name.trim() || canonical.name,
      meta: mergedMeta,
      state: mergedState,
    });
  }

  if (mergedDuplicateAssetCount > 0) {
    warnings.push(`导入时已自动合并归档中 ${mergedDuplicateAssetCount} 条同名同类型重复资产`);
  }

  let maxImportedSeq = 0;
  const counts: ImportProjectResult["counts"] = {
    assets: importedAssets.length,
    tasks: 0,
    goals: 0,
    facts: 0,
    possibilities: 0,
    branches: 0,
    refs: 0,
    reflog: 0,
    agentRuns: 0,
    seenFacts: 0,
    progressLogs: 0,
  };

  interface PreparedTaskWrite {
    task: Task;
    facts: Fact[];
    goals: Goal[];
    possibilities: ExportedPossibility[];
    branches: Branch[];
    refs: Ref[];
    reflog: Array<Omit<ReflogEntry, "id">>;
    agentRuns: AgentRunRecord[];
    seenFacts: ExportedSeenFact[];
    progressLog?: string;
  }

  const existingExternalIdsInTargetProject = replacedExisting
    ? new Set<string>()
    : new Set(
        input.repos.tasks
          .listByProject(projectId)
          .map((t) => t.externalId?.trim())
          .filter((v): v is string => Boolean(v)),
      );

  const preparedTasks: PreparedTaskWrite[] = bundle.tasks.map((entry) => {
    const newTaskId = taskIdMap.get(entry.task.id) as string;

    let externalId = entry.task.externalId?.trim() || null;
    if (externalId && existingExternalIdsInTargetProject.has(externalId)) {
      warnings.push(
        `任务 "${entry.task.title}" 的外部 ID (${externalId}) 与同项目现有任务冲突，导入副本已清除该绑定`,
      );
      externalId = null;
    }

    let status = entry.task.status;
    if (status === "running") {
      status = "active";
      warnings.push(`任务 "${entry.task.title}" 导出时处于 running 状态，导入后已恢复为 active`);
    }

    const task: Task = {
      id: newTaskId,
      projectId,
      title: entry.task.title,
      status,
      createdAt: entry.task.createdAt,
      externalId,
      meta: entry.task.meta ?? {},
    };

    const facts: Fact[] = entry.facts.map((fact) => {
      if (fact.seq > maxImportedSeq) maxImportedSeq = fact.seq;
      return {
        ...fact,
        id: factIdMap.get(fact.id) as string,
        taskId: newTaskId,
        assetId: fact.assetId ? (assetIdMap.get(fact.assetId) ?? null) : null,
        discoveredBy: fact.discoveredBy
          ? (agentIdMap.get(fact.discoveredBy) ?? fact.discoveredBy)
          : null,
      };
    });

    const goals: Goal[] = entry.goals.map((goal) => ({
      ...goal,
      id: goalIdMap.get(goal.id) as string,
      taskId: newTaskId,
      satisfiedByFactId: goal.satisfiedByFactId
        ? (factIdMap.get(goal.satisfiedByFactId) ?? (remapIds ? null : goal.satisfiedByFactId))
        : null,
    }));

    const possibilities: ExportedPossibility[] = entry.possibilities.map((p) => {
      if (p.seq > maxImportedSeq) maxImportedSeq = p.seq;
      const isConcluded = Boolean(p.toFactId || p.toGoalId || p.concludedAt);
      const mappedOwner = p.owner ? (agentIdMap.get(p.owner) ?? p.owner) : null;
      return {
        ...p,
        id: possIdMap.get(p.id) as string,
        taskId: newTaskId,
        creator: agentIdMap.get(p.creator) ?? p.creator,
        owner: isConcluded ? mappedOwner : null,
        claimedAt: isConcluded ? p.claimedAt : null,
        lastSeenAt: isConcluded ? p.lastSeenAt : null,
        toFactId: p.toFactId ? (factIdMap.get(p.toFactId) ?? null) : null,
        toGoalId: p.toGoalId ? (goalIdMap.get(p.toGoalId) ?? null) : null,
        sourceFactIds: p.sourceFactIds
          .map((fid) => factIdMap.get(fid))
          .filter((fid): fid is string => Boolean(fid)),
        targetFactIds: p.targetFactIds
          .map((fid) => factIdMap.get(fid))
          .filter((fid): fid is string => Boolean(fid)),
      };
    });

    const branches: Branch[] = entry.branches.map((b) => ({
      ...b,
      id: branchIdMap.get(b.id) as string,
      taskId: newTaskId,
      headFactId: b.headFactId ? (factIdMap.get(b.headFactId) ?? null) : null,
    }));

    const refs: Ref[] = entry.refs.map((r) => ({
      ...r,
      taskId: newTaskId,
      branchId: branchIdMap.get(r.branchId) ?? r.branchId,
    }));

    const reflog: Array<Omit<ReflogEntry, "id">> = entry.reflog.map((r) => ({
      taskId: newTaskId,
      refName: r.refName,
      fromBranch: r.fromBranch ? (branchIdMap.get(r.fromBranch) ?? r.fromBranch) : null,
      toBranch: branchIdMap.get(r.toBranch) ?? r.toBranch,
      reason: r.reason ?? null,
      at: r.at,
    }));

    const agentRuns: AgentRunRecord[] = includeAgentRuns
      ? entry.agentRuns.map((run) => {
          const normalizedStatus: AgentRunStatus = run.status === "running" ? "failed" : run.status;
          return {
            ...run,
            id: agentIdMap.get(run.id) as string,
            taskId: newTaskId,
            parentAgentId: run.parentAgentId
              ? (agentIdMap.get(run.parentAgentId) ?? run.parentAgentId)
              : null,
            possibilityId: run.possibilityId
              ? (possIdMap.get(run.possibilityId) ?? run.possibilityId)
              : null,
            derivedFromCreator: run.derivedFromCreator
              ? (agentIdMap.get(run.derivedFromCreator) ?? run.derivedFromCreator)
              : null,
            status: normalizedStatus,
            finishedAt:
              run.status === "running" ? (run.finishedAt ?? importTimestamp) : run.finishedAt,
            error:
              run.status === "running"
                ? (run.error ?? "导入时原运行中会话已重置为 failed")
                : (run.error ?? null),
            factIds: run.factIds.map((fid) => factIdMap.get(fid) ?? fid),
            spawnedPossibilityIds: run.spawnedPossibilityIds.map(
              (pid) => possIdMap.get(pid) ?? pid,
            ),
            claimedGoalIds: run.claimedGoalIds.map((gid) => goalIdMap.get(gid) ?? gid),
          };
        })
      : [];

    const seenFacts: ExportedSeenFact[] = includeAgentRuns
      ? entry.seenFacts
          .map((sf) => ({
            agentKey: agentIdMap.get(sf.agentKey) ?? sf.agentKey,
            factId: factIdMap.get(sf.factId) ?? "",
            seenAt: sf.seenAt,
          }))
          .filter((sf) => sf.factId.length > 0)
      : [];

    counts.tasks += 1;
    counts.facts += facts.length;
    counts.goals += goals.length;
    counts.possibilities += possibilities.length;
    counts.branches += branches.length;
    counts.refs += refs.length;
    counts.reflog += reflog.length;
    counts.agentRuns += agentRuns.length;
    counts.seenFacts += seenFacts.length;

    return {
      task,
      facts,
      goals,
      possibilities,
      branches,
      refs,
      reflog,
      agentRuns,
      seenFacts,
      ...(includeProgressLogs && entry.progressLog !== undefined
        ? { progressLog: entry.progressLog }
        : {}),
    };
  });

  const executeWrite = () => {
    if (replacedExisting) {
      input.repos.projects.delete(bundle.project.id);
    }
    input.repos.projects.create(importedProject);

    for (const asset of importedAssets) {
      input.repos.assets.create(asset);
    }

    for (const item of preparedTasks) {
      input.repos.tasks.create(item.task);

      for (const fact of item.facts) {
        input.repos.facts.insert(fact);
      }
      for (const goal of item.goals) {
        input.repos.goals.create(goal);
      }
      for (const possibility of item.possibilities) {
        const { sourceFactIds, targetFactIds, ...record } = possibility;
        input.repos.possibilities.insert(record);
        if (sourceFactIds.length > 0) {
          input.repos.possibilities.addSources(record.id, sourceFactIds, item.task.id);
        }
        if (targetFactIds.length > 0) {
          input.repos.possibilities.addTargets(record.id, targetFactIds, item.task.id);
        }
      }
      for (const branch of item.branches) {
        input.repos.branches.insert(branch);
      }
      for (const ref of item.refs) {
        input.repos.refs.set(ref.taskId, ref.name, ref.branchId, ref.updatedAt);
      }
      for (const entry of item.reflog) {
        input.repos.refs.appendReflog(entry);
      }
      for (const run of item.agentRuns) {
        input.repos.agentRuns.create(run);
      }
      if (item.seenFacts.length > 0) {
        const grouped = new Map<string, { agentKey: string; seenAt: string; factIds: string[] }>();
        for (const sf of item.seenFacts) {
          const key = `${sf.agentKey}\0${sf.seenAt}`;
          const existingGroup = grouped.get(key);
          if (existingGroup) {
            existingGroup.factIds.push(sf.factId);
          } else {
            grouped.set(key, { agentKey: sf.agentKey, seenAt: sf.seenAt, factIds: [sf.factId] });
          }
        }
        for (const group of grouped.values()) {
          input.repos.seen.markSeen(group.agentKey, group.factIds, group.seenAt);
        }
      }
    }
  };

  if (input.repos.transaction) {
    input.repos.transaction(executeWrite);
  } else {
    executeWrite();
  }

  input.graph.bumpSeqCounter(maxImportedSeq);

  if (replacedExisting) {
    if (input.workspaces) {
      const keptIds = new Set(preparedTasks.map((t) => t.task.id));
      for (const removedId of oldReplacedTaskIds) {
        if (!keptIds.has(removedId)) {
          removeTaskProgressLog(input.workspaces, removedId);
        }
      }
    }
    input.onProjectReplaced?.(bundle.project.id, oldReplacedTaskIds);
  }

  if (input.workspaces && includeProgressLogs) {
    for (const item of preparedTasks) {
      if (item.progressLog === undefined) {
        if (replacedExisting) {
          removeTaskProgressLog(input.workspaces, item.task.id);
        }
        continue;
      }
      writeTaskProgressLog(input.workspaces, item.task.id, item.progressLog);
      if (item.progressLog.length > 0) {
        counts.progressLogs += 1;
      }
    }
  }

  return {
    project: importedProject,
    remappedIds: remapIds,
    replacedExisting,
    counts,
    warnings,
  };
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

function prepareProjectSettingsForExport(
  settings: ProjectSettings,
  includeSecrets: boolean,
): ProjectSettings {
  if (!settings.platform) return structuredClone(settings);
  const cloned: ProjectSettings = structuredClone(settings);
  if (!includeSecrets && cloned.platform) {
    const { token, ...rest } = cloned.platform;
    cloned.platform = {
      ...rest,
      hasToken: Boolean(token),
    };
  }
  return cloned;
}

function prepareProjectSettingsForImport(
  settings: ProjectSettings,
  includeSecrets: boolean,
): ProjectSettings {
  const cloned: ProjectSettings = structuredClone(settings ?? {});
  if (cloned.platform) {
    const { hasToken: _hasToken, token, ...rest } = cloned.platform;
    cloned.platform = {
      ...rest,
      ...(includeSecrets && typeof token === "string" && token ? { token } : {}),
    };
  }
  return cloned;
}

function readTaskProgressLog(
  workspaces: WorkspaceManager | undefined,
  taskId: string,
): string | undefined {
  if (!workspaces) return undefined;
  const logPath = workspaces.progressLog(taskId);
  if (!existsSync(logPath)) return undefined;
  try {
    return readFileSync(logPath, "utf8");
  } catch {
    return undefined;
  }
}

function resolveTaskProgressLogPath(workspaces: WorkspaceManager, taskId: string): string {
  assertSafeIdentifier(taskId, "task.id");
  const tasksRoot = resolve(workspaces.taskRoot(taskId), "..");
  const target = resolve(workspaces.progressLog(taskId));
  if (!target.startsWith(tasksRoot + sep)) {
    throw new ProjectImportValidationError(`非法的任务工作目录路径: ${taskId}`);
  }
  return target;
}

function writeTaskProgressLog(workspaces: WorkspaceManager, taskId: string, content: string): void {
  const logPath = resolveTaskProgressLogPath(workspaces, taskId);
  if (!content) {
    removeTaskProgressLog(workspaces, taskId);
    return;
  }
  mkdirSync(workspaces.taskRoot(taskId), { recursive: true });
  writeFileSync(logPath, content, "utf8");
}

function removeTaskProgressLog(workspaces: WorkspaceManager, taskId: string): void {
  const logPath = resolveTaskProgressLogPath(workspaces, taskId);
  if (existsSync(logPath)) {
    rmSync(logPath, { force: true });
  }
}

function remapFactId(oldTaskId: string, newTaskId: string, fact: Fact): string {
  if (verifyFactId(oldTaskId, fact.content, fact.id)) {
    return computeFactId(newTaskId, fact.content);
  }
  return createHash("sha256").update(newTaskId).update("\0").update(fact.id).digest("hex");
}

function resolveImportedProjectTitle(input: {
  requestedTitle?: string;
  bundleTitle: string;
  remapIds: boolean;
  excludeProjectId?: string;
  repos: Repositories;
}): string {
  const explicit = input.requestedTitle?.trim();
  if (explicit) return explicit;
  if (!input.remapIds) return input.bundleTitle;

  const existingTitles = new Set(
    input.repos.projects
      .list()
      .filter((p) => p.id !== input.excludeProjectId)
      .map((p) => p.title),
  );
  if (!existingTitles.has(input.bundleTitle)) return input.bundleTitle;

  const baseCandidate = `${input.bundleTitle} (导入)`;
  if (!existingTitles.has(baseCandidate)) return baseCandidate;
  let suffix = 2;
  while (existingTitles.has(`${input.bundleTitle} (导入 ${suffix})`)) {
    suffix += 1;
  }
  return `${input.bundleTitle} (导入 ${suffix})`;
}

function hasAnyPrimaryKeyCollision(
  bundle: ProjectExportBundle,
  repos: Repositories,
  includeAgentRuns: boolean,
): boolean {
  if (repos.projects.get(bundle.project.id)) return true;
  for (const asset of bundle.assets) {
    if (repos.assets.get(asset.id)) return true;
  }
  for (const entry of bundle.tasks) {
    if (repos.tasks.get(entry.task.id)) return true;
    for (const goal of entry.goals) {
      if (repos.goals.get(goal.id)) return true;
    }
    for (const fact of entry.facts) {
      if (repos.facts.get(fact.id)) return true;
    }
    for (const possibility of entry.possibilities) {
      if (repos.possibilities.get(possibility.id)) return true;
    }
    for (const branch of entry.branches) {
      if (repos.branches.get(branch.id)) return true;
    }
    if (includeAgentRuns) {
      for (const run of entry.agentRuns) {
        if (repos.agentRuns.get(run.id)) return true;
      }
    }
  }
  return false;
}

function assertNoCollisionsForFail(
  bundle: ProjectExportBundle,
  repos: Repositories,
  includeAgentRuns: boolean,
): void {
  if (repos.projects.get(bundle.project.id)) {
    throw new ProjectImportConflictError(`项目 ID "${bundle.project.id}" 已存在`);
  }
  for (const asset of bundle.assets) {
    if (repos.assets.get(asset.id)) {
      throw new ProjectImportConflictError(`资产 ID "${asset.id}" 已存在`);
    }
  }
  for (const entry of bundle.tasks) {
    if (repos.tasks.get(entry.task.id)) {
      throw new ProjectImportConflictError(`任务 ID "${entry.task.id}" 已存在`);
    }
    for (const goal of entry.goals) {
      if (repos.goals.get(goal.id)) {
        throw new ProjectImportConflictError(`目标 ID "${goal.id}" 已存在`);
      }
    }
    for (const fact of entry.facts) {
      if (repos.facts.get(fact.id)) {
        throw new ProjectImportConflictError(`Fact ID "${fact.id}" 已存在`);
      }
    }
    for (const possibility of entry.possibilities) {
      if (repos.possibilities.get(possibility.id)) {
        throw new ProjectImportConflictError(`Possibility ID "${possibility.id}" 已存在`);
      }
    }
    for (const branch of entry.branches) {
      if (repos.branches.get(branch.id)) {
        throw new ProjectImportConflictError(`Branch ID "${branch.id}" 已存在`);
      }
    }
    if (includeAgentRuns) {
      for (const run of entry.agentRuns) {
        if (repos.agentRuns.get(run.id)) {
          throw new ProjectImportConflictError(`AgentRun ID "${run.id}" 已存在`);
        }
      }
    }
  }
}

function assertNoForeignProjectCollisions(
  bundle: ProjectExportBundle,
  repos: Repositories,
  includeAgentRuns: boolean,
): void {
  const targetProjectId = bundle.project.id;
  const ownedTaskIds = new Set(repos.tasks.listByProject(targetProjectId).map((t) => t.id));
  const checkTaskOwned = (taskId: string, label: string): void => {
    if (!ownedTaskIds.has(taskId)) {
      throw new ProjectImportConflictError(
        `${label} 属于其他项目 (${taskId})，无法通过覆盖导入替换`,
      );
    }
  };

  for (const asset of bundle.assets) {
    const existing = repos.assets.get(asset.id);
    if (existing && existing.projectId !== targetProjectId) {
      throw new ProjectImportConflictError(
        `资产 ID "${asset.id}" 已被其他项目 (${existing.projectId}) 占用`,
      );
    }
  }
  for (const entry of bundle.tasks) {
    const existingTask = repos.tasks.get(entry.task.id);
    if (existingTask && existingTask.projectId !== targetProjectId) {
      throw new ProjectImportConflictError(
        `任务 ID "${entry.task.id}" 已被其他项目 (${existingTask.projectId}) 占用`,
      );
    }
    for (const goal of entry.goals) {
      const existing = repos.goals.get(goal.id);
      if (existing) checkTaskOwned(existing.taskId, `目标 ID "${goal.id}"`);
    }
    for (const fact of entry.facts) {
      const existing = repos.facts.get(fact.id);
      if (existing) checkTaskOwned(existing.taskId, `Fact ID "${fact.id}"`);
    }
    for (const possibility of entry.possibilities) {
      const existing = repos.possibilities.get(possibility.id);
      if (existing) checkTaskOwned(existing.taskId, `Possibility ID "${possibility.id}"`);
    }
    for (const branch of entry.branches) {
      const existing = repos.branches.get(branch.id);
      if (existing) checkTaskOwned(existing.taskId, `Branch ID "${branch.id}"`);
    }
    if (includeAgentRuns) {
      for (const run of entry.agentRuns) {
        const existing = repos.agentRuns.get(run.id);
        if (existing) checkTaskOwned(existing.taskId, `AgentRun ID "${run.id}"`);
      }
    }
  }
}

function assertSafeIdentifier(value: unknown, fieldName: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new ProjectImportValidationError(`${fieldName} 必须为非空字符串`);
  }
  if (
    value === "." ||
    value === ".." ||
    value.includes("/") ||
    value.includes("\\") ||
    value.includes("\0") ||
    !SAFE_ID_PATTERN.test(value)
  ) {
    throw new ProjectImportValidationError(`${fieldName} 包含非法字符: ${value}`);
  }
  return value;
}

function assertRecordId(value: unknown, fieldName: string): string {
  if (typeof value !== "string" || value.trim().length === 0 || value.includes("\0")) {
    throw new ProjectImportValidationError(`${fieldName} 必须为有效的非空标识`);
  }
  return value;
}

function expectObject(value: unknown, fieldName: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ProjectImportValidationError(`${fieldName} 必须为对象`);
  }
  return value as Record<string, unknown>;
}

function expectArray(value: unknown, fieldName: string): unknown[] {
  if (!Array.isArray(value)) {
    throw new ProjectImportValidationError(`${fieldName} 必须为数组`);
  }
  return value;
}

function expectNonEmptyString(value: unknown, fieldName: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new ProjectImportValidationError(`${fieldName} 不能为空`);
  }
  return value;
}

function optionalStringOrNull(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function validateProjectBundle(raw: unknown): ProjectExportBundle {
  const root = expectObject(raw, "归档根节点");
  if (root["format"] !== PROJECT_EXPORT_FORMAT) {
    throw new ProjectImportValidationError(
      `不支持的导出格式: ${String(root["format"] ?? "unknown")}`,
    );
  }
  if (root["version"] !== PROJECT_EXPORT_VERSION) {
    throw new ProjectImportValidationError(
      `不支持的项目导出版本: ${String(root["version"] ?? "unknown")}`,
    );
  }

  const projectObj = expectObject(root["project"], "project");
  const projectId = assertSafeIdentifier(projectObj["id"], "project.id");
  const projectTitle = expectNonEmptyString(projectObj["title"], "project.title").trim();
  const rawSettings =
    projectObj["settings"] && typeof projectObj["settings"] === "object"
      ? (structuredClone(projectObj["settings"]) as ProjectSettings)
      : {};
  validateProjectSettings(rawSettings);

  const project: Project = {
    id: projectId,
    title: projectTitle,
    description: typeof projectObj["description"] === "string" ? projectObj["description"] : "",
    settings: rawSettings,
    createdAt:
      typeof projectObj["createdAt"] === "string" && projectObj["createdAt"]
        ? projectObj["createdAt"]
        : now(),
  };

  const assetsRaw = expectArray(root["assets"], "assets");
  const seenAssetIds = new Set<string>();
  const assets: Asset[] = assetsRaw.map((item, idx) => {
    const obj = expectObject(item, `assets[${idx}]`);
    const id = assertRecordId(obj["id"], `assets[${idx}].id`);
    if (seenAssetIds.has(id)) {
      throw new ProjectImportValidationError(`归档存在重复资产 ID: ${id}`);
    }
    seenAssetIds.add(id);

    const kind = obj["kind"] as AssetKind;
    if (!VALID_ASSET_KINDS.has(kind)) {
      throw new ProjectImportValidationError(`assets[${idx}].kind 非法: ${String(obj["kind"])}`);
    }
    const state = (obj["state"] ?? "unknown") as AssetState;
    if (!VALID_ASSET_STATES.has(state)) {
      throw new ProjectImportValidationError(`assets[${idx}].state 非法: ${String(obj["state"])}`);
    }
    const rawTaskId = optionalStringOrNull(obj["taskId"]);
    const taskId = rawTaskId ? assertSafeIdentifier(rawTaskId, `assets[${idx}].taskId`) : null;
    return {
      id,
      projectId,
      taskId,
      kind,
      name: expectNonEmptyString(obj["name"], `assets[${idx}].name`),
      meta:
        obj["meta"] && typeof obj["meta"] === "object" && !Array.isArray(obj["meta"])
          ? (obj["meta"] as Record<string, unknown>)
          : {},
      state,
    };
  });

  const tasksRaw = expectArray(root["tasks"], "tasks");
  const seenTaskIds = new Set<string>();
  const seenExternalIds = new Set<string>();
  const seenGoalIds = new Set<string>();
  const seenFactIds = new Set<string>();
  const seenPossIds = new Set<string>();
  const seenBranchIds = new Set<string>();
  const seenAgentIds = new Set<string>();

  const tasks: ExportedTaskData[] = tasksRaw.map((item, tIdx) => {
    const entry = expectObject(item, `tasks[${tIdx}]`);
    const taskObj = expectObject(entry["task"], `tasks[${tIdx}].task`);
    const taskId = assertSafeIdentifier(taskObj["id"], `tasks[${tIdx}].task.id`);
    if (seenTaskIds.has(taskId)) {
      throw new ProjectImportValidationError(`归档存在重复任务 ID: ${taskId}`);
    }
    seenTaskIds.add(taskId);

    const status = (taskObj["status"] ?? "pending") as TaskStatus;
    if (!VALID_TASK_STATUSES.has(status)) {
      throw new ProjectImportValidationError(
        `tasks[${tIdx}].task.status 非法: ${String(taskObj["status"])}`,
      );
    }
    const externalId = optionalStringOrNull(taskObj["externalId"]);
    if (externalId) {
      if (seenExternalIds.has(externalId)) {
        throw new ProjectImportValidationError(`归档存在重复 externalId: ${externalId}`);
      }
      seenExternalIds.add(externalId);
    }

    const task: Task = {
      id: taskId,
      projectId,
      title: expectNonEmptyString(taskObj["title"], `tasks[${tIdx}].task.title`),
      status,
      createdAt:
        typeof taskObj["createdAt"] === "string" && taskObj["createdAt"]
          ? taskObj["createdAt"]
          : now(),
      externalId,
      meta:
        taskObj["meta"] && typeof taskObj["meta"] === "object" && !Array.isArray(taskObj["meta"])
          ? (taskObj["meta"] as Task["meta"])
          : {},
    };

    const taskFactIds = new Set<string>();
    const facts: Fact[] = expectArray(entry["facts"] ?? [], `tasks[${tIdx}].facts`).map(
      (rawFact, fIdx) => {
        const fObj = expectObject(rawFact, `tasks[${tIdx}].facts[${fIdx}]`);
        const fid = assertRecordId(fObj["id"], `tasks[${tIdx}].facts[${fIdx}].id`);
        if (seenFactIds.has(fid)) {
          throw new ProjectImportValidationError(`归档存在重复 Fact ID: ${fid}`);
        }
        seenFactIds.add(fid);
        taskFactIds.add(fid);

        const origin = (fObj["origin"] ?? "agent") as FactOrigin;
        if (!VALID_FACT_ORIGINS.has(origin)) {
          throw new ProjectImportValidationError(
            `tasks[${tIdx}].facts[${fIdx}].origin 非法: ${String(fObj["origin"])}`,
          );
        }
        const assetId = optionalStringOrNull(fObj["assetId"]);
        if (assetId && !seenAssetIds.has(assetId)) {
          throw new ProjectImportValidationError(
            `任务 "${task.title}" 的 Fact (${fid}) 引用了不存在的资产 ${assetId}`,
          );
        }
        const epochRaw = fObj["containerEpoch"];
        const containerEpoch =
          typeof epochRaw === "number" && Number.isFinite(epochRaw) ? epochRaw : undefined;
        return {
          id: fid,
          taskId,
          content: expectNonEmptyString(fObj["content"], `tasks[${tIdx}].facts[${fIdx}].content`),
          path: typeof fObj["path"] === "string" ? fObj["path"] : "",
          assetId,
          origin,
          discoveredBy: optionalStringOrNull(fObj["discoveredBy"]),
          createdAt:
            typeof fObj["createdAt"] === "string" && fObj["createdAt"]
              ? fObj["createdAt"]
              : task.createdAt,
          ...(fObj["dynamic"] === true ? { dynamic: true } : {}),
          ...(fObj["milestone"] === true ? { milestone: true } : {}),
          ...(containerEpoch !== undefined ? { containerEpoch } : {}),
          seq: typeof fObj["seq"] === "number" && Number.isFinite(fObj["seq"]) ? fObj["seq"] : 0,
        };
      },
    );

    const taskGoalIds = new Set<string>();
    const goals: Goal[] = expectArray(entry["goals"] ?? [], `tasks[${tIdx}].goals`).map(
      (rawGoal, gIdx) => {
        const gObj = expectObject(rawGoal, `tasks[${tIdx}].goals[${gIdx}]`);
        const gid = assertRecordId(gObj["id"], `tasks[${tIdx}].goals[${gIdx}].id`);
        if (seenGoalIds.has(gid)) {
          throw new ProjectImportValidationError(`归档存在重复目标 ID: ${gid}`);
        }
        seenGoalIds.add(gid);
        taskGoalIds.add(gid);

        const checkerKind = (gObj["checkerKind"] ?? "manual") as CheckerKind;
        if (!VALID_CHECKER_KINDS.has(checkerKind)) {
          throw new ProjectImportValidationError(
            `tasks[${tIdx}].goals[${gIdx}].checkerKind 非法: ${String(gObj["checkerKind"])}`,
          );
        }
        return {
          id: gid,
          taskId,
          description: expectNonEmptyString(
            gObj["description"],
            `tasks[${tIdx}].goals[${gIdx}].description`,
          ),
          checkerKind,
          checkerName: optionalStringOrNull(gObj["checkerName"]),
          criteria: typeof gObj["criteria"] === "string" ? gObj["criteria"] : "",
          satisfied: Boolean(gObj["satisfied"]),
          satisfiedAt: optionalStringOrNull(gObj["satisfiedAt"]),
          satisfiedByFactId: optionalStringOrNull(gObj["satisfiedByFactId"]),
          createdAt:
            typeof gObj["createdAt"] === "string" && gObj["createdAt"]
              ? gObj["createdAt"]
              : task.createdAt,
        };
      },
    );

    const possibilities: ExportedPossibility[] = expectArray(
      entry["possibilities"] ?? [],
      `tasks[${tIdx}].possibilities`,
    ).map((rawPoss, pIdx) => {
      const pObj = expectObject(rawPoss, `tasks[${tIdx}].possibilities[${pIdx}]`);
      const pid = assertRecordId(pObj["id"], `tasks[${tIdx}].possibilities[${pIdx}].id`);
      if (seenPossIds.has(pid)) {
        throw new ProjectImportValidationError(`归档存在重复 Possibility ID: ${pid}`);
      }
      seenPossIds.add(pid);

      const toFactId = optionalStringOrNull(pObj["toFactId"]);
      if (toFactId && !taskFactIds.has(toFactId)) {
        throw new ProjectImportValidationError(
          `任务 "${task.title}" 的 Possibility (${pid}) 引用了不存在的目标 Fact (${toFactId})`,
        );
      }
      const toGoalId = optionalStringOrNull(pObj["toGoalId"]);
      if (toGoalId && !taskGoalIds.has(toGoalId)) {
        throw new ProjectImportValidationError(
          `任务 "${task.title}" 的 Possibility (${pid}) 引用了不存在的目标 Goal (${toGoalId})`,
        );
      }

      const sourceFactIds = Array.isArray(pObj["sourceFactIds"])
        ? pObj["sourceFactIds"].filter((x): x is string => typeof x === "string")
        : [];
      for (const sfId of sourceFactIds) {
        if (!taskFactIds.has(sfId)) {
          throw new ProjectImportValidationError(
            `任务 "${task.title}" 的 Possibility (${pid}) source 引用了不存在的 Fact (${sfId})`,
          );
        }
      }
      const targetFactIds = Array.isArray(pObj["targetFactIds"])
        ? pObj["targetFactIds"].filter((x): x is string => typeof x === "string")
        : [];
      for (const tfId of targetFactIds) {
        if (!taskFactIds.has(tfId)) {
          throw new ProjectImportValidationError(
            `任务 "${task.title}" 的 Possibility (${pid}) target 引用了不存在的 Fact (${tfId})`,
          );
        }
      }

      const parsedOperations = parseEdgeOperations(pObj["operations"]);
      const parsedCostProfile = parsePossibilityCostProfile(
        pObj["costProfile"] ?? pObj["cost_profile"],
      );
      return {
        id: pid,
        taskId,
        description: expectNonEmptyString(
          pObj["description"],
          `tasks[${tIdx}].possibilities[${pIdx}].description`,
        ),
        creator: typeof pObj["creator"] === "string" ? pObj["creator"] : "planner",
        owner: optionalStringOrNull(pObj["owner"]),
        claimedAt: optionalStringOrNull(pObj["claimedAt"]),
        lastSeenAt: optionalStringOrNull(pObj["lastSeenAt"]),
        toFactId,
        toGoalId,
        path: typeof pObj["path"] === "string" ? pObj["path"] : "",
        createdAt:
          typeof pObj["createdAt"] === "string" && pObj["createdAt"]
            ? pObj["createdAt"]
            : task.createdAt,
        concludedAt: optionalStringOrNull(pObj["concludedAt"]),
        supersededAt: optionalStringOrNull(pObj["supersededAt"]),
        ...(optionalStringOrNull(pObj["dormantAt"])
          ? { dormantAt: optionalStringOrNull(pObj["dormantAt"]) }
          : {}),
        ...(optionalStringOrNull(pObj["dormantByFactId"])
          ? { dormantByFactId: optionalStringOrNull(pObj["dormantByFactId"]) }
          : {}),
        ...(optionalStringOrNull(pObj["dormantReason"])
          ? { dormantReason: optionalStringOrNull(pObj["dormantReason"]) }
          : {}),
        seq: typeof pObj["seq"] === "number" && Number.isFinite(pObj["seq"]) ? pObj["seq"] : 0,
        ...(parsedOperations ? { operations: parsedOperations } : {}),
        ...(parsedCostProfile ? { costProfile: parsedCostProfile } : {}),
        sourceFactIds,
        targetFactIds,
      };
    });

    const taskBranchIds = new Set<string>();
    const branches: Branch[] = expectArray(entry["branches"] ?? [], `tasks[${tIdx}].branches`).map(
      (rawBranch, bIdx) => {
        const bObj = expectObject(rawBranch, `tasks[${tIdx}].branches[${bIdx}]`);
        const bid = assertRecordId(bObj["id"], `tasks[${tIdx}].branches[${bIdx}].id`);
        if (seenBranchIds.has(bid)) {
          throw new ProjectImportValidationError(`归档存在重复 Branch ID: ${bid}`);
        }
        seenBranchIds.add(bid);
        taskBranchIds.add(bid);

        const headFactId = optionalStringOrNull(bObj["headFactId"]);
        if (headFactId && !taskFactIds.has(headFactId)) {
          throw new ProjectImportValidationError(
            `任务 "${task.title}" 的 Branch (${bid}) 引用了不存在的 Fact (${headFactId})`,
          );
        }
        const state = (bObj["state"] ?? "active") as Branch["state"];
        if (!VALID_BRANCH_STATES.has(state)) {
          throw new ProjectImportValidationError(
            `tasks[${tIdx}].branches[${bIdx}].state 非法: ${String(bObj["state"])}`,
          );
        }
        return {
          id: bid,
          taskId,
          name: expectNonEmptyString(bObj["name"], `tasks[${tIdx}].branches[${bIdx}].name`),
          headFactId,
          state,
          createdAt:
            typeof bObj["createdAt"] === "string" && bObj["createdAt"]
              ? bObj["createdAt"]
              : task.createdAt,
          updatedAt:
            typeof bObj["updatedAt"] === "string" && bObj["updatedAt"]
              ? bObj["updatedAt"]
              : task.createdAt,
        };
      },
    );

    const refs: Ref[] = expectArray(entry["refs"] ?? [], `tasks[${tIdx}].refs`).map(
      (rawRef, rIdx) => {
        const rObj = expectObject(rawRef, `tasks[${tIdx}].refs[${rIdx}]`);
        const branchId = assertRecordId(rObj["branchId"], `tasks[${tIdx}].refs[${rIdx}].branchId`);
        if (!taskBranchIds.has(branchId)) {
          throw new ProjectImportValidationError(
            `任务 "${task.title}" 的 Ref (${String(rObj["name"])}) 引用了不存在的 Branch (${branchId})`,
          );
        }
        return {
          taskId,
          name: expectNonEmptyString(rObj["name"], `tasks[${tIdx}].refs[${rIdx}].name`),
          branchId,
          updatedAt:
            typeof rObj["updatedAt"] === "string" && rObj["updatedAt"]
              ? rObj["updatedAt"]
              : task.createdAt,
        };
      },
    );

    const reflog: Array<Omit<ReflogEntry, "id"> & { id?: number }> = expectArray(
      entry["reflog"] ?? [],
      `tasks[${tIdx}].reflog`,
    ).map((rawEntry, lIdx) => {
      const lObj = expectObject(rawEntry, `tasks[${tIdx}].reflog[${lIdx}]`);
      return {
        taskId,
        refName: expectNonEmptyString(lObj["refName"], `tasks[${tIdx}].reflog[${lIdx}].refName`),
        fromBranch: optionalStringOrNull(lObj["fromBranch"]),
        toBranch: expectNonEmptyString(lObj["toBranch"], `tasks[${tIdx}].reflog[${lIdx}].toBranch`),
        reason: optionalStringOrNull(lObj["reason"]),
        at: typeof lObj["at"] === "string" && lObj["at"] ? lObj["at"] : task.createdAt,
      };
    });

    const agentRuns: AgentRunRecord[] = expectArray(
      entry["agentRuns"] ?? [],
      `tasks[${tIdx}].agentRuns`,
    ).map((rawRun, aIdx) => {
      const aObj = expectObject(rawRun, `tasks[${tIdx}].agentRuns[${aIdx}]`);
      const aid = assertRecordId(aObj["id"], `tasks[${tIdx}].agentRuns[${aIdx}].id`);
      if (seenAgentIds.has(aid)) {
        throw new ProjectImportValidationError(`归档存在重复 AgentRun ID: ${aid}`);
      }
      seenAgentIds.add(aid);

      const kind = (aObj["kind"] ?? "subagent") as AgentRunRecord["kind"];
      if (!VALID_AGENT_KINDS.has(kind)) {
        throw new ProjectImportValidationError(
          `tasks[${tIdx}].agentRuns[${aIdx}].kind 非法: ${String(aObj["kind"])}`,
        );
      }
      const runStatus = (aObj["status"] ?? "completed") as AgentRunStatus;
      if (!VALID_AGENT_STATUSES.has(runStatus)) {
        throw new ProjectImportValidationError(
          `tasks[${tIdx}].agentRuns[${aIdx}].status 非法: ${String(aObj["status"])}`,
        );
      }

      return {
        id: aid,
        taskId,
        kind,
        parentAgentId: optionalStringOrNull(aObj["parentAgentId"]),
        possibilityId: optionalStringOrNull(aObj["possibilityId"]),
        possibilityDescription: optionalStringOrNull(aObj["possibilityDescription"]),
        possibilityPath: optionalStringOrNull(aObj["possibilityPath"]),
        derivedFromCreator: optionalStringOrNull(aObj["derivedFromCreator"]),
        round: typeof aObj["round"] === "number" ? aObj["round"] : null,
        model: optionalStringOrNull(aObj["model"]),
        status: runStatus,
        startedAt:
          typeof aObj["startedAt"] === "string" && aObj["startedAt"]
            ? aObj["startedAt"]
            : task.createdAt,
        finishedAt: optionalStringOrNull(aObj["finishedAt"]),
        error: optionalStringOrNull(aObj["error"]),
        factIds: Array.isArray(aObj["factIds"])
          ? aObj["factIds"].filter((x): x is string => typeof x === "string")
          : [],
        spawnedPossibilityIds: Array.isArray(aObj["spawnedPossibilityIds"])
          ? aObj["spawnedPossibilityIds"].filter((x): x is string => typeof x === "string")
          : [],
        claimedGoalIds: Array.isArray(aObj["claimedGoalIds"])
          ? aObj["claimedGoalIds"].filter((x): x is string => typeof x === "string")
          : [],
        messages: Array.isArray(aObj["messages"])
          ? (aObj["messages"] as AgentRunRecord["messages"])
          : [],
      };
    });

    const seenFacts: ExportedSeenFact[] = expectArray(
      entry["seenFacts"] ?? [],
      `tasks[${tIdx}].seenFacts`,
    )
      .map((rawSeen, sIdx) => {
        const sObj = expectObject(rawSeen, `tasks[${tIdx}].seenFacts[${sIdx}]`);
        return {
          agentKey: expectNonEmptyString(
            sObj["agentKey"],
            `tasks[${tIdx}].seenFacts[${sIdx}].agentKey`,
          ),
          factId: expectNonEmptyString(sObj["factId"], `tasks[${tIdx}].seenFacts[${sIdx}].factId`),
          seenAt:
            typeof sObj["seenAt"] === "string" && sObj["seenAt"] ? sObj["seenAt"] : task.createdAt,
        };
      })
      .filter((sf) => taskFactIds.has(sf.factId));

    const progressLog = typeof entry["progressLog"] === "string" ? entry["progressLog"] : undefined;

    return {
      task,
      goals,
      facts,
      possibilities,
      branches,
      refs,
      reflog,
      agentRuns,
      seenFacts,
      ...(progressLog !== undefined ? { progressLog } : {}),
    };
  });

  for (const asset of assets) {
    if (asset.taskId && !seenTaskIds.has(asset.taskId)) {
      throw new ProjectImportValidationError(
        `资产 "${asset.name}" (${asset.id}) 引用了归档中不存在的任务 ${asset.taskId}`,
      );
    }
  }

  const optionsObj =
    root["options"] && typeof root["options"] === "object"
      ? (root["options"] as Record<string, unknown>)
      : {};

  return {
    format: PROJECT_EXPORT_FORMAT,
    version: PROJECT_EXPORT_VERSION,
    schemaVersion:
      typeof root["schemaVersion"] === "number" ? root["schemaVersion"] : SCHEMA_VERSION,
    exportedAt: typeof root["exportedAt"] === "string" ? root["exportedAt"] : now(),
    options: {
      includeAgentRuns: optionsObj["includeAgentRuns"] !== false,
      includeSecrets: optionsObj["includeSecrets"] === true,
      includeProgressLogs: optionsObj["includeProgressLogs"] !== false,
    },
    project,
    assets,
    tasks,
  };
}

function validateProjectSettings(settings: ProjectSettings): void {
  const normalizeOptionalNumber = (
    field:
      | "softTimeBudgetMinutes"
      | "hardTimeBudgetMinutes"
      | "softCostBudgetUsd"
      | "hardCostBudgetUsd"
      | "softTokenBudgetM"
      | "hardTokenBudgetM"
      | "taskTimeBudgetMinutes"
      | "taskCostBudgetUsd"
      | "taskTokenBudgetM"
      | "autoHintAfterMinutes"
      | "autoHintAfterRounds"
      | "autoHintAfterTokensM",
    integerOnly: boolean,
  ): void => {
    if (!(field in settings)) return;
    const raw = (settings as unknown as Record<string, unknown>)[field];
    if (raw === undefined || raw === null) {
      delete settings[field];
      return;
    }
    if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) {
      throw new ProjectImportValidationError(`project.settings.${field} 必须为 >= 0 的数字`);
    }
    settings[field] = integerOnly ? Math.floor(raw) : raw;
  };
  normalizeOptionalNumber("softTimeBudgetMinutes", false);
  normalizeOptionalNumber("hardTimeBudgetMinutes", false);
  normalizeOptionalNumber("softCostBudgetUsd", false);
  normalizeOptionalNumber("hardCostBudgetUsd", false);
  normalizeOptionalNumber("softTokenBudgetM", false);
  normalizeOptionalNumber("hardTokenBudgetM", false);
  normalizeOptionalNumber("taskTimeBudgetMinutes", false);
  normalizeOptionalNumber("taskCostBudgetUsd", false);
  normalizeOptionalNumber("taskTokenBudgetM", false);
  normalizeOptionalNumber("autoHintAfterMinutes", false);
  normalizeOptionalNumber("autoHintAfterRounds", true);
  normalizeOptionalNumber("autoHintAfterTokensM", false);
  const migrated = normalizeLegacyProjectBudgets(settings);
  delete settings.taskTimeBudgetMinutes;
  delete settings.taskCostBudgetUsd;
  delete settings.taskTokenBudgetM;
  Object.assign(settings, migrated);

  if ("possibilitySelectionMode" in settings) {
    const rawMode = (settings as unknown as Record<string, unknown>)["possibilitySelectionMode"];
    if (rawMode === undefined || rawMode === null || rawMode === "") {
      delete settings.possibilitySelectionMode;
    } else if (rawMode !== "llm" && rawMode !== "programmatic_cost") {
      throw new ProjectImportValidationError(
        "project.settings.possibilitySelectionMode 必须为 'llm' 或 'programmatic_cost'",
      );
    }
  }

  const platform = settings.platform;
  if (!platform) return;
  if ("maxContainers" in platform) {
    const rawMax = (platform as unknown as Record<string, unknown>)["maxContainers"];
    if (rawMax === undefined || rawMax === null) {
      platform.maxContainers = undefined;
      return;
    }
    if (typeof rawMax !== "number" || !Number.isFinite(rawMax) || rawMax < 1) {
      throw new ProjectImportValidationError(
        "project.settings.platform.maxContainers 必须为 >= 1 的整数",
      );
    }
    platform.maxContainers = Math.floor(rawMax);
  }
}
