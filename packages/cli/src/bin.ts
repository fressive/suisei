#!/usr/bin/env node
import { Suisei } from "@suisei/core";
import { loadConfig } from "./config.ts";
import { createMentionsChecker } from "./checkers.ts";
import { registerCtfPlatform } from "./plugins/ctf-platform.ts";

/**
 * The Suisei CLI.
 *
 * Commands:
 *   project create <title>          create a project
 *   project list                     list projects
 *   task create <project-id> <title> create a task with goals
 *   task list [project-id]           list tasks
 *   task show <task-id>              show a task's graph summary
 *   task run <task-id>               run the main agent loop on a task
 *   goal check <task-id> <goal-id>   manually trigger a Goal's checker
 *   serve [--port N] [--host H]      serve the API and the web app
 *
 * Flags:
 *   --goal "<description>"    (task create) add a Goal; repeatable
 *   --criteria "<text>"      (task create) judgment criteria for a Goal
 *   --checker <name>         (task create) checker name
 *   --kind <kind>            (task create) programmatic | llm | manual
 */

const args = process.argv.slice(2);
const command = args[0];

function flag(name: string): string | undefined {
  const index = args.indexOf(`--${name}`);
  if (index === -1) return undefined;
  const value = args[index + 1];
  return value && !value.startsWith("--") ? value : undefined;
}

function flags(name: string): string[] {
  const values: string[] = [];
  args.forEach((arg, index) => {
    if (arg === `--${name}`) {
      const value = args[index + 1];
      if (value && !value.startsWith("--")) values.push(value);
    }
  });
  return values;
}

function usage(): void {
  console.error(`suisei — 自动化渗透测试框架

用法:
  suisei project create <title>
  suisei project list
  suisei platform fetch [--url <平台API>] [--token <token>] [--project <project-id>]
  suisei task create <project-id> <title> [--goal "<描述>" ...] [--kind programmatic|llm|manual] [--checker <name>] [--criteria "<标准>"]
  suisei task list [project-id]
  suisei task show <task-id>
  suisei task run <task-id> [--rounds N]
  suisei goal check <task-id> <goal-id> [--result "<结果>"] [--detail "<复现细节>"]
  suisei serve [--port N] [--host H]

环境变量:
  SUISEI_HOME       数据目录 (默认 ~/.suisei)
  SUISEI_DB         数据库文件路径
  SUISEI_AGENT_MODEL / SUISEI_PLANNER_MODEL / SUISEI_JUDGE_MODEL
  SUISEI_PORT / SUISEI_HOST
  CTF_API_URL / CTF_API_TOKEN / CTF_TEAM_ID   平台插件`);
}

