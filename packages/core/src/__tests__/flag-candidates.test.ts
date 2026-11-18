import { describe, expect, it } from "vitest";
import {
  extractAcceptedFlags,
  extractFlagTokens,
  extractJudgedFlags,
  goalsToSealFromAcceptedFlags,
  hasPlatformCompletionConfirmation,
  inferExpectedFlagCount,
  isAlreadyJudged,
  selectCandidate,
} from "../orchestrator/flag-candidates.ts";
import type { Fact, Goal } from "../types.ts";

/**
 * Flag candidates.
 *
 * On a multi-Goal Task the fallback judgment runs once per Goal, so without
 * this filter a single flag Fact could be submitted three times in one turn
 * and again the next round. The `validation/*` Facts record what has already
 * been answered; these functions read them back and skip the repeats.
 */

const fact = (path: string, content: string, seq = 1): Fact => ({
  id: `f_${path}_${seq}`,
  taskId: "t",
  content,
  path,
  assetId: null,
  origin: "system",
  discoveredBy: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  seq,
});

describe("flag token extraction", () => {
  it("pulls every flag{...} token", () => {
    expect(extractFlagTokens("拿到 flag{abc123} 和 flag{def456}")).toEqual([
      "flag{abc123}",
      "flag{def456}",
    ]);
  });

  it("ignores a bare token that is not wrapped", () => {
    expect(extractFlagTokens("admin flag is set, and the password is x")).toEqual([]);
  });

  it("finds nothing in ordinary prose", () => {
    expect(extractFlagTokens("页面标题是 Welcome")).toEqual([]);
  });
});

describe("judged flag bookkeeping", () => {
  it("collects flags from validation Facts, accepted or not", () => {
    const facts = [
      fact("validation/b-01", "平台接受提交的 flag: flag{aaa}（获得 50 分）"),
      fact("validation/b-01", "平台拒绝提交的 flag: flag{bbb}（flag 错误）", 2),
    ];
    const judged = extractJudgedFlags(facts);
    expect(judged.has("flag{aaa}")).toBe(true);
    expect(judged.has("flag{bbb}")).toBe(true);
  });

  it("separates the accepted set", () => {
    const facts = [
      fact("validation/b-01", "平台接受提交的 flag: flag{aaa}"),
      fact("validation/b-01", "平台拒绝提交的 flag: flag{bbb}", 2),
    ];
    const accepted = extractAcceptedFlags(facts);
    expect(accepted.has("flag{aaa}")).toBe(true);
    expect(accepted.has("flag{bbb}")).toBe(false);
  });

  it("ignores non-validation namespaces", () => {
    const facts = [fact("recon/host-a", "候选 flag{ccc} 待验证")];
    expect(extractJudgedFlags(facts).size).toBe(0);
  });

  it("matches a candidate against the judged set", () => {
    const judged = new Set(["flag{aaa}"]);
    expect(isAlreadyJudged(" flag{aaa} ", judged)).toBe(true);
    expect(isAlreadyJudged("flag{zzz}", judged)).toBe(false);
    expect(isAlreadyJudged("", judged)).toBe(false);
  });
});

describe("candidate selection", () => {
  it("prefers an unjudged flag over a generic Fact", () => {
    const verdict = selectCandidate(
      [fact("x", "随便一句结论"), fact("y", "拿到 flag{aaa}", 2)],
      new Set(),
    );
    expect(verdict.candidate).toBe("flag{aaa}");
  });

  it("skips an already-judged flag in favour of a new one", () => {
    const verdict = selectCandidate(
      [fact("x", "旧的 flag{aaa}"), fact("y", "新的 flag{bbb}", 2)],
      new Set(["flag{aaa}"]),
    );
    expect(verdict.candidate).toBe("flag{bbb}");
  });

  it("returns null when the only flag was already judged", () => {
    const verdict = selectCandidate([fact("x", "flag{aaa}")], new Set(["flag{aaa}"]));
    expect(verdict.candidate).toBeNull();
    expect(verdict.skipped?.reason).toContain("已提交过");
  });

  it("falls back to the last Fact when no flag is present", () => {
    const verdict = selectCandidate(
      [fact("x", "第一句", 1), fact("y", "最后一句结论", 2)],
      new Set(),
    );
    expect(verdict.candidate).toBe("最后一句结论");
  });

  it("returns null for an empty batch", () => {
    expect(selectCandidate([], new Set()).candidate).toBeNull();
  });

  it("yields only the new flag when a Fact carries both a judged and a fresh one", () => {
    const verdict = selectCandidate(
      [fact("x", "复测确认 flag{aaa}，另外拿到 flag{bbb}")],
      new Set(["flag{aaa}"]),
    );
    expect(verdict.candidate).toBe("flag{bbb}");
  });

  it("skips a Fact whose only flags were all judged, rather than resubmitting its prose", () => {
    // Handing the raw sentence to a flag checker is meaningless, and the flag
    // in it was already answered — there is nothing here to submit.
    const verdict = selectCandidate(
      [fact("x", "复测确认 flag{aaa}，附带新的 SQLi 位置")],
      new Set(["flag{aaa}"]),
    );
    expect(verdict.candidate).toBeNull();
    expect(verdict.skipped?.candidate).toBe("flag{aaa}");
  });
});

