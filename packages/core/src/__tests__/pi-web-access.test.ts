import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createSubagentSession, resolvePiWebAccessExtensionPath } from "../agent/pi-runtime.ts";

describe("pi-web-access extension integration", () => {
  it("resolves the bundled pi-web-access extension and registers web tools on DiscoverAgent sessions only", async () => {
    const extPath = resolvePiWebAccessExtensionPath();
    expect(extPath).toBeTruthy();

    const tempDir = mkdtempSync(join(tmpdir(), "suisei-web-access-"));
    try {
      const subagentHandle = await createSubagentSession({
        cwd: tempDir,
        enableWebAccess: true,
        sandbox: {
          dataRoot: tempDir,
          taskRoot: tempDir,
          sharedArtifactsDir: join(tempDir, "artifacts"),
        },
      });
      try {
        const activeTools = subagentHandle.session.getActiveToolNames();
        expect(activeTools).toContain("web_search");
        expect(activeTools).toContain("fetch_content");
        expect(activeTools).toContain("get_search_content");
        expect(activeTools).toContain("bash");
        expect(activeTools).toContain("read");
      } finally {
        subagentHandle.dispose();
      }

      // Structured JSON sessions (`tools: []`, e.g. Planner / Supervisor / Judge / Summarizer)
      // must stay strictly tool-free even if `enableWebAccess` is passed.
      const plannerHandle = await createSubagentSession({
        cwd: tempDir,
        tools: [],
        enableWebAccess: true,
      });
      try {
        expect(plannerHandle.session.getActiveToolNames()).toEqual([]);
      } finally {
        plannerHandle.dispose();
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