async function main(): Promise<number> {
  const config = loadConfig();
  const app = new Suisei({
    databasePath: config.databasePath,
    dataRoot: config.dataRoot,
    ...(config.agentModel ? { agentModel: config.agentModel } : {}),
    ...(config.plannerModel ? { plannerModel: config.plannerModel } : {}),
    ...(config.judgeModel ? { judgeModel: config.judgeModel } : {}),
    ...(config.provider ? { provider: config.provider } : {}),
    ...(config.webRoot ? { webRoot: config.webRoot } : {}),
  });

  // Register the built-in checkers, so a programmatic Goal works out of the
  // box. Platform-specific checkers come from plugins.
  app.checkerRegistry.register(createMentionsChecker("mentions-ssh", "ssh"));
  app.checkerRegistry.register(
    createMentionsChecker("mentions-http", "http web 服务器 服务 banner"),
  );

  try {
    switch (command) {
      case "project": {
        const sub = args[1];
        if (sub === "create") {
          const title = args[2];
          if (!title) {
            usage();
            return 1;
          }
          const project = app.graph.createProject(title);
          console.log(`已创建项目 ${project.id}: ${project.title}`);
          return 0;
        }
        if (sub === "list") {
          const projects = app.graph.listProjects();
          if (projects.length === 0) {
            console.log("(还没有项目)");
            return 0;
          }
          for (const project of projects) {
            const tasks = app.graph.listTasks(project.id);
            console.log(`${project.id}  ${project.title}  (${tasks.length} 个任务)`);
          }
          return 0;
        }
        usage();
        return 1;
      }

      case "platform": {
        const sub = args[1];
        if (sub === "fetch") {
          const baseUrl = flag("url") ?? process.env["CTF_API_URL"];
          const token = flag("token") ?? process.env["CTF_API_TOKEN"];
          if (!baseUrl || !token) {
            console.error("需要 --url 和 --token，或设置 CTF_API_URL / CTF_API_TOKEN");
            return 1;
          }
          const projectId = flag("project");
          const project = projectId ? app.graph.getProject(projectId) : app.graph.listProjects()[0];
          if (!project) {
            console.error("没有可用的项目，先运行 `suisei project create`");
            return 1;
          }

          const plugin = registerCtfPlatform(app.plugins, {
            baseUrl,
            token,
            ...(process.env["CTF_TEAM_ID"] ? { teamId: process.env["CTF_TEAM_ID"] } : {}),
          });
          // The platform's submit API doubles as its checker.
          app.checkerRegistry.register(plugin.asChecker());

          const specs = await plugin.fetchTasks();
          console.log(`从平台获取到 ${specs.length} 个任务`);
          for (const spec of specs) {
            const task = app.graph.createTask({
              projectId: project.id,
              title: spec.title,
              origin: spec.origin,
              goals: spec.goals.map((goal) => ({
                description: goal.description,
                checkerKind: goal.checkerKind,
                checkerName: goal.checkerName ?? null,
                criteria: goal.criteria ?? "",
              })),
            });
            // Register the challenge's assets and initial Facts.
            const discovered = await plugin.discoverAssets(spec);
            for (const asset of discovered.assets) {
              const created = app.graph.createAsset({
                projectId: project.id,
                kind: asset.kind,
                name: asset.name,
                ...(asset.meta ? { meta: asset.meta } : {}),
              });
              for (const fact of discovered.facts) {
                app.graph.addFact({
                  taskId: task.id,
                  content: fact.content,
                  path: fact.path,
                  assetId: created.id,
                  origin: fact.origin ?? "external",
                });
              }
            }
            console.log(`  ${task.id}  ${task.title}`);
          }
          return 0;
        }
        usage();
        return 1;
      }

      case "task": {
        const sub = args[1];
        if (sub === "create") {
          const projectId = args[2];
          const title = args[3];
          if (!projectId || !title) {
            usage();
            return 1;
          }
          if (!app.graph.getProject(projectId)) {
            console.error(`项目 ${projectId} 不存在`);
            return 1;
          }
          const goalDescriptions = flags("goal");
          const kind = (flag("kind") ?? "manual") as "programmatic" | "llm" | "manual";
          const checkerName = flag("checker") ?? null;
          const criteria = flag("criteria") ?? "";

          const task = app.graph.createTask({
            projectId,
            title,
            origin: flag("origin") ?? title,
            goals: goalDescriptions.map((description) => ({
              description,
              checkerKind: kind,
              checkerName,
              criteria,
            })),
          });
          console.log(`已创建任务 ${task.id}: ${task.title}`);
          for (const goal of app.graph.listGoals(task.id)) {
            console.log(`  goal ${goal.id}: ${goal.description}`);
          }
          return 0;
        }
        if (sub === "list") {
          const tasks = app.graph.listTasks(args[2]);
          if (tasks.length === 0) {
            console.log("(还没有任务)");
            return 0;
          }
          for (const task of tasks) {
            const goals = app.graph.listGoals(task.id);
            const done = goals.filter((g) => g.satisfied).length;
            console.log(
              `${task.id}  ${task.title}  [${task.status}]  goals ${done}/${goals.length}`,
            );
          }
          return 0;
        }
        if (sub === "show") {
          const taskId = args[2];
          if (!taskId) {
            usage();
            return 1;
          }
          const graph = app.graph.getGraph(taskId);
          console.log(`任务: ${graph.facts.length > 0 ? "" : ""}${taskId}`);
          console.log(`\nGoals:`);
          for (const goal of graph.goals) {
            console.log(
              `  ${goal.satisfied ? "✓" : "○"} ${goal.id}  ${goal.description} (${goal.checkerKind})`,
            );
          }
          console.log(`\nFacts (${graph.facts.length}):`);
          for (const fact of graph.facts) {
            console.log(`  ${fact.path}  ${fact.content}`);
          }
          console.log(`\nPossibilities (${graph.possibilities.length}):`);
          for (const possibility of graph.possibilities) {
            const state = possibility.toFactId
              ? `→ ${possibility.toFactId.slice(0, 8)}`
              : possibility.toGoalId
                ? `→ goal ${possibility.toGoalId}`
                : possibility.owner
                  ? `进行中 (${possibility.owner})`
                  : "未认领";
            console.log(`  ${possibility.description}  [${state}]`);
          }
          return 0;
        }
        if (sub === "run") {
          const taskId = args[2];
          if (!taskId) {
            usage();
            return 1;
          }
          const rounds = Number(flag("rounds") ?? "5");
          console.log(`开始运行任务 ${taskId} (最多 ${rounds} 轮)`);
          const summary = await app.taskRunner.run(taskId);
          console.log(
            `\n完成: ${summary.rounds} 轮, 新增 ${summary.factsAdded} 条事实, ` +
              `${summary.possibilitiesDeclared} 条新方向, ` +
              `已满足 goal: ${summary.goalsSatisfied.join(", ") || "无"}`,
          );
          const task = app.graph.getTask(taskId);
          console.log(`任务状态: ${task?.status}`);
          return summary.completed ? 0 : 1;
        }
        usage();
        return 1;
      }

      case "goal": {
        const sub = args[1];
        if (sub === "check") {
          const taskId = args[2];
          const goalId = args[3];
          if (!taskId || !goalId) {
            usage();
            return 1;
          }
          const outcome = await app.checker.check({
            taskId,
            goalId,
            result: flag("result") ?? flag("candidate") ?? "",
            ...(flag("detail") ? { detail: flag("detail") as string } : {}),
          });
          console.log(`判定: ${outcome.passed ? "通过" : "未通过"} — ${outcome.reason}`);
          console.log(`已记录判定事实: ${outcome.fact.id}`);
          return outcome.passed ? 0 : 1;
        }
        usage();
        return 1;
      }

      case "serve": {
        const port = Number(flag("port") ?? config.port);
        const host = flag("host") ?? config.host;
        const { port: actual } = await app.serve(port, host);
        console.log(`Suisei 已启动: http://${host}:${actual}`);
        console.log(`  数据库: ${config.databasePath}`);
        console.log(`  数据目录: ${config.dataRoot}`);
        // Keep the process alive.
        await new Promise(() => undefined);
        return 0;
      }

      default:
        usage();
        return 1;
    }
  } finally {
    await app.close();
  }
}

main()
  .then((code) => process.exit(code))
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
