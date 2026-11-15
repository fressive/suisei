#!/usr/bin/env node
/**
 * Backfill causal edges for orphaned Facts.
 *
 * A Task whose Facts have no Possibility is a Task whose reasoning never
 * entered the graph. Two causes, both now fixed going forward:
 *
 *  1. an agent's direction cited a fact from the same turn and was dropped
 *     because the validation ran before the write
 *  2. a Task was created by a platform sync, which writes Facts but never
 *     declares a Possibility
 *
 * This script re-derives the edges for those Tasks. It uses the same model
 * the agents use, and it is deliberately conservative: it only adds edges it
 * can justify, and it never rewrites existing ones.
 *
 *   node --experimental-strip-types scripts/backfill-edges.ts [--dry-run] [--task <id>]
 */

import { Suisei } from "@suisei/core";
import { createSubagentSession, runPrompt } from "@suisei/core";
import type { Fact } from "@suisei/core";

/** The shape the model is asked to produce. */
interface Derivation {
  /** The fact that was derived. */
  to: string;
  /** The facts it was derived from. */
  from: string[];
  /** What the derivation establishes. */
  description: string;
  /** A namespace label for the direction. */
  path: string;
}

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const onlyTask = args.includes("--task") ? args[args.indexOf("--task") + 1] : undefined;

const SUISEI_HOME = process.env["SUISEI_HOME"] ?? `${process.env.HOME}/.suisei`;
const DB_PATH = process.env["SUISEI_DB"] ?? `${SUISEI_HOME}/suisei.db`;

async function main(): Promise<void> {
  // This script writes to the graph. Pointing it at the wrong database would
  // corrupt a real run's history, so the target has to be named explicitly
  // unless it is the default one and `--dry-run` is not set.
  const isDefault = DB_PATH === `${SUISEI_HOME}/suisei.db`;
  if (!dryRun && isDefault && !args.includes("--yes")) {
    console.error(
      [
        `将写入默认数据库: ${DB_PATH}`,
        "",
        "这是一次写操作，会给已有任务补充因果边。",
        "确认无误请加 --yes，或用 SUISEI_DB 指定其他数据库。",
        "只想看结果请加 --dry-run。",
      ].join("\n"),
    );
    process.exit(1);
  }

  const app = new Suisei({
    databasePath: DB_PATH,
    dataRoot: SUISEI_HOME,
    log: (level, message) => console.error(`[${level}] ${message}`),
  });

  try {
    const tasks = app.graph.listTasks().filter((task) => {
      if (onlyTask) return task.id === onlyTask;
      const graph = app.graph.getGraph(task.id);
      // Tasks with facts but no possibility at all, plus tasks whose facts
      // are mostly unconnected — the second group is where an agent's
      // reasoning was lost, so it needs backfilling too.
      if (graph.facts.length === 0) return false;
      if (graph.possibilities.length === 0) return true;
      const connected = new Set<string>();
      for (const possibility of graph.possibilities) {
        for (const source of possibility.sources ?? []) connected.add(source);
        if (possibility.toFactId) connected.add(possibility.toFactId);
        for (const target of possibility.targets ?? []) connected.add(target);
      }
      return connected.size < graph.facts.length / 2;
    });

    console.error(`找到 ${tasks.length} 个无因果边的任务`);

    let totalEdges = 0;
    for (const task of tasks) {
      const graph = app.graph.getGraph(task.id);
      const facts = graph.facts;
      if (facts.length === 0) continue;

      // The facts that already have edges, so the model does not repeat them.
      const connected = new Set<string>();
      for (const possibility of graph.possibilities) {
        for (const source of possibility.sources ?? []) connected.add(source);
        if (possibility.toFactId) connected.add(possibility.toFactId);
        for (const target of possibility.targets ?? []) connected.add(target);
      }

      const derivations = await derive(facts, connected);
      if (derivations.length === 0) {
        console.error(`  ${task.title}: 没有可推导的关系`);
        continue;
      }

      if (dryRun) {
        console.error(`  ${task.title}: 将新增 ${derivations.length} 条边（dry-run）`);
        for (const derivation of derivations) {
          console.error(
            `    ${derivation.from.map((f) => f.slice(0, 8)).join(",")} -> ${derivation.to.slice(0, 8)}  ${derivation.description}`,
          );
        }
        totalEdges += derivations.length;
        continue;
      }

      for (const derivation of derivations) {
        try {
          const declared = app.graph.declarePossibility({
            taskId: task.id,
            description: derivation.description,
            from: derivation.from,
            path: derivation.path,
            creator: "backfill",
          });
          app.graph.concludePossibility({
            possibilityId: declared.id,
            factId: derivation.to,
          });
          totalEdges += 1;
        } catch (error) {
          console.error(
            `  ${task.title}: 边写入失败 (${derivation.description}): ${String(error)}`,
          );
        }
      }
      console.error(`  ${task.title}: 新增 ${derivations.length} 条边`);
    }

    console.error(`\n共新增 ${totalEdges} 条边${dryRun ? "（dry-run，未写入）" : ""}`);
  } finally {
    await app.close();
  }
}

