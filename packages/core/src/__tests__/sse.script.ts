/**
 * SSE stream verification.
 *
 * Confirms that graph events reach a connected client as incremental frames
 * (spec §8.3) — the server pushes deltas, not the whole graph.
 */

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Suisei } from "../suisei.ts";

async function main(): Promise<void> {
  const dataRoot = mkdtempSync(join(tmpdir(), "suisei-sse-"));
  const app = new Suisei({
    databasePath: join(dataRoot, "test.db"),
    dataRoot,
  });

  try {
    const project = app.graph.createProject("SSE");
    const task = app.graph.createTask({
      projectId: project.id,
      title: "T",
      origin: "origin",
      goals: [{ description: "g", checkerKind: "manual" }],
    });

    const { port } = await app.serve(0, "127.0.0.1");

    // Connect a client.
    const response = await fetch(`http://127.0.0.1:${port}/api/tasks/${task.id}/events`);
    const reader = response.body?.getReader();
    if (!reader) throw new Error("no response body");

    const decoder = new TextDecoder();
    let buffer = "";

    // Read the connect preamble.
    const preamble = await reader.read();
    buffer += decoder.decode(preamble.value, { stream: true });
    console.log("preamble:", JSON.stringify(buffer.trim()));

    // Now mutate the graph from the same process.
    app.graph.addFact({
      taskId: task.id,
      content: "SSE 验证事实",
      path: "recon/test",
    });
    app.graph.declarePossibility({
      taskId: task.id,
      description: "SSE 验证方向",
      from: [app.graph.listFacts(task.id).find((f) => f.content === "SSE 验证事实")!.id],
    });

    // Read frames until we see both event types.
    const deadline = Date.now() + 5000;
    const seen: string[] = [];
    while (Date.now() < deadline && seen.length < 2) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
      for (const line of buffer.split("\n")) {
        if (line.startsWith("data: ")) {
          const event = JSON.parse(line.slice(6)) as { type: string };
          if (!seen.includes(event.type)) seen.push(event.type);
        }
      }
    }
    await reader.cancel();

    console.log("events received:", seen);
    if (seen.includes("fact_added") && seen.includes("possibility_added")) {
      console.log("\nOK: incremental graph events reached the SSE client");
    } else {
      console.error("\nFAILED: expected fact_added and possibility_added");
      process.exitCode = 1;
    }
  } finally {
    await app.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
