import { now } from "../ids.ts";
import type { EdgeOperation, EdgeOperationSideEffect } from "../types.ts";

export const MAX_EDGE_OPERATIONS_PER_EDGE = 8;
export const MAX_EDGE_OPERATION_COMMAND_CHARS = 2_000;
export const MAX_EDGE_OPERATIONS_JSON_BYTES = 8_192;

const DESTRUCTIVE_COMMAND_PATTERNS: readonly RegExp[] = [
  /\brm\s+-[a-z]*[rf][a-z]*\s+(?!\/tmp\/|\.\/artifacts\/|artifacts\/)/i,
  /\bshred\b|\bmkfs(?:\.\w+)?\b|\bdd\s+if=/i,
  /\b(?:shutdown|reboot|poweroff|halt)\b/i,
  /\bsystemctl\s+(?:stop|restart|disable|mask)\b/i,
  /\bkill\s+-9\b|\bpkill\s+-9\b|\bkillall\b/i,
  /\b(?:DROP\s+(?:DATABASE|SCHEMA|TABLE)|TRUNCATE\s+TABLE|DELETE\s+FROM)\b/i,
  /-X\s*['"]?DELETE['"]?\b|--request(?:=|\s+)['"]?DELETE['"]?\b/i,
  /\brequests\.delete\s*\(/i,
  />\s*\/(?:etc|var\/www|app|srv|usr)\//i,
];

const STATE_SETUP_COMMAND_PATTERNS: readonly RegExp[] = [
  /(?:^|\s)(?:-c|--cookie-jar)\s+\S+/,
  /\bSet-Cookie\b|\bAuthorization:\s*Bearer\b|\bX-WP-Nonce\b|\bX-CSRF-Token\b/i,
  /(?:-X\s*['"]?POST['"]?|--request(?:=|\s+)['"]?POST['"]?|(?:\s|^)(?:-d|--data|--data-raw|--data-binary|--data-urlencode|-F|--form)\b|\brequests\.post\s*\()[\s\S]*\/(?:login|signin|auth|token|session|register|signup|oauth|nonce)\b/i,
  /\/(?:login|signin|auth|token|session|register|signup|oauth|nonce)\b[\s\S]*(?:-X\s*['"]?POST['"]?|--request(?:=|\s+)['"]?POST['"]?|(?:\s|^)(?:-d|--data|--data-raw|--data-binary|--data-urlencode|-F|--form)\b|\brequests\.post\s*\()/i,
  /\b(?:action|method)=['"]?(?:rest-nonce|login|auth|register|token)\b/i,
];

const REVERSIBLE_WRITE_COMMAND_PATTERNS: readonly RegExp[] = [
  /-X\s*['"]?(?:POST|PUT|PATCH)['"]?\b|--request(?:=|\s+)['"]?(?:POST|PUT|PATCH)['"]?\b/i,
  /(?:\s|^)(?:-d|--data|--data-raw|--data-binary|--data-urlencode|-F|--form)\b/,
  /\brequests\.(?:post|put|patch)\s*\(/i,
  /\b(?:curl|http)\b.*(?:upload|create|update|save|import|submit)/i,
];

const STATIC_LOCAL_INSPECT_PATTERN =
  /^\s*(?:cat|head|tail|sed|awk|grep|rg|find|ls|pwd|wc|file|strings|objdump|readelf|stat|less|more|jq)\b/;

const DISCOVERY_OR_BRUTE_FORCE_LOOP_RE =
  /(?:^\s*for\s+\w+\s+in\b|^\s*while\s+(?:IFS=|\S+\s+)?read\b|\b(?:ffuf|hydra|gobuster|feroxbuster|dirsearch|wfuzz|nikto|nuclei|sqlmap)\b)/m;

/** True when a command looks like a brute-force, spray, or endpoint enumeration loop. */
export function isDiscoveryOrBruteForceCommand(command: string): boolean {
  return DISCOVERY_OR_BRUTE_FORCE_LOOP_RE.test(command);
}

/** True when a stored command was truncated or contains an unclosed heredoc block. */
export function isIncompleteCommand(command: string): boolean {
  const trimmed = command.trim();
  if (!trimmed) return true;
  if (trimmed.endsWith("...")) return true;
  const heredocMatch = /<<-?\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?/.exec(trimmed);
  if (heredocMatch?.[1]) {
    const marker = escapeRegExp(heredocMatch[1]);
    const hasCloser = new RegExp(`(?:^|\\r?\\n)${marker}(?:\\r?\\n|$)`).test(
      trimmed.slice(heredocMatch.index + heredocMatch[0].length),
    );
    if (!hasCloser) return true;
  }
  return false;
}

const EXTRACT_HINT_PATTERNS: ReadonlyArray<{ label: string; regex: RegExp }> = [
  { label: "cookie", regex: /(?:-c|--cookie-jar)\s+\S+|\bSet-Cookie\s*:/i },
  { label: "token", regex: /\b(?:access_?token|auth_?token|bearer|jwt|token)\b/i },
  { label: "nonce", regex: /\b(?:rest-nonce|_?wpnonce|csrf(?:_token)?|xsrf|nonce)\b/i },
  { label: "session", regex: /\b(?:session(?:_id)?|PHPSESSID|connect\.sid|JSESSIONID)\b/i },
];

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isValidSideEffect(value: unknown): value is EdgeOperationSideEffect {
  return (
    value === "read_only" ||
    value === "state_setup" ||
    value === "reversible_write" ||
    value === "destructive"
  );
}

/**
 * Parse and validate serialized `EdgeOperation[]` payloads from SQLite or archive JSON.
 * Returns `undefined` when absent or empty so legacy Possibility equality stays clean.
 */
export function parseEdgeOperations(raw: unknown): EdgeOperation[] | undefined {
  let parsed: unknown = raw;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return undefined;
    }
  }
  if (!Array.isArray(parsed) || parsed.length === 0) return undefined;

  const normalized: EdgeOperation[] = [];
  for (let i = 0; i < parsed.length; i++) {
    const item = parsed[i];
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const command = typeof obj["command"] === "string" ? obj["command"].trim() : "";
    if (!command) continue;
    const tool =
      typeof obj["tool"] === "string" && obj["tool"].trim() ? obj["tool"].trim() : "bash";
    const sideEffect: EdgeOperationSideEffect = isValidSideEffect(obj["sideEffect"])
      ? obj["sideEffect"]
      : "read_only";
    const replayable =
      typeof obj["replayable"] === "boolean"
        ? obj["replayable"] && sideEffect !== "destructive"
        : sideEffect === "state_setup";
    const seq =
      typeof obj["seq"] === "number" && Number.isFinite(obj["seq"]) ? obj["seq"] : i + 1;
    const extracts = Array.isArray(obj["extracts"])
      ? obj["extracts"].filter((v): v is string => typeof v === "string" && v.trim().length > 0)
      : undefined;
    const exitCode =
      typeof obj["exitCode"] === "number" && Number.isFinite(obj["exitCode"])
        ? obj["exitCode"]
        : undefined;
    const containerEpoch =
      typeof obj["containerEpoch"] === "number" && Number.isFinite(obj["containerEpoch"])
        ? obj["containerEpoch"]
        : undefined;
    const capturedAt = typeof obj["capturedAt"] === "string" ? obj["capturedAt"] : undefined;

    normalized.push({
      seq,
      tool,
      command: clampCommand(command),
      sideEffect,
      replayable,
      ...(extracts && extracts.length > 0 ? { extracts } : {}),
      ...(exitCode !== undefined ? { exitCode } : {}),
      ...(containerEpoch !== undefined ? { containerEpoch } : {}),
      ...(capturedAt ? { capturedAt } : {}),
    });
  }

  return normalized.length > 0 ? capEdgeOperations(normalized) : undefined;
}

export function serializeEdgeOperations(
  operations: readonly EdgeOperation[] | undefined,
): string | null {
  if (!operations || operations.length === 0) return null;
  const bounded = capEdgeOperations(operations);
  return bounded.length > 0 ? JSON.stringify(bounded) : null;
}

function clampCommand(command: string): string {
  const trimmed = command.trim();
  if (trimmed.length <= MAX_EDGE_OPERATION_COMMAND_CHARS) return trimmed;
  return `${trimmed.slice(0, MAX_EDGE_OPERATION_COMMAND_CHARS - 3)}...`;
}

/**
 * Keep the tail of `operations` within count and serialized byte ceilings,
 * preferring `state_setup` and `destructive` entries over routine `read_only` steps.
 */
export function capEdgeOperations(operations: readonly EdgeOperation[]): EdgeOperation[] {
  const sanitized = operations
    .map((op) => ({
      ...op,
      command: clampCommand(op.command),
      replayable: op.sideEffect === "destructive" ? false : op.replayable,
    }))
    .filter((op) => op.command.length > 0);

  let selected = sanitized;
  if (selected.length > MAX_EDGE_OPERATIONS_PER_EDGE) {
    const important = selected.filter(
      (op) => op.sideEffect === "state_setup" || op.sideEffect === "destructive",
    );
    const tailBudget = MAX_EDGE_OPERATIONS_PER_EDGE;
    const importantSlice = important.slice(-Math.min(important.length, tailBudget));
    const importantSeqs = new Set(importantSlice.map((op) => op.seq));
    const remainingSlots = tailBudget - importantSlice.length;
    const tailOthers =
      remainingSlots > 0
        ? selected.filter((op) => !importantSeqs.has(op.seq)).slice(-remainingSlots)
        : [];
    selected = [...importantSlice, ...tailOthers].sort((a, b) => a.seq - b.seq);
  }

  while (selected.length > 1 && JSON.stringify(selected).length > MAX_EDGE_OPERATIONS_JSON_BYTES) {
    const dropIdx = selected.findIndex(
      (op) => op.sideEffect !== "state_setup" && op.sideEffect !== "destructive",
    );
    selected.splice(dropIdx >= 0 ? dropIdx : 0, 1);
  }
  return selected;
}

/**
 * Replace task-specific container `host:port` (and unambiguous host) literals
 * with positional placeholders (`{{target_0}}`, `{{target_1}}`, `{{target_host_0}}`)
 * so recorded operations remain replayable when the container restarts on a new IP.
 */
export function parameterizeCommandForAssets(
  command: string,
  assetAddresses: readonly string[],
): string {
  let result = command;
  const cleanAddresses = Array.from(
    new Set(assetAddresses.map((a) => a.trim()).filter(Boolean)),
  );
  for (let i = 0; i < cleanAddresses.length; i++) {
    const addr = cleanAddresses[i]!;
    result = result.replace(new RegExp(escapeRegExp(addr), "g"), `{{target_${i}}}`);
    const host = addr.split(":")[0]?.trim();
    if (host && host.includes(".") && host !== "127.0.0.1" && host !== "localhost") {
      result = result.replace(
        new RegExp(`(?<![\\d.])${escapeRegExp(host)}(?![\\d.:])`, "g"),
        `{{target_host_${i}}}`,
      );
    }
  }
  return result;
}

/**
 * Expand `{{target_i}}` and `{{target_host_i}}` placeholders using live addresses.
 * Returns `null` when a placeholder cannot be satisfied (no active addresses).
 */
export function resolveCommandTargets(
  command: string,
  liveAddresses: readonly string[],
): string | null {
  const cleanAddresses = Array.from(
    new Set(liveAddresses.map((a) => a.trim()).filter(Boolean)),
  );
  if (
    (/\{\{target(?:_host)?_\d+\}\}/.test(command) || /\{\{target\}\}/.test(command)) &&
    cleanAddresses.length === 0
  ) {
    return null;
  }

  let resolved = command.replace(/\{\{target\}\}/g, cleanAddresses[0] ?? "");
  resolved = resolved.replace(/\{\{target_(\d+)\}\}/g, (_match, rawIdx: string) => {
    const idx = Number(rawIdx);
    return cleanAddresses[idx] ?? cleanAddresses[0] ?? "";
  });
  resolved = resolved.replace(/\{\{target_host_(\d+)\}\}/g, (_match, rawIdx: string) => {
    const idx = Number(rawIdx);
    const addr = cleanAddresses[idx] ?? cleanAddresses[0] ?? "";
    return addr.split(":")[0]?.trim() ?? addr;
  });
  return resolved;
}

/** Classify a bash command generically by side-effect and replayability. */
export function classifyBashOperation(input: {
  command: string;
  exitCode?: number;
  outputText?: string;
  forceStateSetup?: boolean;
}): {
  sideEffect: EdgeOperationSideEffect;
  replayable: boolean;
  extracts?: string[];
} {
  const { command, outputText = "", forceStateSetup = false } = input;
  const combined = `${command}\n${outputText.slice(0, 1_500)}`;

  if (DESTRUCTIVE_COMMAND_PATTERNS.some((re) => re.test(command))) {
    return { sideEffect: "destructive", replayable: false };
  }

  const extracts = EXTRACT_HINT_PATTERNS.filter((item) => item.regex.test(combined)).map(
    (item) => item.label,
  );
  const uniqueExtracts = extracts.length > 0 ? Array.from(new Set(extracts)) : undefined;
  const isLoopOrDiscovery = isDiscoveryOrBruteForceCommand(command);
  const completeCommand =
    command.trim().length <= MAX_EDGE_OPERATION_COMMAND_CHARS && !isIncompleteCommand(command);
  const succeeded = (input.exitCode ?? 0) === 0;

  if (
    !isLoopOrDiscovery &&
    (forceStateSetup ||
      (!STATIC_LOCAL_INSPECT_PATTERN.test(command) &&
        succeeded &&
        STATE_SETUP_COMMAND_PATTERNS.some((re) => re.test(combined))))
  ) {
    return {
      sideEffect: "state_setup",
      replayable: succeeded && completeCommand,
      ...(uniqueExtracts ? { extracts: uniqueExtracts } : {}),
    };
  }

  if (
    !STATIC_LOCAL_INSPECT_PATTERN.test(command) &&
    REVERSIBLE_WRITE_COMMAND_PATTERNS.some((re) => re.test(command))
  ) {
    return {
      sideEffect: "reversible_write",
      replayable: false,
      ...(uniqueExtracts ? { extracts: uniqueExtracts } : {}),
    };
  }

  return {
    sideEffect: "read_only",
    replayable: false,
    ...(uniqueExtracts ? { extracts: uniqueExtracts } : {}),
  };
}

export interface EdgeOperationRecorderOptions {
  /** Ordered target addresses used to normalize concrete host:port values. */
  resolveAssetAddresses: () => string[];
  resolveContainerEpoch?: () => number | undefined;
}

/**
 * Per-Subagent sliding buffer that converts tool executions into compact,
 * target-parameterized `EdgeOperation[]` entries whenever a Fact is recorded
 * or a Possibility concludes.
 */
export class EdgeOperationRecorder {
  private readonly options: EdgeOperationRecorderOptions;
  private readonly operations: EdgeOperation[] = [];
  private seqCounter = 0;
  private lastDrainedSeq = 0;

  constructor(options: EdgeOperationRecorderOptions) {
    this.options = options;
  }

  recordExecution(input: {
    tool: string;
    command: string;
    exitCode?: number;
    outputText?: string;
    forceStateSetup?: boolean;
  }): void {
    const rawCmd = input.command.trim();
    if (!rawCmd) return;

    const addresses = this.options.resolveAssetAddresses();
    const parameterized = clampCommand(parameterizeCommandForAssets(rawCmd, addresses));
    const classified = classifyBashOperation({
      command: rawCmd,
      ...(input.exitCode !== undefined ? { exitCode: input.exitCode } : {}),
      ...(input.outputText !== undefined ? { outputText: input.outputText } : {}),
      ...(input.forceStateSetup ? { forceStateSetup: true } : {}),
    });

    const last = this.operations[this.operations.length - 1];
    if (
      last &&
      last.tool === input.tool &&
      last.command === parameterized &&
      last.exitCode === input.exitCode
    ) {
      return;
    }

    this.seqCounter += 1;
    const containerEpoch = this.options.resolveContainerEpoch?.();
    const entry: EdgeOperation = {
      seq: this.seqCounter,
      tool: input.tool,
      command: parameterized,
      sideEffect: classified.sideEffect,
      replayable: classified.replayable,
      ...(classified.extracts ? { extracts: classified.extracts } : {}),
      ...(input.exitCode !== undefined ? { exitCode: input.exitCode } : {}),
      ...(containerEpoch !== undefined ? { containerEpoch } : {}),
      capturedAt: now(),
    };
    this.operations.push(entry);
    if (this.operations.length > 32) {
      this.operations.splice(0, this.operations.length - 32);
    }
  }

  /**
   * Snapshot incremental operations since the previous Fact commit (or include
   * active `state_setup` / `destructive` anchors if nothing new ran in between).
   */
  captureForFact(options?: { stateSetupHint?: boolean }): EdgeOperation[] | undefined {
    const fresh = this.operations.filter((op) => op.seq > this.lastDrainedSeq);
    if (fresh.length > 0) {
      this.lastDrainedSeq = fresh[fresh.length - 1]!.seq;
      const tagged = options?.stateSetupHint
        ? fresh.map((op) => {
            if (op.sideEffect === "destructive" || isDiscoveryOrBruteForceCommand(op.command)) {
              return op;
            }
            const complete =
              op.command.trim().length <= MAX_EDGE_OPERATION_COMMAND_CHARS &&
              !isIncompleteCommand(op.command);
            return {
              ...op,
              sideEffect: "state_setup" as const,
              replayable: (op.exitCode ?? 0) === 0 && complete,
            };
          })
        : fresh;
      return capEdgeOperations(tagged);
    }
    return undefined;
  }

  /** Snapshot all key operations observed during this Subagent run for final edge conclusion. */
  snapshotAll(): EdgeOperation[] | undefined {
    if (this.operations.length === 0) return undefined;
    return capEdgeOperations(this.operations);
  }
}