/** A Goal scored through `submit_flag` must be sealed exactly once. */
describe("goalsToSealFromAcceptedFlags", () => {
  const goal = (id: string, satisfied = false): Goal => ({
    id,
    taskId: "t",
    description: `flag ${id}`,
    checkerKind: "programmatic",
    checkerName: "tsec-submit",
    criteria: "",
    satisfied,
    satisfiedAt: satisfied ? "2026-01-01T00:00:00.000Z" : null,
    satisfiedByFactId: null,
    createdAt: "2026-01-01T00:00:00.000Z",
  });

  it("seals one open Goal per accepted flag, not all Goals", () => {
    const goals = [goal("g1"), goal("g2"), goal("g3"), goal("g4")];
    expect(goalsToSealFromAcceptedFlags(new Set(["flag{aaa}"]), goals)).toEqual(["g1"]);
    expect(goalsToSealFromAcceptedFlags(new Set(["flag{aaa}", "flag{bbb}"]), goals)).toEqual([
      "g1",
      "g2",
    ]);
  });

  it("counts Goals already sealed through the checker path", () => {
    const goals = [goal("g1", true), goal("g2"), goal("g3")];
    // One flag won one Goal already; without a second accepted flag there is
    // nothing left to seal, even though two Goals are still open.
    expect(goalsToSealFromAcceptedFlags(new Set(["flag{aaa}"]), goals)).toEqual([]);
    expect(goalsToSealFromAcceptedFlags(new Set(["flag{aaa}", "flag{bbb}"]), goals)).toEqual([
      "g2",
    ]);
  });

  it("does not mint extra seals for duplicate submissions", () => {
    const goals = [goal("g1"), goal("g2")];
    const facts = [
      fact("validation/b-01", "平台接受提交的 flag: flag{aaa}（获得 300 分）", 1),
      fact("validation/b-01", "平台接受提交的 flag: flag{aaa}（该 flag 已提交过）", 2),
    ];
    expect(goalsToSealFromAcceptedFlags(extractAcceptedFlags(facts), goals)).toEqual(["g1"]);
  });

  it("leaves no seal when there is no accepted flag", () => {
    const facts = [fact("validation/b-01", "平台拒绝提交的 flag: flag{bbb}（flag 错误）")];
    expect(goalsToSealFromAcceptedFlags(extractAcceptedFlags(facts), [goal("g1")])).toEqual([]);
  });

  it("ignores Goals from other checkers and manual Goals", () => {
    const manual = { ...goal("m1"), checkerKind: "manual" as const };
    const other = { ...goal("o1"), checkerName: "external-marker" };
    expect(
      goalsToSealFromAcceptedFlags(new Set(["flag{aaa}"]), [manual, other, goal("g1")]),
    ).toEqual(["g1"]);
  });

  it("never seals a single lumped multi-flag Goal until all flags or completion confirmation arrive", () => {
    const lumped: Goal = {
      ...goal("g_lump"),
      description: "取得 b-02 的全部 6 个 flag",
      criteria: "平台接受全部 6 个 flag",
    };

    // Only 2 of 6 accepted (matching b-02/b-03 partial submit_result Facts) -> must NOT seal!
    const partialFacts = [
      fact(
        "validation/g_lump",
        "checker 确认 goal g_lump 部分成果已提交（Goal 尚未全部满足）：平台接受提交的 flag: flag{1}；flag 正确，获得 300 分，累计 300 分，还剩 5 个 flag",
        1,
      ),
      fact(
        "validation/g_lump",
        "checker 确认 goal g_lump 部分成果已提交（Goal 尚未全部满足）：平台接受提交的 flag: flag{2}；flag 正确，获得 300 分，累计 600 分，还剩 4 个 flag",
        2,
      ),
    ];
    expect(inferExpectedFlagCount([lumped], partialFacts)).toBe(6);
    expect(hasPlatformCompletionConfirmation(partialFacts)).toBe(false);
    expect(
      goalsToSealFromAcceptedFlags(extractAcceptedFlags(partialFacts), [lumped], {
        facts: partialFacts,
      }),
    ).toEqual([]);
    // Even without options, Goal description reveals 6 flags are needed.
    expect(goalsToSealFromAcceptedFlags(new Set(["flag{1}", "flag{2}"]), [lumped])).toEqual([]);

    // Explicit "拿全部 flag" without numeric count also stays fail-closed on partial facts.
    const uncountedLump: Goal = {
      ...goal("g_uncounted"),
      description: "拿全部 flag",
      criteria: "platform accepts flags",
    };
    expect(
      goalsToSealFromAcceptedFlags(new Set(["flag{1}"]), [uncountedLump], {
        facts: partialFacts,
      }),
    ).toEqual([]);

    // Seals once platform confirms completion ("本题已全部通关").
    const completedFacts = [
      ...partialFacts,
      fact(
        "validation/b-02",
        "平台接受提交的 flag: flag{6}（flag 正确，获得 300 分，累计 1800 分，本题已全部通关）",
        6,
      ),
    ];
    expect(hasPlatformCompletionConfirmation(completedFacts)).toBe(true);
    expect(
      goalsToSealFromAcceptedFlags(extractAcceptedFlags(completedFacts), [lumped], {
        facts: completedFacts,
        taskFlagCount: 6,
      }),
    ).toEqual(["g_lump"]);
  });
});
