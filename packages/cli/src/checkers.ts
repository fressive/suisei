import type { GoalChecker } from "@suisei/core";

/**
 * Built-in checkers.
 *
 * Small, dependency-free validators that make `checker_kind = 'programmatic'`
 * usable without writing a plugin. Platform-specific validation belongs in a
 * plugin (spec §7); these cover the generic cases.
 */

/**
 * A checker that passes when the **submitted result** mentions the Goal's
 * subject.
 *
 * The checker judges the result the Subagent submitted, not the Fact graph —
 * the result is the thing under judgment (a flag, an RCE claim, a SQLi
 * finding). The graph is context for the judge, not the subject.
 *
 * Crude, but it is a real programmatic check rather than an agent's opinion,
 * and it demonstrates the shape a plugin checker takes.
 */
export function createMentionsChecker(name: string, subject: string | undefined): GoalChecker {
  const keywords = (subject ?? "")
    .split(/[\s,，、]+/)
    .map((word) => word.trim().toLowerCase())
    .filter((word) => word.length > 0);

  return {
    name,
    async verify(ctx) {
      if (keywords.length === 0) {
        return {
          passed: false,
          reason: "checker 没有配置判定关键词，无法判定。",
        };
      }
      // The result under judgment. Fall back to a Fact scan when the agent
      // submitted nothing — an agent that forgot to submit still gets its
      // evidence considered.
      const result = ctx.result || ctx.candidate || "";
      if (result) {
        const lowered = result.toLowerCase();
        const hit = keywords.find((keyword) => lowered.includes(keyword));
        return hit
          ? {
              passed: true,
              reason: `结果命中关键词 "${hit}"`,
            }
          : {
              passed: false,
              reason: `结果未命中关键词 ${keywords.join(", ")}`,
            };
      }

      const factHit = ctx.facts.find((fact) => {
        const content = fact.content.toLowerCase();
        return keywords.some((keyword) => content.includes(keyword));
      });
      return factHit
        ? {
            passed: true,
            reason: `事实 ${factHit.id.slice(0, 8)} 命中关键词 ${keywords.join(", ")}`,
          }
        : {
            passed: false,
            reason: `既没有提交结果，也没有事实命中关键词 ${keywords.join(", ")}`,
          };
    },
  };
}
