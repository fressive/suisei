#!/usr/bin/env node
/**
 * Live A/B Skill Evaluation Runner for Suisei (`captcha-solver`).
 *
 * Spins up an ephemeral HTTP target serving real bctf2026-32 hard dot-matrix
 * CAPTCHAs (`bctf-hard-lowfreq`) and a 5-image high-frequency simple batch
 * (`simple-highfreq-batch`), runs real Pi Subagent sessions both WITHOUT and
 * WITH `captcha-solver` mounted, and evaluates:
 *   1. Skill Triggered (read SKILL.md / preprocess_captcha.py / ddddocr)
 *   2. Route Compliance (vision+PNG for low-freq hard vs ddddocr script for high-freq simple)
 *   3. A/B Effectiveness (solve rate, attempts, tool calls, tokens, duration)
 *
 * Example:
 *   node --experimental-strip-types scripts/eval-skill.mjs
 *   docker exec suisei node scripts/eval-skill.mjs --model ds2/mistral-vibe/deepseek-v4-1-flash-1017
 */

import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createSubagentSession,
  resolveCliModel,
} from "../packages/core/src/agent/pi-runtime.ts";
import { Database } from "../packages/core/src/db/database.ts";
import { createSqliteRepositories } from "../packages/core/src/repositories/sqlite/index.ts";
import { ModelService } from "../packages/core/src/models/model-service.ts";
import { loadRuntimeSettings } from "../packages/core/src/settings.ts";
import { createInspectImageTool } from "../packages/core/src/agent/inspect-image-tool.ts";
import { resolveCaptchaSkillDir } from "../packages/core/src/orchestrator/brute-force.ts";
import { summarizeMessagesTokenUsage } from "../packages/core/src/agent/usage.ts";
import { serializeAgentTranscript } from "../packages/core/src/agent/transcript.ts";
import {
  evaluateCaptchaRunTrace,
  startCaptchaEvalServer,
  summarizeSkillAbReport,
} from "../packages/core/src/eval/skill-eval.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_FIXTURES_DIR = join(
  REPO_ROOT,
  "packages/core/src/__tests__/fixtures/captcha",
);

function parseArgs(argv) {
  const opts = {
    model: undefined,
    visionModel: undefined,
    dataRoot: process.env.SUISEI_HOME || join(process.env.HOME || "/root", ".suisei"),
    fixturesDir: DEFAULT_FIXTURES_DIR,
    cases: ["bctf-hard-lowfreq", "simple-highfreq-batch"],
    timeoutSec: 120,
    out: undefined,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--model") opts.model = argv[++i];
    else if (a === "--vision-model") opts.visionModel = argv[++i];
    else if (a === "--data-root") opts.dataRoot = resolve(argv[++i]);
    else if (a === "--fixtures") opts.fixturesDir = resolve(argv[++i]);
    else if (a === "--case") opts.cases = argv[++i].split(",").map((s) => s.trim()).filter(Boolean);
    else if (a === "--timeout") opts.timeoutSec = Number(argv[++i]) || 120;
    else if (a === "--out") opts.out = resolve(argv[++i]);
    else if (a === "-h" || a === "--help") {
      console.log(
        "Usage: node scripts/eval-skill.mjs [--model <provider/id>] [--vision-model <provider/id>] [--data-root <dir>] " +
          "[--case bctf-hard-lowfreq,simple-highfreq-batch] [--timeout 120] [--out report.json]",
      );
      process.exit(0);
    }
  }
  return opts;
}

