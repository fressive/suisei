import { mkdirSync } from "node:fs";
import { join } from "node:path";

/**
 * Workspace layout (spec §3.4).
 *
 *   <data_root>/
 *     tasks/
 *       <task-id>/
 *         workspace/    ← Task workspace root (used by Planner / Judge)
 *           <agent>/    ← isolated per-Subagent cwd so parallel agents never clobber scripts
 *         progress.log  ← progress file (appended in real time)
 *         artifacts/    ← shared durable outputs: scan results, dumps
 *
 * Different Tasks' workspaces are mutually invisible. Shared assets are
 * referenced through the `assets` table, never through the filesystem.
 */

function sanitizeSegment(segment: string): string {
  const clean = segment.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^\.+/, "");
  return clean || "agent";
}

export class WorkspaceManager {
  private readonly dataRoot: string;

  constructor(dataRoot: string) {
    this.dataRoot = dataRoot;
  }

  /** Base data root directory managed by this workspace manager. */
  getDataRoot(): string {
    return this.dataRoot;
  }

  /** Root directory for a Task. */
  taskRoot(taskId: string): string {
    return join(this.dataRoot, "tasks", taskId);
  }

  /** The shared workspace directory for a Task. */
  workspace(taskId: string): string {
    return join(this.taskRoot(taskId), "workspace");
  }

  /** Isolated working directory for a specific Subagent run inside a Task. */
  agentWorkspace(taskId: string, agentKey: string): string {
    return join(this.workspace(taskId), sanitizeSegment(agentKey));
  }

  /** Where large outputs go. */
  artifacts(taskId: string): string {
    return join(this.taskRoot(taskId), "artifacts");
  }

  /** The progress file path. */
  progressLog(taskId: string): string {
    return join(this.taskRoot(taskId), "progress.log");
  }

  /** Create the directory tree for a Task. */
  ensure(taskId: string): string {
    const workspace = this.workspace(taskId);
    mkdirSync(workspace, { recursive: true });
    mkdirSync(this.artifacts(taskId), { recursive: true });
    return workspace;
  }

  /** Directory holding per-Subagent persisted Pi session transcripts for resume across soft-budget rotation. */
  sessions(taskId: string): string {
    return join(this.taskRoot(taskId), "sessions");
  }

  /** Deterministic Pi session JSONL path for a Subagent run within a Task. */
  agentSessionFile(taskId: string, agentKey: string): string {
    return join(this.sessions(taskId), `${sanitizeSegment(agentKey)}.jsonl`);
  }

  /** Create the sessions subdirectory if it does not exist yet. */
  ensureSessionDir(taskId: string): string {
    const dir = this.sessions(taskId);
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  /**
   * Create an isolated workspace + local `artifacts/` directory for one Subagent
   * so concurrent agents cannot overwrite each other's temporary scripts or PoCs.
   */
  ensureAgentWorkspace(taskId: string, agentKey: string): string {
    this.ensure(taskId);
    this.ensureSessionDir(taskId);
    const agentDir = this.agentWorkspace(taskId, agentKey);
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(join(agentDir, "artifacts"), { recursive: true });
    return agentDir;
  }

  /** Create the artifacts subdirectory if it does not exist yet. */
  ensureArtifacts(taskId: string): string {
    const artifacts = this.artifacts(taskId);
    mkdirSync(artifacts, { recursive: true });
    return artifacts;
  }
}
