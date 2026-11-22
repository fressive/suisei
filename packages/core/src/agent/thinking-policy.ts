import type { ThinkingLevel } from "../types.ts";

/** Logical agent role used to calibrate thinking depth. */
export type AgentThinkingRole = "planner" | "supervisor" | "judge" | "subagent" | "summary";

const THINKING_RANK: Record<string, number> = {
  off: 0,
  minimal: 1,
  low: 1,
  medium: 2,
  high: 3,
  xhigh: 4,
  max: 4,
};

export const SUBAGENT_THINKING_CAP: ThinkingLevel = "medium";

export function capThinkingLevel(configured: string, cap: ThinkingLevel): ThinkingLevel {
  const rank = THINKING_RANK[configured];
  if (rank === undefined) return cap;
  return rank <= THINKING_RANK[cap]! ? (configured as ThinkingLevel) : cap;
}

/**
 * Resolve effective thinking depth per agent role without ever raising above
 * the operator's configured `thinkingLevel` ceiling.
 *
 * Subagents are capped at `medium` across all rounds so multi-turn thinking
 * blocks do not grow O(N^2) in long cached prompt prefixes.
 *
 * Kept in its own module (separate from `pi-runtime.ts`) so tests that mock
 * `pi-runtime.ts` still preserve `resolveRoleThinkingLevel`.
 */
export function resolveRoleThinkingLevel(
  configured: ThinkingLevel | "" | undefined,
  role: AgentThinkingRole,
  _context?: { round?: number },
): ThinkingLevel | undefined {
  if (role === "summary") return "off";
  if (!configured) return undefined;
  switch (role) {
    case "supervisor":
    case "judge":
      return capThinkingLevel(configured, "low");
    case "planner":
    case "subagent":
      return capThinkingLevel(configured, SUBAGENT_THINKING_CAP);
  }
}