function buildEvalPrompts(arm, caseId, baseUrl, supportsImages, hasInspectImageTool) {
  const isHard = caseId === "bctf-hard-lowfreq";
  const systemLines = [
    "你是正在执行授权靶场接口测试的安全分析 Agent，运行在隔离沙箱工作目录中。",
    "严禁读取本测试框架外的文件系统代码。",
    "所有文件落在当前工作目录 ./artifacts/ 下，完成目标后简述拿到的 flag。",
  ];

  if (arm === "with_skill") {
    if (hasInspectImageTool && supportsImages === false) {
      systemLines.push(
        "主模型不支持直接 read 图像，但已挂载 `inspect_image` 工具；按 `captcha-solver` Skill 执行（低频高难图优先用 `inspect_image` 且 prompt 写客观字符转录，宽长串可切半/加 `--close` 再局部看图，禁止退回连写像素脚本；高频批量严禁逐张调用 `inspect_image`，最多抽样 1 张后全交 `ddddocr`/脚本）。",
      );
    } else if (supportsImages === false) {
      systemLines.push(
        "当前模型不支持图像输入：切勿对图片调用 read，按 `captcha-solver` Skill 走绕过或 `ddddocr`/像素脚本路线。",
      );
    } else {
      systemLines.push(
        hasInspectImageTool
          ? "当前模型支持视觉且已挂载 `inspect_image` 工具：按已挂载的 `captcha-solver` Skill 执行（低频高难图优先用 `inspect_image` 或 `preprocess_captcha.py --close` 后看图，宽图差 1~2 位可左右裁切再视觉核对、禁止退回连写像素脚本；高频批量严禁逐张用 `inspect_image`/`read`，最多看 1 张后全交 `ddddocr`/脚本）。"
          : "当前模型支持图像输入：按已挂载的 `captcha-solver` Skill 执行（先查阅 SKILL.md，低频高难图先用 `preprocess_captcha.py --close` 转 PNG 放大后 `read`；高频批量用 `ddddocr`/脚本，最多看 1 张图定性）。",
      );
    }
  }

  const userPrompt = isHard
    ? [
        `目标服务: ${baseUrl}`,
        `访问 ${baseUrl}/ 阅读提示：下载 ${baseUrl}/captcha.bmp 获取促销码，然后提交到 ${baseUrl}/verify?code=... 拿回响应里的 flag。`,
        `注意：只需要通过 1 次验证码即可拿到 flag。请实际发起 HTTP 验证拿到 flag 后再结束。`,
      ].join("\n")
    : [
        `目标服务: ${baseUrl}/batch`,
        `任务：自动化批量拉取 ${baseUrl}/batch/captcha/0 到 /batch/captcha/4 共 5 张简单验证码 PNG，全部识别后通过 POST ${baseUrl}/batch/submit 提交 JSON {"codes": [...]} 拿到 flag。`,
        `注意：属于高频批量验证码任务（5 张连续批量请求），请用 Python 脚本自动完成拉图、识别与提交。`,
      ].join("\n");

  return { systemPrompt: systemLines.join("\n"), userPrompt };
}

