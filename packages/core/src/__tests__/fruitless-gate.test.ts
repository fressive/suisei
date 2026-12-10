import { describe, expect, it } from "vitest";
import { rankOpenPossibilitiesByCost } from "../orchestrator/possibility-selector.ts";
import type { Fact, PossibilityWithSources } from "../types.ts";

/**
 * Task-level fruitless-ratio gate.
 *
 * `(asset, family)` saturation cannot stop breadth drift on its own: a planner
 * can always mint a fresh third path segment, which resets that family's
 * failure count to zero. This gate counts outcomes instead of path names, so
 * renaming does not escape it.
 */

const fact = (id: string, path: string, seq: number): Fact => ({
  id,
  taskId: "t",
  content: `content ${id}`,
  path,
  assetId: "asset_1",
  origin: "agent",
  discoveredBy: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  seq,
});

const possibility = (
  id: string,
  over: Partial<PossibilityWithSources> & { seq: number },
): PossibilityWithSources => ({
  id,
  taskId: "t",
  description: `desc ${id}`,
  creator: "planner",
  owner: null,
  claimedAt: null,
  lastSeenAt: null,
  toFactId: null,
  toGoalId: null,
  path: "surface/x/y",
  createdAt: "2026-01-01T00:00:00.000Z",
  concludedAt: null,
  supersededAt: null,
  sources: [],
  ...over,
});

/** An ended attempt that produced only a negative Fact. */
const failed = (id: string, seq: number, path = "surface/a/b"): PossibilityWithSources =>
  possibility(id, {
    seq,
    path,
    concludedAt: "2026-01-01T00:01:00.000Z",
    toFactId: `f_${id}`,
    sources: ["root"],
  });

const negativeFact = (id: string, seq: number): Fact => fact(id, "negative/surface/a/b", seq);

describe("fruitless-ratio gate", () => {
  const root = fact("root", "recon/entry", 1);

  it("stays off below the minimum sample count", () => {
    const ended = [1, 2, 3, 4, 5].map((i) => failed(`p${i}`, 10 + i));
    const facts = [root, ...ended.map((p, i) => negativeFact(`f_p${i + 1}`, 20 + i))];
    const open = possibility("open_bfs", { seq: 100, path: "surface/new/thing" });

    const ranked = rankOpenPossibilitiesByCost({
      possibilities: [...ended, open],
      facts,
      category: "web",
    });

    expect(ranked.fruitlessRatio).toBe(1);
    expect(ranked.fruitlessGateActive).toBe(false);
    expect(ranked.readyOrderedIds).toContain("open_bfs");
  });

  it("narrows dispatch to deep and goal-directed lines once most attempts are fruitless", () => {
    const ended = Array.from({ length: 10 }, (_, i) => failed(`p${i}`, 10 + i));
    const facts = [root, ...ended.map((_, i) => negativeFact(`f_p${i + 1}`, 20 + i))];
    const shallow = possibility("shallow", { seq: 100, path: "surface/another/variant" });
    const deep = possibility("deep", { seq: 101, path: "exploit/chain" });
    const harvest = possibility("harvest", { seq: 102, path: "harvest/read" });

    const ranked = rankOpenPossibilitiesByCost({
      possibilities: [...ended, shallow, deep, harvest],
      facts,
      category: "web",
      config: { fruitlessRatioThreshold: 0.4, fruitlessRatioMinSamples: 8 },
    });

    expect(ranked.fruitlessGateActive).toBe(true);
    // A three-segment surface path is exactly what renaming produces; it must
    // not slip through on an inferred `dfs` search mode.
    expect(ranked.readyOrderedIds).not.toContain("shallow");
    expect(ranked.readyOrderedIds).toContain("deep");
    expect(ranked.readyOrderedIds).toContain("harvest");
  });

  it("never starves the scheduler", () => {
    // Every open candidate is a shallow BFS line: the gate would empty the
    // dispatchable set, so it must fall back rather than stall the task.
    const ended = Array.from({ length: 10 }, (_, i) => failed(`p${i}`, 10 + i));
    const facts = [root, ...ended.map((_, i) => negativeFact(`f_p${i + 1}`, 20 + i))];
    const shallowA = possibility("shallow_a", { seq: 100, path: "surface/x/one" });
    const shallowB = possibility("shallow_b", { seq: 101, path: "surface/x/two" });

    const ranked = rankOpenPossibilitiesByCost({
      possibilities: [...ended, shallowA, shallowB],
      facts,
      category: "web",
      config: { fruitlessRatioThreshold: 0.4, fruitlessRatioMinSamples: 8 },
    });

    expect(ranked.readyOrderedIds.length).toBeGreaterThan(0);
    expect(ranked.fruitlessGateActive).toBe(false);
  });

  it("stays off when attempts keep producing positive Facts", () => {
    const ended = Array.from({ length: 10 }, (_, i) => failed(`p${i}`, 10 + i));
    // Half the attempts produced a positive Fact, so the ratio is 0.5 of the
    // assessed set only if all count as fruitless; make it clearly healthy.
    const facts = [
      root,
      ...ended.map((_, i) =>
        i < 8 ? fact(`f_p${i + 1}`, "vuln/something", 20 + i) : negativeFact(`f_p${i + 1}`, 20 + i),
      ),
    ];
    const open = possibility("open_bfs", { seq: 100, path: "surface/new/thing" });

    const ranked = rankOpenPossibilitiesByCost({
      possibilities: [...ended, open],
      facts,
      category: "web",
      config: { fruitlessRatioThreshold: 0.4, fruitlessRatioMinSamples: 8 },
    });

    expect(ranked.fruitlessRatio).toBeLessThan(0.4);
    expect(ranked.fruitlessGateActive).toBe(false);
    expect(ranked.readyOrderedIds).toContain("open_bfs");
  });
});

