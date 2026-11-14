/**
 * End-to-end smoke test.
 *
 * Runs a real Task through the real orchestration loop against the real Pi
 * SDK, with a real model. This is the check that the whole thing works —
 * not just that its pieces are individually correct.
 *
 * Skipped unless SUISEI_E2E=1, because it needs credentials and costs money.
 *
 *   SUISEI_E2E=1 node --experimental-strip-types src/__tests__/e2e.ts
 */

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Suisei } from "../suisei.ts";

async function main(): Promise<void> {
  const dataRoot = mkdtempSync(join(tmpdir(), "suisei-e2e-"));
  const app = new Suisei({
    databasePath: join(dataRoot, "test.db"),
    dataRoot,
    log: (level, message) => console.error(`[${level}] ${message}`),
  });

  try {
    // --- Set up ------------------------------------------------------------
    const project = app.graph.createProject("E2E Project");
    const task = app.graph.createTask({
      projectId: project.id,
      title: "分析 localhost:22 是否有 SSH 服务",
      origin: "目标 127.0.0.1，探测 SSH 服务",
      goals: [
        {
          description: "确认 127.0.0.1 是否运行 SSH 服务",
          checkerKind: "manual",
          criteria: "存在一条 Fact 明确说明探测结果",
        },
      ],
    });
    console.log(`task: ${task.id}`);

    // A seed Fact, so the agent has something to build on.
    const seed = app.graph.addFact({
      taskId: task.id,
      content: "已知目标为 127.0.0.1，需要确认其开放的端口",
      path: "recon/127.0.0.1",
      origin: "external",
    });
    console.log(`seed fact: ${seed?.id}`);

    // Declare the exploration direction.
    const possibility = app.graph.declarePossibility({
      taskId: task.id,
      description: "使用 bash 工具探测 127.0.0.1 的 22 端口，确认 SSH 服务是否存在",
      from: [seed!.id],
      path: "recon/127.0.0.1",
    });
    console.log(`possibility: ${possibility.id}`);

    // --- Dispatch ----------------------------------------------------------
    const [withSources] = app.graph.listPossibilities(task.id);
    const result = await app.orchestrator.dispatch({
      taskId: task.id,
      possibility: withSources!,
    });

    console.log("\n=== result ===");
    console.log("committed:", result.committed.length);
    console.log("rejected:", result.rejected.length);
    console.log("newPossibilities:", result.newPossibilities.length);
    console.log("error:", result.error ?? "(none)");
    console.log("timedOut:", result.timedOut);

    for (const fact of result.committed) {
      console.log(`  fact [${fact.path}] ${fact.content}`);
    }
    for (const rejection of result.rejected) {
      console.log(`  REJECTED: ${rejection.reason} — ${rejection.content}`);
    }

    // --- Verify the graph grew ---------------------------------------------
    const graph = app.graph.getGraph(task.id);
    console.log("\n=== graph ===");
    console.log("facts:", graph.facts.length);
    console.log("possibilities:", graph.possibilities.length);

    const concluded = graph.possibilities.find((p) => p.id === possibility.id);
    console.log("possibility concluded:", Boolean(concluded?.toFactId));

    // The progress log should exist.
    const progressPath = app.workspaces.progressLog(task.id);
    const { existsSync, readFileSync } = await import("node:fs");
    console.log(
      "progress log exists:",
      existsSync(progressPath),
      existsSync(progressPath) ? `(${readFileSync(progressPath, "utf8").length} bytes)` : "",
    );

    if (result.committed.length === 0) {
      console.error("\nFAILED: the agent produced no facts");
      process.exitCode = 1;
    } else {
      console.log("\nOK: the agent explored, and facts landed in the graph");
    }
  } finally {
    await app.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
