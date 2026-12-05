import type { PossibilitySearchMode, ThinkingLevel } from "../types.ts";

/** Logical agent role used to calibrate thinking depth. */
export type AgentThinkingRole = "planner" | "supervisor" | "judge" | "recover" | "subagent" | "summary";

const THINKING_RANK: Record<string, number> = {
  off: 0,
  minimal: 1,
  low: 1,
  medium: 2,
  high: 3,
  xhigh: 4,
  max: 4,
};

export function capThinkingLevel(configured: string, cap: ThinkingLevel): ThinkingLevel {
  const rank = THINKING_RANK[configured];
  if (rank === undefined) return cap;
  return rank <= THINKING_RANK[cap]! ? (configured as ThinkingLevel) : cap;
}

/**
 * Resolve effective thinking depth per agent role without ever raising above
 * the operator's configured `thinkingLevel` ceiling.
 *
 * `planner` and `subagent` pass through the operator's configured level
 * directly (including `high`, `xhigh`, `max`), `supervisor`, `judge`, and
 * `recover` stay capped at `low`, and `summary` uses `off`.
 *
 * Kept in its own module (separate from `pi-runtime.ts`) so tests that mock
 * `pi-runtime.ts` still preserve `resolveRoleThinkingLevel`.
 */
export function resolveRoleThinkingLevel(
  configured: ThinkingLevel | "" | undefined,
  role: AgentThinkingRole,
  context?: { round?: number; searchMode?: PossibilitySearchMode },
): ThinkingLevel | undefined {
  if (role === "summary") return "off";
  if (!configured) return undefined;
  switch (role) {
    case "supervisor":
    case "judge":
    case "recover":
      return capThinkingLevel(configured, "low");
    case "planner":
      return configured;
    case "subagent":
      if (context?.searchMode === "bfs") {
        return capThinkingLevel(configured, "medium");
      }
      return configured;
  }
}
