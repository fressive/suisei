import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { existsSync } from "node:fs";
import type { NekozukiLookupMode, VollectionLookupMode } from "@suisei/core";

/**
 * Configuration.
 *
 * Kept deliberately small: the deployment story is "one executable + one
 * database file", so configuration is a couple of paths and a few limits.
 * Anything platform-specific belongs in a plugin, not here.
 */

export interface Config {
  /** SQLite database file. */
  databasePath: string;
  /** Root directory for Task workspaces. */
  dataRoot: string;
  /** Directory of the built web app, served alongside the API. */
  webRoot?: string;
  /** Model used by exploring Subagents. */
  agentModel?: string;
  /** Model used by the planner. */
  plannerModel?: string;
  /** Model used by the supervisor LLM fallback. */
  supervisorModel?: string;
  /** Model used by LLM judges. Should differ from the exploring model. */
  judgeModel?: string;
  /** Provider name for the provider-level concurrency limit. */
  provider?: string;
  /** API port. */
  port: number;
  /** API host. */
  host: string;
  /**
   * Seal off hints for the whole process.
   *
   * Set by `--no-hints` or `BENCH_NO_HINTS=1`. A hint costs points, so a run
   * whose point is to measure the agent unaided must not have the gate open on
   * its behalf. See `plugins/hint-policy.ts`.
   */
  hintsDisabled: boolean;
  /**
   * Timeout budget (ms) for the post-timeout Fact summarization.
   *
   * Must outlast the provider retry window. The stock 60s covers only the Pi
   * default retry policy (3 tries / 2s base ≈ 14s). A run configured with a
   * longer backoff — as `.data/pi-agent/settings.json` does — needs a wider
   * budget, otherwise the salvage call aborts itself and the whole run's
   * findings are lost.
   */
  summaryTimeoutMs?: number;
  /** Enable runtime difficulty-driven dynamic Subagent concurrency allocation. */
  dynamicSubagentBudget: boolean;
  /** Enable bundled `pi-web-access` Pi extension (`web_search`, `fetch_content`, etc.) on DiscoverAgents. */
  webAccessEnabled: boolean;
  /** Default Vollection HTTP API base URL (`SUISEI_VOLLECTION_BASE_URL` / `--vollection-url`). */
  vollectionBaseUrl?: string;
  /** Default Vollection lookup mode (`SUISEI_VOLLECTION_MODE` / `--vollection-mode`). */
  vollectionMode?: VollectionLookupMode;
  /** Default Nekozuki HTTP API base URL (`SUISEI_NEKOZUKI_BASE_URL` / `--nekozuki-url`). */
  nekozukiBaseUrl?: string;
  /** Default Nekozuki lookup mode (`SUISEI_NEKOZUKI_MODE` / `--nekozuki-mode`). */
  nekozukiMode?: NekozukiLookupMode;
}

export const DEFAULT_CONFIG: Config = {
  databasePath: join(homedir(), ".suisei", "suisei.db"),
  dataRoot: join(homedir(), ".suisei"),
  port: 4317,
  host: "127.0.0.1",
  hintsDisabled: false,
  dynamicSubagentBudget: true,
  webAccessEnabled: true,
};

/**
 * Load configuration from the environment.
 *
 * `SUISEI_HOME` relocates everything at once, which is what a hosted
 * environment wants: one directory to mount, one directory to wipe.
 */
