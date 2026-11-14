/**
 * Full-loop end-to-end test.
 *
 * Exercises the whole chain with a real model: planner → Possibility →
 * discovery-agent → structured output → validated Fact → checker → Goal
 * sealed → Task completed.
 *
 * Needs credentials, so it is a script rather than a unit test.
 *
 *   node --experimental-strip-types src/__tests__/e2e-loop.ts
 */

import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Suisei } from "../suisei.ts";
import type { GoalChecker } from "../checker/types.ts";

async function main(): Promise<void> {
  const dataRoot = mkdtempSync(join(tmpdir(), "suisei-loop-"));
  const app = new Suisei({
    databasePath: join(dataRoot, "test.db"),
    dataRoot,
    log: (level, message) => console.error(`[${level}] ${message}`),
  });

  // A programmatic checker that passes when a Fact mentions the answer.
  const checker: GoalChecker = {
    name: "mentions-ssh",
    async verify(ctx) {
      const hit = ctx.facts.find((fact) => /SSH|ssh/i.test(fact.content));
      return hit
        ? { passed: true, reason: `事实 ${hit.id.slice(0, 8)} 提到 SSH` }
        : { passed: false, reason: "没有任何事实提到 SSH" };
    },
  };
  app.checkerRegistry.register(checker);

  try {
    const project = app.graph.createProject("Loop Test");
    const task = app.graph.createTask({
      projectId: project.id,
      title: "确认 127.0.0.1:22 是否运行 SSH",
      origin: "目标 127.0.0.1 的 22 端口",
      goals: [
        {
          description: "确认 127.0.0.1:22 是否运行 SSH 服务",
          checkerKind: "programmatic",
          checkerName: "mentions-ssh",
          criteria: "存在一条明确提到 SSH 的事实",
        },
      ],
    });
    console.log(`task: ${task.id}`);

    const summary = await app.taskRunner.run(task.id);

    console.log("\n=== summary ===");
    console.log("rounds:", summary.rounds);
    console.log("factsAdded:", summary.factsAdded);
    console.log("possibilitiesDeclared:", summary.possibilitiesDeclared);
    console.log("goalsSatisfied:", summary.goalsSatisfied);
    console.log("completed:", summary.completed);

    const graph = app.graph.getGraph(task.id);
    console.log("\n=== facts ===");
    for (const fact of graph.facts) {
      console.log(`  [${fact.path}] ${fact.content}`);
    }
    console.log("\n=== possibilities ===");
    for (const possibility of graph.possibilities) {
      console.log(
        `  ${possibility.description} → ${
          possibility.toFactId
            ? `fact:${possibility.toFactId.slice(0, 8)}`
            : possibility.toGoalId
              ? `goal:${possibility.toGoalId}`
              : "未结案"
        } (owner=${possibility.owner ?? "无"})`,
      );
    }

    const goal = graph.goals[0];
    console.log(
      `\ngoal satisfied: ${goal?.satisfied} (sealed by ${goal?.satisfiedByFactId?.slice(0, 8) ?? "-"})`,
    );

    const progressPath = app.workspaces.progressLog(task.id);
    if (existsSync(progressPath)) {
      console.log("\n=== progress log ===");
      console.log(readFileSync(progressPath, "utf8"));
    }

    if (!summary.completed) {
      console.error("\nFAILED: the task did not complete");
      process.exitCode = 1;
    } else {
      console.log("\nOK: full loop completed — goal sealed, task completed");
    }
  } finally {
    await app.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
