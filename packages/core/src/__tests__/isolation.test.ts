import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Suisei } from "../suisei.ts";

/**
 * Runtime isolation from the repository.
 *
 * Suisei's agents are part of the runtime, not developers working on
 * Suisei. They must not see the repository's own files — the docs, the
 * source, the tests. A developer-facing document (like the plugin authoring
 * guide) must never end up in an agent's context.
 *
 * The isolation is by working directory: every agent runs in its Task
 * workspace, which lives under the data root, outside the repository.
 */
describe("agent working directories", () => {
  const setup = () => {
    const dataRoot = mkdtempSync(join(tmpdir(), "suisei-iso-"));
    const app = new Suisei({
      databasePath: join(dataRoot, "test.db"),
      dataRoot,
    });
    return { app, dataRoot };
  };

  it("puts the discovery workspace outside the repository", () => {
    const { app, dataRoot } = setup();
    const workspace = app.workspaces.workspace("task_x");
    expect(workspace.startsWith(dataRoot)).toBe(true);
    expect(workspace).not.toContain("/suisei/packages");
  });

  it("runs the planner in the Task workspace", async () => {
    const { app } = setup();
    const { LlmPlanner } = await import("../orchestrator/planner.ts");
    const planner = new LlmPlanner({
      resolveCwd: (taskId) => app.workspaces.workspace(taskId),
    });
    // `cwdFor` is internal, but the isolation guarantee depends on it.
    const cwd = (planner as unknown as { cwdFor(id: string): string }).cwdFor("task_x");
    expect(cwd).toBe(app.workspaces.workspace("task_x"));
    expect(cwd).not.toContain("/suisei/packages");
  });

  it("runs the judge in the Task workspace", () => {
    const { app } = setup();
    const judge = app.createJudge("test");
    const cwd = (judge as unknown as { cwdFor(id: string): string }).cwdFor("task_x");
    expect(cwd).toBe(app.workspaces.workspace("task_x"));
    expect(cwd).not.toContain("/suisei/packages");
  });

  it("does not mount developer documentation as a skill", async () => {
    // A `SKILL.md` outside `.agents/skills/` is invisible to Pi — which is
    // what keeps the plugin authoring guide out of the runtime.
    const { createSubagentSession } = await import("../agent/pi-runtime.ts");
    const workspace = mkdtempSync(join(tmpdir(), "suisei-iso-"));
    const handle = await createSubagentSession({ cwd: workspace });
    try {
      const prompt = handle.session.systemPrompt ?? "";
      expect(prompt).not.toContain("suisei-platform-plugin");
    } finally {
      handle.dispose();
    }
  }, 30000);

  it("injects custom systemPrompt into Pi session and isolates per-subagent directories", async () => {
    const { app } = setup();
    const { createSubagentSession } = await import("../agent/pi-runtime.ts");
    const ws1 = app.workspaces.ensureAgentWorkspace("task_iso", "agent_a");
    const ws2 = app.workspaces.ensureAgentWorkspace("task_iso", "agent_b");
    expect(ws1).not.toBe(ws2);
    expect(ws1.startsWith(app.workspaces.workspace("task_iso"))).toBe(true);

    const marker = "SUISEI_DURABLE_SYSTEM_BOUNDARY_RULE";
    const handle = await createSubagentSession({ cwd: ws1, systemPrompt: marker });
    try {
      const prompt = handle.session.systemPrompt ?? "";
      expect(prompt).toContain(marker);
    } finally {
      handle.dispose();
    }
  }, 30000);
});
