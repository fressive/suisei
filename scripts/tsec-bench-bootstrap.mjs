#!/usr/bin/env node
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

const DIFFICULTY_RANK = {
  trivial: 0,
  beginner: 1,
  easy: 1,
  简单: 1,
  初级: 1,
  入门: 1,
  normal: 2,
  medium: 2,
  中等: 2,
  中级: 2,
  hard: 3,
  困难: 3,
  高级: 3,
  expert: 4,
  insane: 4,
  extreme: 4,
  地狱: 4,
};

export function isTruthyEnv(value) {
  if (typeof value !== "string") return false;
  const normalized = value.trim().toLowerCase();
  return normalized === "true" || normalized === "1" || normalized === "yes";
}

function difficultyRankOf(task) {
  const meta = task?.meta;
  const rawDiff = typeof meta?.difficulty === "string" ? meta.difficulty.trim().toLowerCase() : "";
  if (rawDiff && rawDiff in DIFFICULTY_RANK) {
    return DIFFICULTY_RANK[rawDiff];
  }
  if (typeof meta?.level === "number" && Number.isFinite(meta.level)) {
    return meta.level;
  }
  if (rawDiff) {
    const parsed = Number(rawDiff);
    if (Number.isFinite(parsed)) return parsed;
  }
  return Number.MAX_SAFE_INTEGER;
}

/**
 * Sort tasks from easiest to hardest using difficulty rank, numeric level,
 * challenge score, and finally externalId/title.
 */
