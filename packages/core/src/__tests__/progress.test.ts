import { mkdtempSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ProgressLog } from "../agent/progress-log.ts";
import { createProgressTool } from "../agent/progress-tool.ts";

/**
 * The progress log (spec §3.4, `intent.md`).
 *
 * It is a *process* record, never a fact. Its job: leave a usable scene
 * after a crash, let the supervisor see that work has stalled, and save a
 * successor agent from starting over.
 */
describe("progress log", () => {
  it("appends one block per entry", () => {
    const dir = mkdtempSync(join(tmpdir(), "suisei-progress-"));
    const log = new ProgressLog(dir, () => "2026-01-01 10:00:00");
    log.append({ phase: "recon", goal: "确认 host-A" });
    log.append({
      phase: "recon",
      goal: "确认 host-B",
      excluded: ["SSH 弱口令"],
      evidence: ["artifacts/scan.txt"],
      next: "试 8080",
    });

    const content = readFileSync(log.path, "utf8");
    expect(content).toContain("## 2026-01-01 10:00:00 | recon");
    expect(content).toContain("目标: 确认 host-A");
    expect(content).toContain("已排除: SSH 弱口令");
    expect(content).toContain("证据: artifacts/scan.txt");
    expect(content).toContain("下一步: 试 8080");
    // Appended, not overwritten: both blocks survive.
    expect(content.match(/## /g)).toHaveLength(2);
  });

  it("writes progress.log at the given directory", () => {
    const dir = mkdtempSync(join(tmpdir(), "suisei-progress-"));
    const log = new ProgressLog(dir);
    log.append({ phase: "p", goal: "g" });
    expect(existsSync(join(dir, "progress.log"))).toBe(true);
  });
});

describe("record_progress tool", () => {
  it("writes an entry when invoked", async () => {
    const dir = mkdtempSync(join(tmpdir(), "suisei-progress-tool-"));
    const tool = createProgressTool({ dir, agentKey: "agent-1" });

    const result = await tool.execute(
      "call-1",
      {
        phase: "recon/host-a",
        goal: "确认 Web 服务",
        excluded: ["SSH 弱口令"],
        evidence: ["artifacts/scan.txt"],
        next: "试 /admin",
      },
      undefined,
      undefined,
      undefined as never,
    );

    expect(result.content[0]?.type).toBe("text");
    const content = readFileSync(join(dir, "progress.log"), "utf8");
    expect(content).toContain("recon/host-a");
    expect(content).toContain("确认 Web 服务");
    expect(content).toContain("SSH 弱口令");
  });
});
