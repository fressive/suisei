import type {
  AgentRunRecord,
  AgentTranscriptMessage,
  Fact,
  FactSourceLink,
  FactSourceToolKind,
} from "../types.ts";

interface IndexedToolCall {
  msgIndex: number;
  blockIndex: number;
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  pairedResultText: string;
}

interface IndexedRun {
  run: AgentRunRecord;
  factIdSet: Set<string>;
  toolCalls: IndexedToolCall[];
}

function normalizeWhitespace(value: string): string {
  return value.trim().replace(/\s+/g, " ");
}

function stringArg(args: Record<string, unknown>, key: string): string {
  const val = args[key];
  return typeof val === "string" ? val : "";
}

function renderToolResultPlainText(msg: AgentTranscriptMessage): string {
  const parts: string[] = [];
  for (const block of msg.blocks) {
    if (block.type === "text") {
      parts.push(block.text);
    }
  }
  return parts.join("\n");
}

function indexAgentRun(run: AgentRunRecord): IndexedRun {
  const resultsByCallId = new Map<string, string>();
  for (const msg of run.messages) {
    if (msg.role === "toolResult" && msg.toolCallId) {
      resultsByCallId.set(msg.toolCallId, renderToolResultPlainText(msg));
    }
  }

  const toolCalls: IndexedToolCall[] = [];
  for (let msgIndex = 0; msgIndex < run.messages.length; msgIndex++) {
    const msg = run.messages[msgIndex]!;
    for (let blockIndex = 0; blockIndex < msg.blocks.length; blockIndex++) {
      const block = msg.blocks[blockIndex]!;
      if (block.type !== "toolCall") continue;
      toolCalls.push({
        msgIndex,
        blockIndex,
        id: block.id,
        name: block.name,
        arguments: block.arguments,
        pairedResultText: block.id ? (resultsByCallId.get(block.id) ?? "") : "",
      });
    }
  }

  return {
    run,
    factIdSet: new Set(run.factIds),
    toolCalls,
  };
}

function buildLink(
  fact: Fact,
  run: AgentRunRecord,
  call: IndexedToolCall | null,
  sourceKind: FactSourceToolKind,
): FactSourceLink {
  return {
    factId: fact.id,
    agentId: run.id,
    agentKind: run.kind,
    round: run.round,
    status: run.status,
    toolCallId: call ? call.id || null : null,
    toolName: call ? call.name : null,
    messageIndex: call ? call.msgIndex : null,
    blockIndex: call ? call.blockIndex : null,
    sourceKind,
  };
}

function matchesSubmitFlagFact(fact: Fact, submittedFlag: string): boolean {
  if (!submittedFlag) return false;
  const prefixes = [
    `平台接受提交的 flag: ${submittedFlag}`,
    `平台拒绝提交的 flag: ${submittedFlag}`,
  ];
  for (const prefix of prefixes) {
    if (!fact.content.startsWith(prefix)) continue;
    const nextChar = fact.content[prefix.length];
    if (nextChar === undefined || nextChar === "（" || nextChar === "(" || /\s/.test(nextChar)) {
      return true;
    }
  }
  return false;
}