export function loadConfig(overrides: Partial<Config> = {}): Config {
  const home = process.env["SUISEI_HOME"] ? resolve(process.env["SUISEI_HOME"]) : undefined;
  const base = home ?? DEFAULT_CONFIG.dataRoot;

  const config: Config = {
    databasePath: process.env["SUISEI_DB"] ?? join(base, "suisei.db"),
    dataRoot: base,
    webRoot: process.env["SUISEI_WEB_ROOT"],
    agentModel: process.env["SUISEI_AGENT_MODEL"],
    plannerModel: process.env["SUISEI_PLANNER_MODEL"],
    supervisorModel: process.env["SUISEI_SUPERVISOR_MODEL"],
    judgeModel: process.env["SUISEI_JUDGE_MODEL"],
    provider: process.env["SUISEI_PROVIDER"],
    port: Number(process.env["SUISEI_PORT"] ?? DEFAULT_CONFIG.port),
    host: process.env["SUISEI_HOST"] ?? DEFAULT_CONFIG.host,
    hintsDisabled:
      process.env["BENCH_NO_HINTS"] === "1" ||
      process.env["BENCH_NO_HINTS"]?.toLowerCase() === "true" ||
      process.argv.includes("--no-hints"),
    dynamicSubagentBudget: !(
      process.env["SUISEI_DYNAMIC_SUBAGENT_BUDGET"] === "0" ||
      process.env["SUISEI_DYNAMIC_SUBAGENT_BUDGET"]?.toLowerCase() === "false" ||
      process.argv.includes("--no-dynamic-budget")
    ),
    webAccessEnabled: !(
      process.env["SUISEI_WEB_ACCESS"] === "0" ||
      process.env["SUISEI_WEB_ACCESS"]?.toLowerCase() === "false" ||
      process.argv.includes("--no-web-access")
    ),
    ...((resolveCliFlag("vollection-url") ?? process.env["SUISEI_VOLLECTION_BASE_URL"])
      ? {
          vollectionBaseUrl:
            resolveCliFlag("vollection-url") ?? process.env["SUISEI_VOLLECTION_BASE_URL"],
        }
      : {}),
    ...(parseVollectionMode(
      resolveCliFlag("vollection-mode") ?? process.env["SUISEI_VOLLECTION_MODE"],
    )
      ? {
          vollectionMode: parseVollectionMode(
            resolveCliFlag("vollection-mode") ?? process.env["SUISEI_VOLLECTION_MODE"],
          ),
        }
      : {}),
    ...((resolveCliFlag("nekozuki-url") ?? process.env["SUISEI_NEKOZUKI_BASE_URL"])
      ? {
          nekozukiBaseUrl:
            resolveCliFlag("nekozuki-url") ?? process.env["SUISEI_NEKOZUKI_BASE_URL"],
        }
      : {}),
    ...(parseLookupMode(
      resolveCliFlag("nekozuki-mode") ?? process.env["SUISEI_NEKOZUKI_MODE"],
    )
      ? {
          nekozukiMode: parseLookupMode(
            resolveCliFlag("nekozuki-mode") ?? process.env["SUISEI_NEKOZUKI_MODE"],
          ),
        }
      : {}),
  };

  // Only set when the operator explicitly widened it; leaving it undefined
  // keeps the Orchestrator default (60s) in force.
  const summaryTimeoutRaw = process.env["SUISEI_SUMMARY_TIMEOUT_MS"];
  if (summaryTimeoutRaw) {
    const parsed = Number(summaryTimeoutRaw);
    if (Number.isFinite(parsed) && parsed > 0) {
      config.summaryTimeoutMs = Math.floor(parsed);
    }
  }

  // A built web app in the workspace is served automatically. The CLI lives
  // in `packages/cli`, so the sibling web package is one level up.
  const localWeb = resolve(import.meta.dirname, "../../web/dist");
  if (!config.webRoot && existsSync(localWeb)) {
    config.webRoot = localWeb;
  }

  return { ...config, ...overrides };
}

function resolveCliFlag(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  if (index === -1) return undefined;
  const value = process.argv[index + 1];
  return value && !value.startsWith("--") ? value : undefined;
}

function parseVollectionMode(raw: string | undefined): VollectionLookupMode | undefined {
  return parseLookupMode(raw);
}

function parseLookupMode(raw: string | undefined): "auto" | "online" | "offline" | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  if (trimmed === "auto" || trimmed === "online" || trimmed === "offline") return trimmed;
  return undefined;
}