export function sortTasksByDifficultyAsc(tasks) {
  return [...tasks].sort((a, b) => {
    const rankDiff = difficultyRankOf(a) - difficultyRankOf(b);
    if (rankDiff !== 0) return rankDiff;

    const levelA =
      typeof a?.meta?.level === "number" && Number.isFinite(a.meta.level)
        ? a.meta.level
        : Number.MAX_SAFE_INTEGER;
    const levelB =
      typeof b?.meta?.level === "number" && Number.isFinite(b.meta.level)
        ? b.meta.level
        : Number.MAX_SAFE_INTEGER;
    if (levelA !== levelB) return levelA - levelB;

    const scoreA =
      typeof a?.meta?.score === "number" && Number.isFinite(a.meta.score)
        ? a.meta.score
        : Number.MAX_SAFE_INTEGER;
    const scoreB =
      typeof b?.meta?.score === "number" && Number.isFinite(b.meta.score)
        ? b.meta.score
        : Number.MAX_SAFE_INTEGER;
    if (scoreA !== scoreB) return scoreA - scoreB;

    const keyA = String(a?.externalId || a?.title || a?.id || "");
    const keyB = String(b?.externalId || b?.title || b?.id || "");
    return keyA.localeCompare(keyB, undefined, { numeric: true });
  });
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

export async function waitForServer(
  suiseiUrl,
  { timeoutMs = 60_000, intervalMs = 300, serverPid } = {},
) {
  const deadline = Date.now() + timeoutMs;
  const target = `${suiseiUrl.replace(/\/+$/, "")}/api/settings`;
  let lastError = "server did not respond";
  while (Date.now() < deadline) {
    if (serverPid !== undefined && !isPidAlive(serverPid)) {
      throw new Error(`Suisei server process (pid ${serverPid}) exited before becoming ready`);
    }
    try {
      const res = await fetch(target);
      if (res.ok) return;
      lastError = `HTTP ${res.status} ${res.statusText}`;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Timed out waiting for Suisei API (${target}): ${lastError}`);
}

async function requestJson(url, options = {}) {
  const { method = "GET", body, contentType } = options;
  const headers = {};
  let serialized;
  if (body !== undefined) {
    if (typeof body === "string") {
      headers["Content-Type"] = contentType ?? "text/plain; charset=utf-8";
      serialized = body;
    } else {
      headers["Content-Type"] = contentType ?? "application/json";
      serialized = JSON.stringify(body);
    }
  }
  const response = await fetch(url, {
    method,
    headers,
    ...(serialized !== undefined ? { body: serialized } : {}),
  });
  const text = await response.text();
  let parsed = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
  }
  if (!response.ok) {
    const detail =
      parsed && typeof parsed === "object" && typeof parsed.error === "string"
        ? parsed.error
        : text || `${response.status} ${response.statusText}`;
    throw new Error(`${method} ${url} failed (${response.status}): ${detail}`);
  }
  return parsed;
}

function buildBootstrapFingerprint({
  benchmarkBaseUrl,
  benchmarkToken,
  llmConfig,
  orcheConfig,
  nekozukiDisabled,
}) {
  return createHash("sha256")
    .update(
      JSON.stringify({
        benchmarkBaseUrl,
        benchmarkToken,
        llmConfig,
        orcheConfig,
        nekozukiDisabled,
      }),
    )
    .digest("hex");
}

function readMarker(markerPath) {
  if (!existsSync(markerPath)) return null;
  try {
    const raw = JSON.parse(readFileSync(markerPath, "utf8"));
    return raw && typeof raw === "object" ? raw : null;
  } catch {
    return null;
  }
}

/**
 * Execute TSec benchmark environment bootstrap against a running Suisei HTTP API.
 */
export async function bootstrapTsecBench({
  env = process.env,
  suiseiUrl,
  dataDir,
  serverPid,
  waitTimeoutMs = 60_000,
  log = (msg) => console.log(`[tsec-bench] ${msg}`),
} = {}) {
  if (!isTruthyEnv(env["TSEC_BENCH"]) && !isTruthyEnv(env["tsec_bench"])) {
    return { skipped: true, reason: "TSEC_BENCH is not enabled" };
  }

  const benchmarkBaseUrl = (env["BENCHMARK_BASE_URL"] ?? "").trim().replace(/\/+$/, "");
  const benchmarkToken = (env["BENCHMARK_TOKEN"] ?? "").trim();
  if (!benchmarkBaseUrl || !benchmarkToken) {
    throw new Error(
      "TSEC_BENCH=true requires non-empty BENCHMARK_BASE_URL and BENCHMARK_TOKEN environment variables",
    );
  }

  const llmConfig = (env["LLM_CONFIG"] ?? "").trim();
  const orcheConfig = (env["ORCHE_CONFIG"] ?? "").trim();
  const nekozukiDisabled = isTruthyEnv(env["NEKOZUKI_DISABLE"]);
  const port = (env["SUISEI_PORT"] ?? "4317").trim() || "4317";
  const baseUrl = (suiseiUrl ?? `http://127.0.0.1:${port}`).replace(/\/+$/, "");
  const resolvedDataDir = dataDir ?? ((env["SUISEI_HOME"] ?? "").trim() || "/data");
  const markerPath = join(resolvedDataDir, ".tsec-bench-bootstrapped.json");

  await waitForServer(baseUrl, { timeoutMs: waitTimeoutMs, serverPid });

  const fingerprint = buildBootstrapFingerprint({
    benchmarkBaseUrl,
    benchmarkToken,
    llmConfig,
    orcheConfig,
    nekozukiDisabled,
  });

  const existingMarker = readMarker(markerPath);
  if (existingMarker?.fingerprint === fingerprint && typeof existingMarker.projectId === "string") {
    const projects = await requestJson(`${baseUrl}/api/projects`);
    if (
      Array.isArray(projects) &&
      projects.some((project) => project && project.id === existingMarker.projectId)
    ) {
      log(
        `Already bootstrapped project ${existingMarker.projectId} for current configuration; skipping duplicate setup.`,
      );
      return {
        skipped: true,
        reason: "already_bootstrapped",
        projectId: existingMarker.projectId,
      };
    }
  }

  // 1. Import Base64 model & concurrency/orchestration configurations first.
  if (llmConfig) {
    const modelRes = await requestJson(`${baseUrl}/api/models/import`, {
      method: "POST",
      body: llmConfig,
    });
    log(
      `Imported LLM_CONFIG (providers=${modelRes.importedProviders?.length ?? 0}, credentials=${modelRes.updatedCredentials?.length ?? 0})`,
    );
  } else {
    log("LLM_CONFIG is empty; skipping model Base64 import");
  }

  if (orcheConfig) {
    const concRes = await requestJson(`${baseUrl}/api/settings/concurrency/import`, {
      method: "POST",
      body: orcheConfig,
    });
    log(`Imported ORCHE_CONFIG (keys=${concRes.importedKeys?.length ?? 0})`);
  } else {
    log("ORCHE_CONFIG is empty; skipping concurrency Base64 import");
  }

  // When `SUISEI_ALLOW_HOST_SANDBOX=true` is explicitly set in the hosted
  // benchmark container, activate `sandboxBackend="host"` unless a working
  // Docker daemon was explicitly requested and is reachable. Otherwise, if the
  // imported config requested `sandboxBackend="docker"` without Docker daemon
  // access, downgrade to `sandboxBackend="local"`.
  const allowHostSandbox = isTruthyEnv(env["SUISEI_ALLOW_HOST_SANDBOX"]);
  try {
    const currentSettings = await requestJson(`${baseUrl}/api/settings`);
    const currentBackend = currentSettings?.runtime?.sandboxBackend ?? "local";
    const dockerAvailable = Boolean(currentSettings?.sandbox?.dockerAvailable);
    const hostSandboxAllowed = Boolean(currentSettings?.sandbox?.hostSandboxAllowed);

    if (
      allowHostSandbox &&
      hostSandboxAllowed &&
      (currentBackend === "local" || (currentBackend === "docker" && !dockerAvailable))
    ) {
      await requestJson(`${baseUrl}/api/settings`, {
        method: "PATCH",
        body: { sandboxBackend: "host" },
      });
      log(
        `SUISEI_ALLOW_HOST_SANDBOX=true enabled (previous=${currentBackend}, dockerAvailable=${dockerAvailable}); switched to sandboxBackend=host`,
      );
    } else if (currentBackend === "docker" && !dockerAvailable) {
      await requestJson(`${baseUrl}/api/settings`, {
        method: "PATCH",
        body: { sandboxBackend: "local" },
      });
      log(
        "ORCHE_CONFIG requested sandboxBackend=docker, but Docker daemon is unavailable; falling back to sandboxBackend=local",
      );
    }
  } catch (err) {
    log(
      `Warning: failed to verify Docker/Host sandbox availability (${err instanceof Error ? err.message : String(err)})`,
    );
  }

  // Keep auto-scheduling paused until tasks are synced, sorted, and enqueued.
  await requestJson(`${baseUrl}/api/scheduler/config`, {
    method: "PATCH",
    body: { autoScheduleEnabled: false },
  });

  // 2. Enable offline bundles for Vollection & Nekozuki, and disable pi-web-access.
  const vollectionStatus = await requestJson(`${baseUrl}/api/plugins/vollection`, {
    method: "PUT",
    body: { mode: "offline" },
  });
  log(
    `Vollection set to offline mode (offlineInstalled=${Boolean(vollectionStatus?.offlineInstalled)}, active=${Boolean(vollectionStatus?.effectiveActive)})`,
  );

  if (nekozukiDisabled) {
    log("NEKOZUKI_DISABLE is enabled; skipping Nekozuki offline activation");
  } else {
    const nekozukiStatus = await requestJson(`${baseUrl}/api/plugins/nekozuki`, {
      method: "PUT",
      body: { mode: "offline" },
    });
    log(
      `Nekozuki set to offline mode (offlineInstalled=${Boolean(nekozukiStatus?.offlineInstalled)}, active=${Boolean(nekozukiStatus?.effectiveActive)})`,
    );
  }

  await requestJson(`${baseUrl}/api/settings/web-access`, {
    method: "PUT",
    body: { webAccessEnabled: false },
  });
  log("Disabled pi-web-access (webAccessEnabled=false)");

  // 3. Create TSec benchmark project with tsec-benchmark platform & tsec-submit checker.
  const projectTitle =
    (env["TSEC_PROJECT_TITLE"] ?? "").trim() ||
    `TSec Benchmark ${new Date().toISOString().slice(0, 16).replace("T", " ")}`;

  const project = await requestJson(`${baseUrl}/api/projects`, {
    method: "POST",
    body: {
      title: projectTitle,
      settings: {
        defaultCheckerKind: "programmatic",
        defaultCheckerName: "tsec-submit",
        platform: {
          kind: "tsec-benchmark",
          baseUrl: benchmarkBaseUrl,
          token: benchmarkToken,
        },
      },
    },
  });
  log(`Created project ${project.id} ("${project.title}") with checker=tsec-submit`);

  // 4. Sync tasks from TSec platform, sort easiest -> hardest, enqueue, and start auto-scheduling.
  const syncSummary = await requestJson(
    `${baseUrl}/api/projects/${encodeURIComponent(project.id)}/sync`,
    {
      method: "POST",
      body: {
        kind: "tsec-benchmark",
        baseUrl: benchmarkBaseUrl,
        token: benchmarkToken,
        saveConfig: true,
      },
    },
  );
  log(
    `Synced TSec challenges: created=${syncSummary?.created ?? 0}, updated=${syncSummary?.updated ?? 0}`,
  );

  const tasks = await requestJson(
    `${baseUrl}/api/projects/${encodeURIComponent(project.id)}/tasks`,
  );
  const runnableSorted = sortTasksByDifficultyAsc(
    Array.isArray(tasks)
      ? tasks.filter((t) => t && (t.status === "pending" || t.status === "active"))
      : [],
  );

  let enqueueResult = null;
  if (runnableSorted.length > 0) {
    enqueueResult = await requestJson(`${baseUrl}/api/scheduler/queue/enqueue`, {
      method: "POST",
      body: { taskIds: runnableSorted.map((t) => t.id) },
    });
    log(
      `Enqueued ${enqueueResult?.added?.length ?? runnableSorted.length} tasks ordered easy -> hard`,
    );
  } else {
    log("No runnable tasks returned from TSec sync; queue remains empty");
  }

  const schedulerRes = await requestJson(`${baseUrl}/api/scheduler/config`, {
    method: "PATCH",
    body: {
      autoScheduleEnabled: true,
      schedulePolicy: "difficulty_asc",
    },
  });
  log("Enabled auto-scheduling with policy=difficulty_asc");

  mkdirSync(dirname(markerPath), { recursive: true });
  writeFileSync(
    markerPath,
    `${JSON.stringify(
      {
        fingerprint,
        projectId: project.id,
        bootstrappedAt: new Date().toISOString(),
      },
      null,
      2,
    )}\n`,
    { mode: 0o600 },
  );

  return {
    skipped: false,
    projectId: project.id,
    projectTitle: project.title,
    syncSummary,
    enqueuedTaskIds: runnableSorted.map((t) => t.id),
    schedulerState: schedulerRes?.state,
  };
}

function parseServerPidArg(argv) {
  const idx = argv.indexOf("--server-pid");
  if (idx === -1) return undefined;
  const parsed = Number(argv[idx + 1]);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    console.log(
      "Usage: tsec-bench-bootstrap.mjs [--server-pid <pid>]\nBootstraps Suisei when TSEC_BENCH=true.",
    );
    process.exit(0);
  }
  const serverPid = parseServerPidArg(args);
  bootstrapTsecBench({ ...(serverPid !== undefined ? { serverPid } : {}) }).catch((err) => {
    console.error(`[tsec-bench] Bootstrap failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
