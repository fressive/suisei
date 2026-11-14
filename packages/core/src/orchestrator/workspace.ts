import { mkdirSync } from "node:fs";
import { join } from "node:path";

/**
 * Workspace layout (spec §3.4).
 *
 *   <data_root>/
 *     tasks/
 *       <task-id>/
 *         workspace/    ← Pi's cwd, the Subagent's home
 *         progress.log  ← progress file (appended in real time)
 *         artifacts/    ← large outputs: scan results, dumps
 *
 * Different Tasks' workspaces are mutually invisible. Shared assets are
 * referenced through the `assets` table, never through the filesystem.
 */

export class WorkspaceManager {
  private readonly dataRoot: string;

  constructor(dataRoot: string) {
    this.dataRoot = dataRoot;
  }

  /** Root directory for a Task. */
  taskRoot(taskId: string): string {
    return join(this.dataRoot, "tasks", taskId);
  }

  /** The directory a Subagent runs in. */
  workspace(taskId: string): string {
    return join(this.taskRoot(taskId), "workspace");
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

  /** Create the artifacts subdirectory if it does not exist yet. */
  ensureArtifacts(taskId: string): string {
    const artifacts = this.artifacts(taskId);
    mkdirSync(artifacts, { recursive: true });
    return artifacts;
  }
}
