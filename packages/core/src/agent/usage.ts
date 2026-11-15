import type {
  AgentRunRecord,
  AgentTranscriptMessage,
  ModelTokenUsage,
  TokenUsageCounters,
  TokenUsageSummary,
} from "../types.ts";

function toNonNegNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

/** Create a zeroed set of token usage counters. */
export function createEmptyTokenUsageCounters(): TokenUsageCounters {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cached: 0,
    reasoning: 0,
    totalTokens: 0,
    cost: 0,
    calls: 0,
  };
}

/** Create an empty project/task/agent token usage summary. */
export function createEmptyTokenUsageSummary(): TokenUsageSummary {
  return {
    total: createEmptyTokenUsageCounters(),
    byModel: [],
  };
}

function splitCanonicalModel(raw: string): {
  model: string;
  provider?: string;
  modelId?: string;
} {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { model: "unknown" };
  }
  const slashIdx = trimmed.indexOf("/");
  if (slashIdx > 0 && slashIdx < trimmed.length - 1) {
    return {
      model: trimmed,
      provider: trimmed.slice(0, slashIdx),
      modelId: trimmed.slice(slashIdx + 1),
    };
  }
  return { model: trimmed, modelId: trimmed };
}

/**
 * Resolve a canonical `"provider/modelId"` key for a transcript message,
 * falling back cleanly to the parent agent run's configured model string.
 */
export function resolveMessageModelIdentity(
  msg: Pick<AgentTranscriptMessage, "model" | "provider">,
  fallbackModel?: string | null,
): { model: string; provider?: string; modelId?: string } {
  const msgProvider = typeof msg.provider === "string" ? msg.provider.trim() : "";
  const msgModel = typeof msg.model === "string" ? msg.model.trim() : "";
  const runModel = typeof fallbackModel === "string" ? fallbackModel.trim() : "";

  if (msgProvider && msgModel) {
    if (msgModel.startsWith(`${msgProvider}/`)) {
      return {
        model: msgModel,
        provider: msgProvider,
        modelId: msgModel.slice(msgProvider.length + 1),
      };
    }
    return {
      model: `${msgProvider}/${msgModel}`,
      provider: msgProvider,
      modelId: msgModel,
    };
  }

  if (msgModel) {
    if (runModel && !msgModel.includes("/") && runModel.endsWith(`/${msgModel}`)) {
      return splitCanonicalModel(runModel);
    }
    return splitCanonicalModel(msgModel);
  }

  if (runModel) {
    return splitCanonicalModel(runModel);
  }

  return { model: "unknown" };
}

function addCounters(
  target: TokenUsageCounters,
  delta: {
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
    cached?: number;
    reasoning?: number;
    totalTokens?: number;
    cost?: number;
    calls?: number;
  },
): void {
  const input = toNonNegNumber(delta.input);
  const output = toNonNegNumber(delta.output);
  const cacheRead = toNonNegNumber(delta.cacheRead);
  const cacheWrite = toNonNegNumber(delta.cacheWrite);
  const cached =
    delta.cached !== undefined && cacheRead === 0 && cacheWrite === 0
      ? toNonNegNumber(delta.cached)
      : cacheRead + cacheWrite;
  const reasoning = toNonNegNumber(delta.reasoning);
  const totalTokens =
    typeof delta.totalTokens === "number" && Number.isFinite(delta.totalTokens)
      ? Math.max(0, delta.totalTokens)
      : input + output + cached;
  const cost = toNonNegNumber(delta.cost);
  const calls = toNonNegNumber(delta.calls);

  target.input += input;
  target.output += output;
  target.cacheRead += cacheRead;
  target.cacheWrite += cacheWrite;
  target.cached += cached;
  target.reasoning += reasoning;
  target.totalTokens += totalTokens;
  target.cost += cost;
  target.calls += calls;
}

class TokenUsageAccumulator {
  private readonly total = createEmptyTokenUsageCounters();
  private readonly models = new Map<string, ModelTokenUsage>();

  addEntry(
    identity: { model: string; provider?: string; modelId?: string },
    delta: {
      input?: number;
      output?: number;
      cacheRead?: number;
      cacheWrite?: number;
      cached?: number;
      reasoning?: number;
      totalTokens?: number;
      cost?: number;
      calls?: number;
    },
  ): void {
    addCounters(this.total, delta);

    let bucket = this.models.get(identity.model);
    if (!bucket) {
      bucket = {
        model: identity.model,
        ...(identity.provider ? { provider: identity.provider } : {}),
        ...(identity.modelId ? { modelId: identity.modelId } : {}),
        ...createEmptyTokenUsageCounters(),
      };
      this.models.set(identity.model, bucket);
    } else {
      if (!bucket.provider && identity.provider) bucket.provider = identity.provider;
      if (!bucket.modelId && identity.modelId) bucket.modelId = identity.modelId;
    }
    addCounters(bucket, delta);
  }

  addSummary(summary: TokenUsageSummary | null | undefined): void {
    if (!summary) return;
    if (summary.byModel.length > 0) {
      for (const entry of summary.byModel) {
        this.addEntry(
          {
            model: entry.model || "unknown",
            ...(entry.provider ? { provider: entry.provider } : {}),
            ...(entry.modelId ? { modelId: entry.modelId } : {}),
          },
          entry,
        );
      }
      return;
    }
    if (summary.total.totalTokens > 0 || summary.total.calls > 0) {
      this.addEntry({ model: "unknown" }, summary.total);
    }
  }

  build(): TokenUsageSummary {
    const byModel = Array.from(this.models.values()).sort((a, b) => {
      if (b.totalTokens !== a.totalTokens) return b.totalTokens - a.totalTokens;
      return a.model.localeCompare(b.model);
    });
    return {
      total: { ...this.total },
      byModel,
    };
  }
}

/** Summarize token usage (I / O / Cached & per-model breakdown) from transcript messages. */
export function summarizeMessagesTokenUsage(
  messages: readonly AgentTranscriptMessage[],
  fallbackModel?: string | null,
): TokenUsageSummary {
  const acc = new TokenUsageAccumulator();
  for (const msg of messages) {
    if (!msg.usage) continue;
    const identity = resolveMessageModelIdentity(msg, fallbackModel);
    acc.addEntry(identity, {
      input: msg.usage.input,
      output: msg.usage.output,
      ...(msg.usage.cacheRead !== undefined ? { cacheRead: msg.usage.cacheRead } : {}),
      ...(msg.usage.cacheWrite !== undefined ? { cacheWrite: msg.usage.cacheWrite } : {}),
      ...(msg.usage.reasoning !== undefined ? { reasoning: msg.usage.reasoning } : {}),
      totalTokens: msg.usage.totalTokens,
      ...(msg.usage.cost !== undefined ? { cost: msg.usage.cost } : {}),
      calls: 1,
    });
  }
  return acc.build();
}

/** Summarize token usage across a collection of AgentRunRecords (e.g., for one Task or Project). */
export function summarizeRunsTokenUsage(
  runs: readonly Pick<AgentRunRecord, "model" | "messages">[],
): TokenUsageSummary {
  const acc = new TokenUsageAccumulator();
  for (const run of runs) {
    acc.addSummary(summarizeMessagesTokenUsage(run.messages, run.model));
  }
  return acc.build();
}

/** Merge multiple precomputed TokenUsageSummary values into one aggregate summary. */
export function mergeTokenUsageSummaries(
  summaries: readonly (TokenUsageSummary | null | undefined)[],
): TokenUsageSummary {
  const acc = new TokenUsageAccumulator();
  for (const summary of summaries) {
    acc.addSummary(summary);
  }
  return acc.build();
}
