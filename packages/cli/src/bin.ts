#!/usr/bin/env node
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  buildProjectExportFilename,
  buildProjectMetrics,
  compareProjectMetrics,
  formatComparisonMarkdown,
  formatProjectMetricsMarkdown,
  CONFIG_SECTIONS,
  loadConfigPayloadFromEnv,
  loadGlobalConfigPayloadFromEnv,
  probeIsolationLayer,
  recordContainerAddresses,
  renderAsset,
  serializeProjectBundle,
  Suisei,
  syncPlatformTasks,
  type ImportConflictStrategy,
  type InputPlugin,
  type NekozukiLookupMode,
  type OutputPlugin,
  type VollectionLookupMode,
} from "@suisei/core";
import { loadConfig } from "./config.ts";
import { createMentionsChecker } from "./checkers.ts";
import { installCrashHandlers } from "./crash-handlers.ts";
import { ctfPlatformProvider, registerCtfPlatform } from "./plugins/ctf-platform.ts";
import { registerTsecBenchmark, tsecBenchmarkProvider } from "./plugins/tsec-benchmark.ts";

/**
 * The Suisei CLI.
 *
 * Commands:
 *   project create <title>          create a project
 *   project list                     list projects
 *   project export <project-id>      export project archive (.json / .json.gz)
 *   project import <file>            import project archive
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

/**
 * A boolean switch, e.g. `--yes`.
 *
 * `flag()` reads the value *after* the flag, which a bare switch does not
 * have — so a switch needs its own helper.
 */
