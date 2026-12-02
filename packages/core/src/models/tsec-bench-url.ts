export const TSEC_BENCH_LLM_HOST_SUFFIX = ".tsecbench.gw";

function isTruthyEnvFlag(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const normalized = value.trim().toLowerCase();
  return normalized === "true" || normalized === "1" || normalized === "yes";
}

/**
 * Return `true` when TSec Benchmark sandbox mode is enabled via `TSEC_BENCH`
 * or lowercase `tsec_bench` environment variables.
 */
export function isTsecBenchEnvEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return isTruthyEnvFlag(env["TSEC_BENCH"]) || isTruthyEnvFlag(env["tsec_bench"]);
}

/**
 * Rewrite an LLM API URL into TSec Benchmark's HTTP proxy whitelist format:
 * - downgrades `https://` to `http://`
 * - appends `.tsecbench.gw` to the hostname if not already present (case-insensitive)
 */
export function toTsecBenchLlmUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return trimmed;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return trimmed;
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return trimmed;
  }

  if (parsed.protocol === "https:") {
    parsed.protocol = "http:";
  }

  const rawHost = parsed.hostname;
  if (rawHost && !rawHost.startsWith("[")) {
    const cleanHost = rawHost.replace(/\.+$/, "");
    if (cleanHost && !cleanHost.toLowerCase().endsWith(TSEC_BENCH_LLM_HOST_SUFFIX)) {
      try {
        parsed.hostname = `${cleanHost}${TSEC_BENCH_LLM_HOST_SUFFIX}`;
      } catch {
        // Leave hostname untouched if URL rejects assignment.
      }
    }
  }

  let formatted = parsed.toString();
  if (!trimmed.endsWith("/") && parsed.pathname === "/" && !parsed.search && !parsed.hash) {
    formatted = formatted.replace(/\/+$/, "");
  }
  return formatted;
}

/**
 * Resolve the effective LLM API base URL, applying TSec Benchmark whitelist
 * conversion when `TSEC_BENCH` / `tsec_bench` is enabled.
 */
export function resolveLlmBaseUrl(
  rawUrl: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return isTsecBenchEnvEnabled(env) ? toTsecBenchLlmUrl(rawUrl) : rawUrl;
}

/**
 * Return a shallow clone of a resolved Pi model whose `baseUrl` has been converted
 * into TSec Benchmark whitelist format when `TSEC_BENCH` / `tsec_bench` is enabled.
 */
export function withTsecBenchLlmModelUrl<T extends { baseUrl?: unknown }>(
  model: T,
  env: NodeJS.ProcessEnv = process.env,
): T {
  if (!isTsecBenchEnvEnabled(env)) return model;
  if (typeof model.baseUrl !== "string" || !model.baseUrl.trim()) return model;
  const rewritten = toTsecBenchLlmUrl(model.baseUrl);
  if (rewritten === model.baseUrl) return model;
  return {
    ...model,
    baseUrl: rewritten,
  };
}