/**
 * Ask the model which facts were derived from which.
 *
 * The prompt gives it the task's facts and asks for a dependency list — the
 * same structure the agents produce, minus the exploration.
 */
async function derive(facts: Fact[], alreadyConnected: Set<string>): Promise<Derivation[]> {
  const handle = await createSubagentSession({
    cwd: process.cwd(),
    tools: [],
  });
  try {
    const listing = facts
      .map(
        (fact) =>
          `- \`${fact.id}\` (${fact.path})${
            alreadyConnected.has(fact.id) ? " [已有边]" : ""
          }: ${fact.content}`,
      )
      .join("\n");

    const prompt = [
      "下面是一道渗透测试题目的事实列表。它们是**按时间顺序**记录的。",
      "",
      "请判断哪些事实是从其他事实推导出来的 —— 也就是，后一条的结论依赖于前一条的观察。",
      "",
      "规则：",
      "- 只在有明确依赖关系时才建立推导。仅仅同属一个主题不算。",
      "- `from` 可以有多条：多条事实共同支撑一个结论。",
      "- 每个结论只推导一次，不要重复。",
      "- 时间上更早的事实才可能是来源。",
      "- 如果两条事实之间没有依赖关系，就不要为它们建边。",
      ...(alreadyConnected.size > 0
        ? ["- 图里已有的边不要重复建立。下面标了 [已有边] 的事实已经有了推导关系。"]
        : []),
      "",
      "## 事实列表",
      "",
      listing,
      "",
      "## 输出",
      "",
      "只输出 JSON：",
      "",
      "```json",
      "{",
      '  "derivations": [',
      '    { "to": "<结论事实的完整 id>", "from": ["<来源事实的完整 id>"], "description": "<这个推导确立了什么>", "path": "<命名空间标签>" }',
      "  ]",
      "}",
      "```",
      "",
      "没有依赖关系就返回空数组。",
    ].join("\n");

    const text = await runPrompt(handle, prompt);
    const parsed = parseDerivation(text);
    if (!parsed) {
      console.error("  解析失败");
      return [];
    }
    return parsed;
  } finally {
    handle.dispose();
  }
}

function parseDerivation(text: string): Derivation[] | undefined {
  const match = /\{[\s\S]*\}/.exec(text);
  if (!match) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(match[0]);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object") return undefined;
  const list = (parsed as Record<string, unknown>)["derivations"];
  if (!Array.isArray(list)) return [];

  const derivations: Derivation[] = [];
  for (const entry of list) {
    if (!entry || typeof entry !== "object") continue;
    const item = entry as Record<string, unknown>;
    const to = typeof item["to"] === "string" ? item["to"] : "";
    const from = Array.isArray(item["from"])
      ? item["from"].filter((v): v is string => typeof v === "string")
      : [];
    const description = typeof item["description"] === "string" ? item["description"] : "";
    if (!to || from.length === 0 || !description) continue;
    derivations.push({
      to,
      from,
      description,
      path: typeof item["path"] === "string" ? item["path"] : "",
    });
  }
  return derivations;
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