function extractStartedAddresses(toolResultText: string): string[] {
  const firstLine = toolResultText.split(/\r?\n/, 1)[0] ?? "";
  const marker = "容器已启动，入口地址:";
  const idx = firstLine.indexOf(marker);
  if (idx === -1) return [];
  return firstLine
    .slice(idx + marker.length)
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function matchSubmitResultCall(
  fact: Fact,
  indexedRuns: readonly IndexedRun[],
): FactSourceLink | null {
  if (!fact.path.startsWith("validation/")) return null;
  const goalId = fact.path.slice("validation/".length);
  if (!goalId) return null;

  const factPassed = fact.content.includes("已满足，理由：");
  const factAccepted = fact.content.includes("部分成果已提交");
  const factFailed = fact.content.includes("未满足，理由：");
  if (!factPassed && !factAccepted && !factFailed) return null;

  let best: { score: number; run: AgentRunRecord; call: IndexedToolCall } | null = null;

  for (const entry of indexedRuns) {
    const isDiscoveredOwner = fact.discoveredBy === entry.run.id;
    // Manual/external checker calls without an agent id should only match if reason text explicitly aligns.
    if (fact.discoveredBy && fact.discoveredBy !== "checker" && !isDiscoveredOwner) {
      continue;
    }

    for (const call of entry.toolCalls) {
      if (call.name !== "submit_result") continue;
      if (stringArg(call.arguments, "goal_id").trim() !== goalId) continue;

      const text = call.pairedResultText;
      if (text) {
        if (factPassed && !text.startsWith("checker 判定: 通过")) continue;
        if (factAccepted && !text.startsWith("checker 判定: 部分成果已接受")) continue;
        if (factFailed && !text.startsWith("checker 判定: 不通过")) continue;
      }

      const firstLine = text.split(/\r?\n/, 1)[0] ?? "";
      const dashIdx = firstLine.indexOf("— ");
      const verdictReason = dashIdx !== -1 ? firstLine.slice(dashIdx + 2).trim() : "";
      const reasonMatches = Boolean(verdictReason && fact.content.includes(verdictReason));

      if (!isDiscoveredOwner && !reasonMatches) {
        continue;
      }

      const score = (isDiscoveredOwner ? 10 : 0) + (reasonMatches ? 5 : 0) + (text ? 1 : 0);
      if (!best || score > best.score) {
        best = { score, run: entry.run, call };
      }
    }
  }

  return best ? buildLink(fact, best.run, best.call, "submit_result") : null;
}

function resolveFactFromIndexedRuns(
  fact: Fact,
  indexedRuns: readonly IndexedRun[],
  runById: Map<string, IndexedRun>,
): FactSourceLink | null {
  if (fact.path === "__origin__" || fact.discoveredBy === "operator") {
    return null;
  }

  const primaryEntry = fact.discoveredBy ? runById.get(fact.discoveredBy) : undefined;
  const ownerEntries = indexedRuns.filter(
    (entry) => entry !== primaryEntry && entry.factIdSet.has(fact.id),
  );
  const otherEntries = indexedRuns.filter(
    (entry) => entry !== primaryEntry && !entry.factIdSet.has(fact.id),
  );
  const orderedEntries = [
    ...(primaryEntry ? [primaryEntry] : []),
    ...ownerEntries,
    ...otherEntries,
  ];
  const authoritativeEntries = [...(primaryEntry ? [primaryEntry] : []), ...ownerEntries];

  const shortId = fact.id.slice(0, 8);
  const normFactContent = normalizeWhitespace(fact.content);

  // 1. Exact `record_fact` creation match via `[shortId]` in paired toolResult.
  const createdMarker = `已实时写入 Fact [${shortId}]`;
  for (const entry of orderedEntries) {
    for (const call of entry.toolCalls) {
      if (call.name === "record_fact" && call.pairedResultText.includes(createdMarker)) {
        return buildLink(fact, entry.run, call, "record_fact");
      }
    }
  }

  // 2. Dedup marker / argument content match inside owning Agent runs (or fallback if no discoveredBy run exists).
  const shortIdMarker = `Fact [${shortId}]`;
  for (const entry of authoritativeEntries) {
    for (const call of entry.toolCalls) {
      if (call.name !== "record_fact") continue;
      if (
        call.pairedResultText.includes(shortIdMarker) ||
        normalizeWhitespace(stringArg(call.arguments, "content")) === normFactContent
      ) {
        return buildLink(fact, entry.run, call, "record_fact");
      }
    }
  }

  if (!primaryEntry && (!fact.discoveredBy || fact.discoveredBy === "platform")) {
    for (const entry of otherEntries) {
      for (const call of entry.toolCalls) {
        if (call.name !== "record_fact") continue;
        if (call.pairedResultText.includes(shortIdMarker)) {
          return buildLink(fact, entry.run, call, "record_fact");
        }
      }
    }
  }

  // 3. `submit_result` judgment Facts (`validation/<goalId>`).
  const submitResultMatch = matchSubmitResultCall(fact, orderedEntries);
  if (submitResultMatch) return submitResultMatch;

  // 4. `submit_flag` platform submission Facts (`validation/<externalId>`).
  if (
    fact.path.startsWith("validation/") &&
    (fact.content.startsWith("平台接受提交的 flag: ") ||
      fact.content.startsWith("平台拒绝提交的 flag: "))
  ) {
    const isAccepted = fact.content.startsWith("平台接受提交的 flag: ");
    const expectedText = isAccepted ? "平台接受了这个 flag" : "平台拒绝了这个 flag";
    const oppositeText = isAccepted ? "平台拒绝了这个 flag" : "平台接受了这个 flag";
    let argOnlyMatch: { run: AgentRunRecord; call: IndexedToolCall } | null = null;

    for (const entry of orderedEntries) {
      for (const call of entry.toolCalls) {
        if (call.name !== "submit_flag") continue;
        const submittedFlag = stringArg(call.arguments, "flag").trim();
        if (!matchesSubmitFlagFact(fact, submittedFlag)) continue;
        if (call.pairedResultText.startsWith(expectedText)) {
          return buildLink(fact, entry.run, call, "submit_flag");
        }
        if (!call.pairedResultText.startsWith(oppositeText) && !argOnlyMatch) {
          argOnlyMatch = { run: entry.run, call };
        }
      }
    }
    if (argOnlyMatch) {
      return buildLink(fact, argOnlyMatch.run, argOnlyMatch.call, "submit_flag");
    }
  }

  // 5. `container(action="start")` target address Facts.
  const containerPrefix = "靶场容器已就绪，入口地址 ";
  if (fact.content.startsWith(containerPrefix)) {
    const address = fact.content.slice(containerPrefix.length).trim();
    if (address) {
      for (const entry of indexedRuns) {
        for (const call of entry.toolCalls) {
          if (call.name !== "container") continue;
          if (stringArg(call.arguments, "action").trim() !== "start") continue;
          if (extractStartedAddresses(call.pairedResultText).includes(address)) {
            return buildLink(fact, entry.run, call, "container");
          }
        }
      }
    }
  }

  // 6. Agent-level fallback (e.g. `commitCandidates` JSON conclusion, completion Fact, or trimmed history).
  const fallbackEntry = primaryEntry ?? ownerEntries[0];
  if (fallbackEntry) {
    return buildLink(fact, fallbackEntry.run, null, "agent_summary");
  }

  return null;
}

/**
 * Resolve one Fact to its originating Agent run and tool call (if recorded in transcripts).
 */
export function resolveFactSourceLink(
  fact: Fact,
  runs: readonly AgentRunRecord[],
): FactSourceLink | null {
  if (runs.length === 0) return null;
  const indexedRuns = runs.map(indexAgentRun);
  const runById = new Map(indexedRuns.map((entry) => [entry.run.id, entry]));
  return resolveFactFromIndexedRuns(fact, indexedRuns, runById);
}

/**
 * Resolve every Fact in a Task to its originating Agent run and tool call, keyed by `factId`.
 */
export function resolveTaskFactSources(
  facts: readonly Fact[],
  runs: readonly AgentRunRecord[],
): Record<string, FactSourceLink> {
  if (facts.length === 0 || runs.length === 0) return {};
  const indexedRuns = runs.map(indexAgentRun);
  const runById = new Map(indexedRuns.map((entry) => [entry.run.id, entry]));
  const sources: Record<string, FactSourceLink> = {};

  for (const fact of facts) {
    const resolved = resolveFactFromIndexedRuns(fact, indexedRuns, runById);
    if (resolved) {
      sources[fact.id] = resolved;
    }
  }

  return sources;
}
