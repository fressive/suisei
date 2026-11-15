/**
 * End-to-end verification of the `submit_result` tool path.
 *
 * Runs a real Task with a real model and a real checker. The agent is
 * expected to call `submit_result` mid-exploration; the main agent then
 * commits the verdict and seals the Goal.
 *
 * Needs credentials, so it is a script rather than a unit test.
 *
 *   node --experimental-strip-types src/__tests__/e2e-submit.script.ts
 */

import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Suisei } from "../suisei.ts";
import type { GoalChecker } from "../checker/types.ts";

async function main(): Promise<void> {
  const dataRoot = mkdtempSync(join(tmpdir(), "suisei-submit-"));
  const app = new Suisei({
    databasePath: join(dataRoot, "test.db"),
    dataRoot,
    log: (level, message) => console.error(`[${level}] ${message}`),
  });

  // A checker that judges the *result*: it passes when the result mentions
  // SSH. This is the shape a real checker has — CTF submits the flag,
  // pentest re-tests the vulnerability.
  const checker: GoalChecker = {
    name: "mentions-ssh",
    async verify(ctx) {
      const result = ctx.result || ctx.candidate || "";
      const hit = /ssh/i.test(result);
      return {
        passed: hit,
        reason: hit
          ? `结果 "${result.slice(0, 60)}" 表明 SSH 服务存在`
          : `结果 "${result.slice(0, 60)}" 未表明 SSH 服务存在`,
      };
    },
  };
  app.checkerRegistry.register(checker);

  try {
    const project = app.graph.createProject("Submit Test");
    const task = app.graph.createTask({
      projectId: project.id,
      title: "确认 127.0.0.1:22 是否运行 SSH",
      origin: "目标 127.0.0.1 的 22 端口",
      goals: [
        {
          description: "确认 127.0.0.1:22 是否运行 SSH 服务",
          checkerKind: "programmatic",
          checkerName: "mentions-ssh",
          criteria: "提交的结果需要表明 SSH 服务",
        },
      ],
    });
    console.log(`task: ${task.id}`);

    const summary = await app.taskRunner.run(task.id);

    console.log("\n=== summary ===");
    console.log("rounds:", summary.rounds);
    console.log("factsAdded:", summary.factsAdded);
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
        }`,
      );
    }

    const progressPath = app.workspaces.progressLog(task.id);
    if (existsSync(progressPath)) {
      console.log("\n=== progress log ===");
      console.log(readFileSync(progressPath, "utf8"));
    }

    const goal = graph.goals[0];
    if (!summary.completed) {
      console.error("\nFAILED: the task did not complete");
      process.exitCode = 1;
    } else {
      console.log(`\nOK: goal sealed via the submit_result tool`);
      console.log(`   sealed by fact: ${goal?.satisfiedByFactId?.slice(0, 8)}`);
    }
  } finally {
    await app.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
