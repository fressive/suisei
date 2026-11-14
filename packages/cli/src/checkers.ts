import type { GoalChecker } from "@suisei/core";

/**
 * Built-in checkers.
 *
 * Small, dependency-free validators that make `checker_kind = 'programmatic'`
 * usable without writing a plugin. Platform-specific validation belongs in a
 * plugin (spec §7); these cover the generic cases.
 */

/**
 * A checker that passes when some Fact mentions the Goal's subject.
 *
 * The subject is a keyword list taken from the Goal's `criteria` field or its
 * description — crude, but it is a real programmatic check rather than an
 * agent's opinion, and it demonstrates the shape a plugin checker takes.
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
      const hit = ctx.facts.find((fact) => {
        const content = fact.content.toLowerCase();
        return keywords.some((keyword) => content.includes(keyword));
      });
      return hit
        ? {
            passed: true,
            reason: `事实 ${hit.id.slice(0, 8)} 命中关键词 ${keywords.join(", ")}`,
          }
        : {
            passed: false,
            reason: `没有事实命中关键词 ${keywords.join(", ")}`,
          };
    },
  };
}