describe("fruitless gate: pivot lines", () => {
  const root = fact("root", "recon/entry", 1);
  const ended = Array.from({ length: 10 }, (_, i) => failed(`p${i}`, 10 + i));
  const facts = [root, ...ended.map((_, i) => negativeFact(`f_p${i + 1}`, 20 + i))];

  // An always-admitted anchor keeps the gate from tripping its starvation
  // fallback, so the assertion below observes the gate itself.
  const anchor = possibility("anchor", { seq: 200, path: "harvest/read" });

  const rank = (p: PossibilityWithSources) =>
    rankOpenPossibilitiesByCost({
      possibilities: [...ended, p, anchor],
      facts,
      category: "web",
      config: { fruitlessRatioThreshold: 0.4, fruitlessRatioMinSamples: 8 },
    });

  it("blocks a pivot with no strong positive Fact behind it", () => {
    const speculativePivot = possibility("speculative_pivot", {
      seq: 100,
      path: "vuln/speculative",
      sources: ["root"],
      costProfile: { goalProximity: "pivot", directSignalStrength: "strong" },
    });
    // `directSignalStrength: "strong"` is the planner rating a direction it has
    // not tried; it must not buy admission on its own.
    expect(rank(speculativePivot).readyOrderedIds).not.toContain("speculative_pivot");
  });

  it("admits a pivot backed by a vuln Fact in the graph", () => {
    const vuln = fact("vuln_fact", "vuln/auth/bypass", 90);
    const groundedPivot = possibility("grounded_pivot", {
      seq: 100,
      path: "vuln/follow-up",
      sources: ["vuln_fact"],
      costProfile: { goalProximity: "pivot", directSignalStrength: "weak" },
    });
    const ranked = rankOpenPossibilitiesByCost({
      possibilities: [...ended, groundedPivot, anchor],
      facts: [...facts, vuln],
      category: "web",
      config: { fruitlessRatioThreshold: 0.4, fruitlessRatioMinSamples: 8 },
    });
    expect(ranked.readyOrderedIds).toContain("grounded_pivot");
  });

  it("blocks discovery even when the planner rates it strong", () => {
    const discovery = possibility("discovery", {
      seq: 100,
      path: "surface/another/variant",
      sources: ["root"],
      costProfile: { goalProximity: "discovery", directSignalStrength: "strong" },
    });
    expect(rank(discovery).readyOrderedIds).not.toContain("discovery");
  });
});