function switchFlag(name: string): boolean {
  return args.includes(`--${name}`);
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
  suisei project export <project-id> [--out <file>] [--gzip] [--no-agents] [--no-progress] [--include-secrets]
  suisei project import <file> [--on-conflict copy|clone|replace|fail] [--title "<名称>"] [--no-agents] [--no-progress] [--strip-secrets]
  suisei project metrics <project-id> [--compare <candidate-project-id>] [--exclude-infra] [--exclude-unsolved] [--format md|json]
                         # --exclude-infra 剔除基建/配额故障导致的未解题
                         # --exclude-unsolved 剔除所有未解出的题目（A/B 对比时只保留两轮都解出的题）
  suisei platform fetch [--kind ctf|tsec] [--url <平台API>] [--token <token>] [--project <project-id>]
                         [--only <题号> ...] [--skip-completed] [--hints [题号] ...]
                         # tsec 用 BENCHMARK_BASE_URL / BENCHMARK_TOKEN
                         # --only 可重复，题号按子串匹配（--only c-01 --only b-）；
                         # 也可用 BENCH_TARGETS="c-01,c-02" 逗号分隔，BENCH_SKIP_COMPLETED=1 跳过已完成
                         # --hints 在同步时就拉取提示写入 Fact（会按比例扣分，慎用）。
                         # 不带值时对全部题目拉取，带题号时只对匹配题目拉取。
                         # 也可用 BENCH_HINTS=1 或 BENCH_HINTS="c-01,b-"。
                         # 正常路径不用它：提示是最后手段，由 agent 在「已花够轮次 + 该题分值够高」
                         # 时通过 container 工具自行获取（闸门见 plugins/hint-policy.ts）
  suisei tsec start <task-id>     启动 TSec 靶场容器，拿到入口地址
  suisei tsec close <task-id>     关闭容器，释放资源
  suisei tsec hint <task-id>      操作者强制获取提示（会按比例扣分，需 --yes 确认，越过闸门）
  suisei task create <project-id> <title> [--goal "<描述>" ...] [--kind programmatic|llm|manual] [--checker <name>] [--criteria "<标准>"]
  suisei task list [project-id]
  suisei task show <task-id>
  suisei task run <task-id> [--subagents N] [--rounds N]
  suisei goal check <task-id> <goal-id> [--result "<结果>"] [--detail "<复现细节>"]
  suisei vollection status [--check]
  suisei vollection download [--url <VollectionURL>] [--year YYYY]
  suisei vollection search <keyword> [--version V] [--mode auto|online|offline] [--year YYYY] [--min-cvss N] [--collected] [--limit K] [--json]
  suisei nekozuki status [--check]
  suisei nekozuki download [--url <NekozukiURL>]
  suisei nekozuki search <keyword> [--mode auto|online|offline] [--rag] [--limit K] [--json]
  suisei serve [--port N] [--host H]

环境变量:
  SUISEI_HOME       数据目录 (默认 ~/.suisei)
  SUISEI_DB         数据库文件路径
  SUISEI_CONFIG     全局配置导入（支持 JSON、Base64 导出串、或文件路径/@路径，含模型/调度/插件/WebAccess）
  SUISEI_AGENT_MODEL / SUISEI_PLANNER_MODEL / SUISEI_SUPERVISOR_MODEL / SUISEI_JUDGE_MODEL
  SUISEI_PORT / SUISEI_HOST
  SUISEI_VOLLECTION_BASE_URL / SUISEI_VOLLECTION_MODE  Vollection 漏洞与 PoC 库插件
  SUISEI_NEKOZUKI_BASE_URL / SUISEI_NEKOZUKI_MODE      Nekozuki CTF Tricks 知识库插件
  CTF_API_URL / CTF_API_TOKEN / CTF_TEAM_ID   平台插件
  BENCHMARK_BASE_URL / BENCHMARK_TOKEN           TSec Benchmark 插件
  BENCH_NO_HINTS=1                              全程封禁取提示（无提示能力测量用）`);
}

async function main(): Promise<number> {
  const config = loadConfig();

  const app = new Suisei({
    databasePath: config.databasePath,
    dataRoot: config.dataRoot,
    recoverStale: false,
    ...(config.agentModel ? { agentModel: config.agentModel } : {}),
    ...(config.plannerModel ? { plannerModel: config.plannerModel } : {}),
    ...(config.supervisorModel ? { supervisorModel: config.supervisorModel } : {}),
    ...(config.judgeModel ? { judgeModel: config.judgeModel } : {}),
    ...(config.provider ? { provider: config.provider } : {}),
    ...(config.webRoot ? { webRoot: config.webRoot } : {}),
    // Hints cost points, so a run meant to measure the agent unaided must not
    // have the effort/score gate open on its behalf. `--no-hints` (or
    // BENCH_NO_HINTS=1) seals the `container` tool's hint action for the whole
    // process; the operator can still buy a hint by hand with `tsec hint --yes`.
    ...(config.hintsDisabled ? { hintsDisabled: true } : {}),
    ...(config.summaryTimeoutMs !== undefined ? { summaryTimeoutMs: config.summaryTimeoutMs } : {}),
    dynamicSubagentBudget: config.dynamicSubagentBudget,
    webAccessEnabled: config.webAccessEnabled,
    vollectionEnabled: config.vollectionEnabled,
    ...(config.vollectionBaseUrl !== undefined
      ? { vollectionBaseUrl: config.vollectionBaseUrl }
      : {}),
    ...(config.vollectionMode !== undefined ? { vollectionMode: config.vollectionMode } : {}),
    nekozukiEnabled: config.nekozukiEnabled,
    ...(config.nekozukiBaseUrl !== undefined
      ? { nekozukiBaseUrl: config.nekozukiBaseUrl }
      : {}),
    ...(config.nekozukiMode !== undefined ? { nekozukiMode: config.nekozukiMode } : {}),
    ...(config.sandboxBackend !== undefined ? { sandboxBackend: config.sandboxBackend } : {}),
    ...(config.allowHostSandbox ? { allowHostSandbox: true } : {}),
    ...(config.sandboxDockerImage !== undefined
      ? { sandboxDockerImage: config.sandboxDockerImage }
      : {}),
    ...(config.sandboxDockerNetwork !== undefined
      ? { sandboxDockerNetwork: config.sandboxDockerNetwork }
      : {}),
    ...(config.sandboxDockerMemory !== undefined
      ? { sandboxDockerMemory: config.sandboxDockerMemory }
      : {}),
    ...(config.sandboxDockerCpus !== undefined
      ? { sandboxDockerCpus: config.sandboxDockerCpus }
      : {}),
    ...(config.sandboxDockerPidsLimit !== undefined
      ? { sandboxDockerPidsLimit: config.sandboxDockerPidsLimit }
      : {}),
  });

  // Provider API keys now live in a `0600` credential file instead of the
  // database. Move any keys that are still stored in the database over once.
  const migratedKeys = await app.models.migrateDatabaseCredentials();
  if (migratedKeys > 0) {
    console.error(`• 已将 ${migratedKeys} 个 API Key 从数据库迁移到凭据文件`);
  }

  // Install the crash handlers before anything else can throw. A server that
  // dies silently leaves no trace — the stack trace goes to the terminal's
  // scrollback and is lost with the window.
  installCrashHandlers({
    dataRoot: config.dataRoot,
    onExit: async (reason) => {
      if (reason === "signal") {
        await app.close();
        return;
      }
      app.releaseRuntimeLock();
      try {
        app.db.close();
      } catch {
        // Closing a database that is already gone is not worth reporting.
      }
    },
  });

  // Register the built-in checkers, so a programmatic Goal works out of the
  // box. Platform-specific checkers come from plugins.
  app.checkerRegistry.register(createMentionsChecker("mentions-ssh", "ssh"));
  app.checkerRegistry.register(
    createMentionsChecker("mentions-http", "http web 服务器 服务 banner"),
  );

  // Register platform providers so WebUI & project-bound checkers work without
  // requiring process-wide env vars up front. Env vars still register global
  // fallbacks for legacy CLI workflows.
  app.registerPlatformProvider(tsecBenchmarkProvider);
  app.registerPlatformProvider(ctfPlatformProvider);

  const tsecBaseUrl = process.env["BENCHMARK_BASE_URL"];
  const tsecToken = process.env["BENCHMARK_TOKEN"];
  if (tsecBaseUrl && tsecToken) {
    registerTsecBenchmark(app.plugins, {
      baseUrl: tsecBaseUrl,
      token: tsecToken,
    });
  }

  const ctfBaseUrl = process.env["CTF_API_URL"];
  const ctfToken = process.env["CTF_API_TOKEN"];
  if (ctfBaseUrl && ctfToken) {
    registerCtfPlatform(app.plugins, {
      baseUrl: ctfBaseUrl,
      token: ctfToken,
      ...(process.env["CTF_TEAM_ID"] ? { teamId: process.env["CTF_TEAM_ID"] } : {}),
    });
  }

  try {
    const rawGlobalConfigEnv = process.env["SUISEI_CONFIG"];
    const globalConfigPayload = loadGlobalConfigPayloadFromEnv(rawGlobalConfigEnv);
    if (globalConfigPayload !== undefined) {
      try {
        const imported = await app.importGlobalConfig(globalConfigPayload);
        console.error(
          `• 已从 SUISEI_CONFIG 导入全局配置 (${imported.formatDetected}: Provider ${imported.importedProviders.length} 个, 运行时设置 ${imported.importedRuntimeKeys.length} 项${imported.webAccessUpdated ? ", WebAccess 已更新" : ""})`,
        );
      } catch (error) {
        console.error(
          `✖ SUISEI_CONFIG 导入失败: ${error instanceof Error ? error.message : String(error)}`,
        );
        return 1;
      }
    }

    const appliedSections: string[] = [];
    let sectionProviderCount = 0;
    let sectionRuntimeKeyCount = 0;
    let sectionWebAccessUpdated = false;
    for (const meta of CONFIG_SECTIONS) {
      const sectionPayload = loadConfigPayloadFromEnv(process.env[meta.envVar], meta.envVar);
      if (sectionPayload === undefined) continue;
      try {
        const imported = await app.importConfigSection(meta.id, sectionPayload);
        appliedSections.push(meta.id);
        sectionProviderCount += imported.importedProviders.length;
        sectionRuntimeKeyCount += imported.importedRuntimeKeys.length;
        sectionWebAccessUpdated = sectionWebAccessUpdated || imported.webAccessUpdated;
      } catch (error) {
        console.error(
          `✖ ${meta.envVar} 导入失败: ${error instanceof Error ? error.message : String(error)}`,
        );
        return 1;
      }
    }
    if (appliedSections.length > 0) {
      console.error(
        `• 已从环境变量导入分段配置 (${appliedSections.join(", ")}: Provider ${sectionProviderCount} 个, 运行时设置 ${sectionRuntimeKeyCount} 项${sectionWebAccessUpdated ? ", WebAccess 已更新" : ""})`,
      );
    }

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
        if (sub === "export") {
          const projectId = args[2];
          if (!projectId) {
            usage();
            return 1;
          }
          const outArg = flag("out");
          const format = switchFlag("gzip") || outArg?.endsWith(".gz") ? "gzip" : "json";
          const bundle = app.exportProject(projectId, {
            includeAgentRuns: !switchFlag("no-agents"),
            includeProgressLogs: !switchFlag("no-progress"),
            includeSecrets: switchFlag("include-secrets"),
          });
          const payload = serializeProjectBundle(bundle, format);
          if (outArg === "-") {
            process.stdout.write(payload);
            return 0;
          }
          const outPath =
            outArg ??
            buildProjectExportFilename(bundle.project.title, format, bundle.exportedAt).filename;
          mkdirSync(dirname(outPath), { recursive: true });
          writeFileSync(outPath, payload);
          const factCount = bundle.tasks.reduce((sum, item) => sum + item.facts.length, 0);
          console.log(
            `已导出项目 ${bundle.project.title} (${bundle.project.id}) → ${outPath} (${bundle.tasks.length} 个任务, ${factCount} 条 Fact, ${(payload.length / 1024).toFixed(1)} KB)`,
          );
          return 0;
        }
        if (sub === "import") {
          const filePath = args[2];
          if (!filePath) {
            usage();
            return 1;
          }
          const conflictArg = (flag("on-conflict") ?? "copy") as ImportConflictStrategy;
          if (!["copy", "clone", "replace", "fail"].includes(conflictArg)) {
            console.error(`不支持的冲突策略: ${conflictArg}（可选 copy | clone | replace | fail）`);
            return 1;
          }
          const raw = readFileSync(filePath);
          const titleOverride = flag("title");
          const result = app.importProject(raw, {
            onConflict: conflictArg,
            ...(titleOverride ? { title: titleOverride } : {}),
            includeAgentRuns: !switchFlag("no-agents"),
            includeProgressLogs: !switchFlag("no-progress"),
            includeSecrets: !switchFlag("strip-secrets"),
          });
          console.log(
            `已导入项目 ${result.project.id}: ${result.project.title} (${result.counts.tasks} 个任务, ${result.counts.facts} 条 Fact, ${result.counts.agentRuns} 条 Agent 记录)`,
          );
          if (result.remappedIds) {
            console.log("  注：检测到同 ID 数据或副本策略，已自动重新分配独立 ID");
          }
          for (const warning of result.warnings) {
            console.warn(`  ▲ ${warning}`);
          }
          return 0;
        }
        if (sub === "metrics") {
          const projectId = args[2];
          if (!projectId) {
            usage();
            return 1;
          }
          const excludeInfraFailures = switchFlag("exclude-infra");
          const excludeUnsolved = switchFlag("exclude-unsolved");
          const formatArg = (flag("format") ?? "md").toLowerCase();
          if (formatArg !== "md" && formatArg !== "json") {
            console.error(`不支持的输出格式: ${formatArg}（可选 md | json）`);
            return 1;
          }
          const metrics = buildProjectMetrics(app.repos, projectId, {
            excludeInfraFailures,
            excludeUnsolved,
          });
          if (!metrics) {
            console.error(`项目 ${projectId} 不存在`);
            return 1;
          }
          const compareId = flag("compare");
          if (compareId) {
            const candidate = buildProjectMetrics(app.repos, compareId, {
              excludeInfraFailures,
              excludeUnsolved,
            });
            if (!candidate) {
              console.error(`对比项目 ${compareId} 不存在`);
              return 1;
            }
            const comparison = compareProjectMetrics(metrics, candidate);
            console.log(
              formatArg === "json"
                ? JSON.stringify(comparison, null, 2)
                : formatComparisonMarkdown(comparison),
            );
            return 0;
          }
          console.log(
            formatArg === "json"
              ? JSON.stringify(metrics, null, 2)
              : formatProjectMetricsMarkdown(metrics),
          );
          return 0;
        }
        usage();
        return 1;
      }

      case "tsec": {
        const sub = args[1];
        const baseUrl = flag("url") ?? process.env["BENCHMARK_BASE_URL"];
        const token = flag("token") ?? process.env["BENCHMARK_TOKEN"];
        if (!baseUrl || !token) {
          console.error("需要 --url 和 --token，或设置 BENCHMARK_BASE_URL / BENCHMARK_TOKEN");
          return 1;
        }
        const plugin = registerTsecBenchmark(app.plugins, { baseUrl, token });
        app.checkerRegistry.register(plugin.asChecker());

        if (sub === "start") {
          const taskId = args[2];
          if (!taskId) {
            usage();
            return 1;
          }
          const task = app.graph.getTask(taskId);
          if (!task) {
            console.error(`任务 ${taskId} 不存在`);
            return 1;
          }
          const uniqueCode = task.externalId;
          if (!uniqueCode) {
            console.error(`任务 ${taskId} 没有 externalId，不是来自 TSec 平台的题目`);
            return 1;
          }
          try {
            const addresses = await plugin.start(uniqueCode);
            if (addresses.length === 0) {
              console.log("容器已启动，但平台还没有返回入口地址（可能仍在拉起，稍后重试）");
            } else {
              console.log(`容器已启动，入口地址: ${addresses.join(", ")}`);
              // Record the addresses as Assets and Facts so the agent and UI can see them.
              recordContainerAddresses(app.graph, app.repos, task, addresses);
            }
            return 0;
          } catch (error) {
            console.error(
              `启动容器失败: ${error instanceof Error ? error.message : String(error)}`,
            );
            return 1;
          }
        }

        if (sub === "close") {
          const taskId = args[2];
          if (!taskId) {
            usage();
            return 1;
          }
          const task = app.graph.getTask(taskId);
          if (!task?.externalId) {
            console.error(`任务 ${taskId} 没有 externalId`);
            return 1;
          }
          try {
            const closed = await plugin.close(task.externalId);
            console.log(closed ? "容器已关闭，资源已释放" : "平台未确认关闭");
            return closed ? 0 : 1;
          } catch (error) {
            console.error(
              `关闭容器失败: ${error instanceof Error ? error.message : String(error)}`,
            );
            return 1;
          }
        }

        if (sub === "hint") {
          const taskId = args[2];
          if (!taskId) {
            usage();
            return 1;
          }
          const task = app.graph.getTask(taskId);
          if (!task?.externalId) {
            console.error(`任务 ${taskId} 没有 externalId`);
            return 1;
          }
          if (!switchFlag("yes")) {
            console.error("提示会按比例扣分。确认请加 --yes");
            return 1;
          }
          try {
            const hint = await plugin.hint(task.externalId);
            console.log(hint ?? "(该题目没有提示)");
            return 0;
          } catch (error) {
            console.error(
              `获取提示失败: ${error instanceof Error ? error.message : String(error)}`,
            );
            return 1;
          }
        }

        usage();
        return 1;
      }

      case "platform": {
        const sub = args[1];
        if (sub === "fetch") {
          const which = flag("kind") ?? "ctf";
          const projectId = flag("project");
          const project = projectId ? app.graph.getProject(projectId) : app.graph.listProjects()[0];
          if (!project) {
            console.error("没有可用的项目，先运行 `suisei project create`");
            return 1;
          }

          // Targeted-run controls. `--only` is repeatable (`--only c-01 --only b-`)
          // and falls back to the comma-separated `BENCH_TARGETS` env var, so a
          // subset can be re-run without queuing the whole challenge set.
          const onlyFromArgs = flags("only");
          const onlyFromEnv = (process.env["BENCH_TARGETS"] ?? "")
            .split(",")
            .map((item) => item.trim())
            .filter((item) => item.length > 0);
          const only = onlyFromArgs.length > 0 ? onlyFromArgs : onlyFromEnv;
          const skipCompleted =
            switchFlag("skip-completed") || process.env["BENCH_SKIP_COMPLETED"] === "1";

          // Hints cost points, so they are opt-in. `--hints` pulls one per
          // challenge; `--hints c-01 --hints b-` restricts the spend. The
          // env var mirrors it: BENCH_HINTS=1 for all, or a comma list.
          const hintFlag = flags("hints");
          const hintEnvRaw = (process.env["BENCH_HINTS"] ?? "").trim();
          const hintEnvList = hintEnvRaw
            .split(",")
            .map((item) => item.trim())
            .filter((item) => item.length > 0);
          const includeHints: boolean | string[] | undefined = (() => {
            if (hintFlag.length > 0) return hintFlag;
            if (hintEnvRaw === "1" || hintEnvRaw.toLowerCase() === "true") return true;
            if (hintEnvList.length > 0) return hintEnvList;
            return undefined;
          })();

          // Pick the platform. Each one registers its own checker, because
          // the submit API is the checker (spec §7.3).
          let plugin: InputPlugin & OutputPlugin;
          // Captured so the Project's platform binding can be persisted after
          // a successful sync — see the comment below.
          let platformKind: string | undefined;
          let baseUrlUsed: string | undefined;
          let tokenUsed: string | undefined;
          let teamIdUsed: string | undefined;
          if (which === "tsec") {
            const baseUrl = flag("url") ?? process.env["BENCHMARK_BASE_URL"];
            const token = flag("token") ?? process.env["BENCHMARK_TOKEN"];
            if (!baseUrl || !token) {
              console.error("需要 --url 和 --token，或设置 BENCHMARK_BASE_URL / BENCHMARK_TOKEN");
              return 1;
            }
            const tsec = registerTsecBenchmark(app.plugins, {
              baseUrl,
              token,
              ...(only.length > 0 ? { only } : {}),
              ...(skipCompleted ? { skipCompleted: true } : {}),
              ...(includeHints ? { includeHints } : {}),
            });
            app.checkerRegistry.register(tsec.asChecker());
            plugin = tsec;
            platformKind = tsecBenchmarkProvider.kind;
            baseUrlUsed = baseUrl;
            tokenUsed = token;
          } else {
            const baseUrl = flag("url") ?? process.env["CTF_API_URL"];
            const token = flag("token") ?? process.env["CTF_API_TOKEN"];
            if (!baseUrl || !token) {
              console.error("需要 --url 和 --token，或设置 CTF_API_URL / CTF_API_TOKEN");
              return 1;
            }
            const ctf = registerCtfPlatform(app.plugins, {
              baseUrl,
              token,
              ...(process.env["CTF_TEAM_ID"] ? { teamId: process.env["CTF_TEAM_ID"] } : {}),
            });
            app.checkerRegistry.register(ctf.asChecker());
            plugin = ctf;
            platformKind = ctfPlatformProvider.kind;
            baseUrlUsed = baseUrl;
            tokenUsed = token;
            teamIdUsed = process.env["CTF_TEAM_ID"];
          }

          const summary = await syncPlatformTasks(app.graph, app.repos, project.id, plugin);

          // Persist the platform binding on the Project.
          //
          // This is what makes the platform capabilities reach the agent at
          // all: `orchestrator.platformTools()` returns an empty list unless
          // `project.settings.platform` is set, so without this the agent has
          // no `container` tool (it cannot obtain the target address) and no
          // `submit_flag` tool. The API's `/sync` route has always saved this;
          // the CLI path silently did not, which is why a CLI-driven run had
          // nothing but `bash` against a target it was never given.
          if (platformKind && baseUrlUsed && tokenUsed) {
            app.graph.updateProject(project.id, {
              settings: {
                platform: {
                  kind: platformKind,
                  baseUrl: baseUrlUsed,
                  token: tokenUsed,
                  ...(teamIdUsed ? { teamId: teamIdUsed } : {}),
                },
              },
            });
          }
          const filterNote =
            which === "tsec" && (only.length > 0 || skipCompleted || includeHints)
              ? `　[过滤器: ${only.length > 0 ? `only=${only.join(",")}` : "全部"}` +
                `${skipCompleted ? " +跳过已完成" : ""}` +
                `${includeHints ? ` +提示(${includeHints === true ? "全部" : includeHints.join(",")})` : ""}]`
              : "";
          const reconcileNote =
            summary.goalsReconciled > 0 ? `，修正 ${summary.goalsReconciled} 个任务的 Goal` : "";
          console.log(
            `从平台获取到 ${summary.fetched} 个任务（新建 ${summary.created}，已存在 ${summary.existing}，新增资产 ${summary.assetsAdded}${reconcileNote}）${filterNote}`,
          );
          for (const taskId of summary.taskIds) {
            const task = app.graph.getTask(taskId);
            if (task) console.log(`  ${task.id}  ${task.title}`);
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
          if (graph.assets.length > 0) {
            console.log(`\nAssets (${graph.assets.length}):`);
            for (const asset of graph.assets) {
              console.log(`  ${renderAsset(asset)}`);
            }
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
          const maxSubagentsRaw = Number(flag("subagents") ?? flag("rounds") ?? "15");
          const maxSubagents =
            Number.isFinite(maxSubagentsRaw) && maxSubagentsRaw >= 1
              ? Math.floor(maxSubagentsRaw)
              : undefined;
          app.recoverStaleState();
          console.log(
            `开始运行任务 ${taskId}${maxSubagents !== undefined ? ` (最多 ${maxSubagents} 个 Subagent)` : ""}`,
          );
          const summary = await app.taskRunner.run(
            taskId,
            maxSubagents !== undefined ? { maxSubagents } : undefined,
          );
          console.log(
            `\n完成: 共 ${summary.subagentsDispatched}/${summary.maxSubagents} Subagent (${summary.rounds} 次规划), 新增 ${summary.factsAdded} 条事实, ` +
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

      case "vollection": {
        const sub = args[1] ?? "status";
        if (sub === "status") {
          const status = app.vollection.getStatus();
          console.log(
            `Vollection 插件状态: ${status.effectiveActive ? "已启用" : "未配置"} (mode=${status.mode})`,
          );
          console.log(`  Base URL: ${status.baseUrl || "(未设置)"}`);
          console.log(
            `  离线包: ${
              status.bundle.installed
                ? `已安装 (${status.bundle.totalVulnerabilities ?? "?"} 条, dir=${status.bundle.dir})`
                : `未安装 (dir=${status.bundle.dir})`
            }`,
          );
          console.log(
            `  Skill: ${status.skill.name} (${status.skill.active ? status.skill.path : "未激活"})`,
          );
          if (switchFlag("check") && status.baseUrl) {
            const online = await app.vollection.testConnection();
            console.log(
              online.ok
                ? `  在线联通: 正常 (indexed=${online.totalIndexed ?? "?"}, collected=${online.collected ?? "?"})`
                : `  在线联通: 失败 (${online.error ?? "unknown error"})`,
            );
            return online.ok ? 0 : 1;
          }
          return 0;
        }

        if (sub === "download") {
          const yearRaw = flag("year");
          const year = yearRaw ? Number(yearRaw) : undefined;
          if (year !== undefined && (!Number.isInteger(year) || year < 1999 || year > 2100)) {
            console.error(`无效年份: ${yearRaw}`);
            return 1;
          }
          const url = flag("url");
          try {
            const bundle = await app.vollection.downloadOfflineBundle({
              ...(year !== undefined ? { year } : {}),
              ...(url ? { baseUrl: url } : {}),
            });
            console.log(
              `离线包下载并解压完成: ${bundle.dir} (共 ${bundle.totalVulnerabilities ?? "?"} 条, ${bundle.bundleBytes ?? 0} bytes)`,
            );
            return 0;
          } catch (error) {
            console.error(
              `下载离线包失败: ${error instanceof Error ? error.message : String(error)}`,
            );
            return 1;
          }
        }

        if (sub === "search") {
          const query = args[2];
          if (!query || query.startsWith("--")) {
            usage();
            return 1;
          }
          const version = flag("version");
          const modeRaw = flag("mode");
          const mode =
            modeRaw === "auto" || modeRaw === "online" || modeRaw === "offline"
              ? (modeRaw as VollectionLookupMode)
              : undefined;
          const yearRaw = flag("year");
          const year = yearRaw ? Number(yearRaw) : undefined;
          const minCvssRaw = flag("min-cvss");
          const minCvss = minCvssRaw ? Number(minCvssRaw) : undefined;
          const limitRaw = flag("limit");
          const limit = limitRaw ? Number(limitRaw) : undefined;
          try {
            const result = await app.vollection.search({
              query,
              ...(version ? { version } : {}),
              ...(mode ? { mode } : {}),
              ...(year !== undefined && Number.isInteger(year) ? { year } : {}),
              ...(minCvss !== undefined && Number.isFinite(minCvss) ? { minCvss } : {}),
              ...(switchFlag("collected") ? { onlyCollected: true } : {}),
              ...(limit !== undefined && Number.isInteger(limit) ? { limit } : {}),
            });
            if (switchFlag("json")) {
              console.log(JSON.stringify(result, null, 2));
              return 0;
            }
            console.log(
              `[${result.modeUsed}] "${result.query}"${result.version ? ` v${result.version}` : ""} — 命中 ${result.items.length} 条${
                result.totalHint !== undefined ? ` (总计约 ${result.totalHint})` : ""
              }:`,
            );
            for (const item of result.items) {
              const cvss = item.cvssScore !== null ? `CVSS ${item.cvssScore}` : "CVSS -";
              const pocTag = item.packagePath ? " [PoC]" : "";
              console.log(`  ${item.cveId}  [${cvss}]${pocTag}  ${item.title}`);
            }
            return 0;
          } catch (error) {
            console.error(`检索失败: ${error instanceof Error ? error.message : String(error)}`);
            return 1;
          }
        }

        usage();
        return 1;
      }

      case "nekozuki": {
        const sub = args[1] ?? "status";
        if (sub === "status") {
          const status = app.nekozuki.getStatus();
          console.log(
            `Nekozuki 插件状态: ${status.effectiveActive ? "已启用" : "未配置"} (mode=${status.mode})`,
          );
          console.log(`  Base URL: ${status.baseUrl || "(未设置)"}`);
          console.log(
            `  离线语料库: ${
              status.bundle.installed
                ? `已安装 (${status.bundle.totalTechniques ?? "?"} 篇技巧文档 / ${status.bundle.totalTricks ?? "?"} 条 tricks, dir=${status.bundle.dir})`
                : `未安装 (dir=${status.bundle.dir})`
            }`,
          );
          console.log(
            `  Skill: ${status.skill.name} (${status.skill.active ? status.skill.path : "未激活"})`,
          );
          if (switchFlag("check") && status.baseUrl) {
            const online = await app.nekozuki.testConnection();
            console.log(
              online.ok
                ? `  在线联通: 正常 (techniques=${online.totalTechniques ?? "?"}, tricks=${online.totalTricks ?? "?"})`
                : `  在线联通: 失败 (${online.error ?? "unknown error"})`,
            );
            return online.ok ? 0 : 1;
          }
          return 0;
        }

        if (sub === "download") {
          const url = flag("url");
          try {
            const bundle = await app.nekozuki.downloadOfflineBundle({
              ...(url ? { baseUrl: url } : {}),
            });
            console.log(
              `离线语料库同步完成: ${bundle.dir} (共 ${bundle.totalTechniques ?? "?"} 篇文档 / ${bundle.totalTricks ?? "?"} 条 tricks, ${bundle.bundleBytes ?? 0} bytes)`,
            );
            return 0;
          } catch (error) {
            console.error(
              `同步离线语料库失败: ${error instanceof Error ? error.message : String(error)}`,
            );
            return 1;
          }
        }

        if (sub === "search") {
          const query = args[2];
          if (!query || query.startsWith("--")) {
            usage();
            return 1;
          }
          const modeRaw = flag("mode");
          const mode =
            modeRaw === "auto" || modeRaw === "online" || modeRaw === "offline"
              ? (modeRaw as NekozukiLookupMode)
              : undefined;
          const limitRaw = flag("limit");
          const limit = limitRaw ? Number(limitRaw) : undefined;
          try {
            const result = await app.nekozuki.search({
              query,
              ...(mode ? { mode } : {}),
              ...(limit !== undefined && Number.isInteger(limit) ? { limit } : {}),
              ...(switchFlag("rag") ? { useRag: true } : {}),
            });
            if (switchFlag("json")) {
              console.log(JSON.stringify(result, null, 2));
              return 0;
            }
            console.log(
              `[${result.modeUsed}/${result.searchKind}] "${result.query}" — 命中 ${result.items.length} 条${
                result.totalHint !== undefined ? ` (总计约 ${result.totalHint})` : ""
              }:`,
            );
            for (const item of result.items) {
              const scoreTag =
                item.score !== undefined ? ` (score ${item.score.toFixed(2)})` : "";
              console.log(`  [${item.id}] ${item.techniqueName} :: ${item.title}${scoreTag}`);
            }
            return 0;
          } catch (error) {
            console.error(`检索失败: ${error instanceof Error ? error.message : String(error)}`);
            return 1;
          }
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
        // Report the Subagent sandbox's isolation layer so a degraded runtime
        // is visible at startup rather than discovered mid-scoring-run.
        const layer = probeIsolationLayer();
        console.log(`  Subagent 沙箱隔离层: ${layer}`);
        if (layer === "restricted-fallback") {
          console.warn(
            "  ▲ 警告: bwrap 与 landlock-exec 均不可用，Shell 命令将退化为受限命令白名单。" +
              "请为容器配置 security_opt (seccomp/apparmor/systempaths=unconfined) 以启用完整隔离。",
          );
        }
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
