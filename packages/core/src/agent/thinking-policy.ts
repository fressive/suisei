import type { ThinkingLevel } from "../types.ts";

/** Logical agent role used to calibrate thinking depth. */
export type AgentThinkingRole = "planner" | "supervisor" | "judge" | "subagent" | "summary";

const THINKING_RANK: Record<ThinkingLevel, number> = {
  off: 0,
  low: 1,
  medium: 2,
  high: 3,
};

function capThinkingLevel(configured: ThinkingLevel, cap: ThinkingLevel): ThinkingLevel {
  return THINKING_RANK[configured] <= THINKING_RANK[cap] ? configured : cap;
}

/**
 * Resolve effective thinking depth per agent role and exploration round without
 * ever raising above the operator's configured `thinkingLevel` ceiling.
 *
 * Kept in its own module (separate from `pi-runtime.ts`) so tests that mock
 * `pi-runtime.ts` still preserve `resolveRoleThinkingLevel`.
 */
export function resolveRoleThinkingLevel(
  configured: ThinkingLevel | "" | undefined,
  role: AgentThinkingRole,
  context?: { round?: number },
): ThinkingLevel | undefined {
  if (role === "summary") return "off";
  if (!configured) return undefined;
  switch (role) {
    case "supervisor":
    case "judge":
      return capThinkingLevel(configured, "low");
    case "planner":
      return capThinkingLevel(configured, "medium");
    case "subagent":
      if (context?.round !== undefined && context.round <= 1) {
        return capThinkingLevel(configured, "medium");
      }
      return configured;
  }
}