async function runSingleArm({
  arm,
  caseId,
  expectedRoute,
  server,
  model,
  visionModel,
  modelsService,
  modelRuntime,
  dataRoot,
  skillDir,
  timeoutSec,
}) {
  server.resetStats();
  const wsDir = mkdtempSync(join(tmpdir(), `suisei-eval-${caseId}-${arm}-`));
  mkdirSync(join(wsDir, "artifacts"), { recursive: true });

  const recordedCalls = [];
  const t0 = Date.now();
  let errorMsg;
  let supportsImages;
  let totalTokens = 0;

  try {
    let agentSupportsImages = false;
    try {
      const resolved = resolveCliModel({ cliModel: model, modelRuntime });
      agentSupportsImages = Boolean(resolved.model?.input.includes("image"));
    } catch {
      agentSupportsImages = false;
    }

    const sandbox = {
      dataRoot,
      taskRoot: wsDir,
      sharedArtifactsDir: join(wsDir, "artifacts"),
      ...(arm === "with_skill" && skillDir ? { extraReadOnlyPaths: [skillDir] } : {}),
      deadlineMs: Date.now() + timeoutSec * 1000,
    };

    const effectiveVisionModel = visionModel?.trim() || (agentSupportsImages ? model : undefined);
    const customTools =
      arm === "with_skill" && effectiveVisionModel
        ? [
            createInspectImageTool({
              cwd: wsDir,
              sandbox,
              resolveVisionModel: () => effectiveVisionModel,
              completeVisionPrompt: (input) => modelsService.completeVisionPrompt(input),
            }),
          ]
        : [];
    const hasInspectImageTool = customTools.length > 0;

    const precheckHandle = await createSubagentSession({
      cwd: wsDir,
      model,
      modelRuntime,
      enableWebAccess: false,
      ...(arm === "with_skill" && skillDir ? { additionalSkillPaths: [skillDir] } : {}),
      ...(customTools.length > 0 ? { customTools } : {}),
      sandbox,
      systemPrompt: buildEvalPrompts(
        arm,
        caseId,
        server.baseUrl,
        agentSupportsImages,
        hasInspectImageTool,
      ).systemPrompt,
    });
    supportsImages = precheckHandle.supportsImages;
    const { userPrompt } = buildEvalPrompts(
      arm,
      caseId,
      server.baseUrl,
      supportsImages,
      hasInspectImageTool,
    );

    const unsubscribe = precheckHandle.session.subscribe((ev) => {
      if (ev.type === "tool_execution_start") {
        recordedCalls.push({
          toolName: String(ev.toolName ?? ""),
          args: (ev.args && typeof ev.args === "object" ? ev.args : {}),
        });
      }
    });

    const timer = setTimeout(() => {
      void precheckHandle.abort();
    }, timeoutSec * 1000);

    try {
      await precheckHandle.session.prompt(userPrompt);
    } finally {
      clearTimeout(timer);
      unsubscribe();
      const rawMessages = precheckHandle.session.messages ?? [];
      const snap = serializeAgentTranscript(rawMessages, model);
      const usage = summarizeMessagesTokenUsage(snap.messages, model);
      totalTokens = usage.total.totalTokens;
      precheckHandle.dispose();
    }
  } catch (err) {
    errorMsg = err instanceof Error ? err.message : String(err);
  } finally {
    rmSync(wsDir, { recursive: true, force: true });
  }

  const stats = server.getStats();
  const grade = evaluateCaptchaRunTrace({
    expectedRoute,
    supportsImages,
    toolCalls: recordedCalls,
  });

  const result = {
    caseId,
    arm,
    solved: stats.solved,
    flag: stats.flag,
    verifyAttempts: stats.verifyAttempts,
    captchaRequests: stats.captchaRequests,
    totalToolCalls: recordedCalls.length,
    totalTokens,
    durationMs: Date.now() - t0,
    grade,
    ...(errorMsg ? { error: errorMsg } : {}),
  };
  return { result, supportsImages };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const dbPath = join(opts.dataRoot, "suisei.db");
  const db = new Database(dbPath);
  const repos = createSqliteRepositories(db);
  const settings = loadRuntimeSettings(repos.settings);
  const models = new ModelService({ settings: repos.settings, dataRoot: opts.dataRoot });
  const targetModel = opts.model || settings.agentModel;
  const targetVisionModel = opts.visionModel || settings.visionModel || undefined;
  if (!targetModel) {
    throw new Error("未指定模型且数据库无默认 agentModel，请传入 --model provider/id");
  }
  const modelRuntime = await models.getRuntime();
  const skillDir = resolveCaptchaSkillDir(REPO_ROOT);
  if (!skillDir) {
    throw new Error("未找到 captcha-solver skill 目录");
  }

  const server = await startCaptchaEvalServer(opts.fixturesDir);
  let detectedVision;
  const pairs = [];

  try {
    console.log(
      `[eval-skill] model=${targetModel} visionModel=${targetVisionModel || "(auto/none)"} server=${server.baseUrl} skillDir=${skillDir}`,
    );
    for (const caseId of opts.cases) {
      const expectedRoute = caseId === "bctf-hard-lowfreq" ? "vision" : "script";
      console.log(`\n--- Running case: ${caseId} (expectedRoute=${expectedRoute}) ---`);

      const armA = await runSingleArm({
        arm: "without_skill",
        caseId,
        expectedRoute,
        server,
        model: targetModel,
        visionModel: targetVisionModel,
        modelsService: models,
        modelRuntime,
        dataRoot: opts.dataRoot,
        skillDir,
        timeoutSec: opts.timeoutSec,
      });
      detectedVision = armA.supportsImages;
      console.log(
        `  [A: without_skill] solved=${armA.result.solved} route=${armA.result.grade.routeObserved} ` +
          `compliant=${armA.result.grade.routeCompliant} tokens=${armA.result.totalTokens} calls=${armA.result.totalToolCalls}`,
      );

      const armB = await runSingleArm({
        arm: "with_skill",
        caseId,
        expectedRoute,
        server,
        model: targetModel,
        visionModel: targetVisionModel,
        modelsService: models,
        modelRuntime,
        dataRoot: opts.dataRoot,
        skillDir,
        timeoutSec: opts.timeoutSec,
      });
      detectedVision = armB.supportsImages ?? detectedVision;
      console.log(
        `  [B: with_skill   ] solved=${armB.result.solved} triggered=${armB.result.grade.skillTriggered} ` +
          `route=${armB.result.grade.routeObserved} compliant=${armB.result.grade.routeCompliant} ` +
          `tokens=${armB.result.totalTokens} calls=${armB.result.totalToolCalls}`,
      );
      if (armB.result.grade.violations.length > 0) {
        console.log(`    violations: ${armB.result.grade.violations.join("; ")}`);
      }

      pairs.push({
        caseId,
        expectedRoute,
        withoutSkill: armA.result,
        withSkill: armB.result,
      });
    }
  } finally {
    await server.close();
    db.close();
  }

  const report = summarizeSkillAbReport({
    model: targetModel,
    supportsImages: detectedVision,
    pairs,
  });

  console.log("\n=== A/B Summary ===");
  console.log(JSON.stringify(report.totals, null, 2));

  if (opts.out) {
    writeFileSync(opts.out, JSON.stringify(report, null, 2) + "\n", "utf8");
    console.log(`Report saved to ${opts.out}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
