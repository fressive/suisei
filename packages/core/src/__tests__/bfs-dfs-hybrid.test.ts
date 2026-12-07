import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentSessionHandle, PiSessionOptions } from "../agent/pi-runtime.ts";
import { buildDiscoveryPrompt, buildDiscoverySystemPrompt } from "../agent/prompts.ts";
import { createSandboxedBuiltinTools } from "../agent/sandbox-tools.ts";
import { resolveRoleThinkingLevel } from "../agent/thinking-policy.ts";
import { CheckerService } from "../checker/checker-service.ts";
import { CheckerRegistry } from "../checker/types.ts";
import type { AssembledContext } from "../context/context.ts";
import { Database } from "../db/database.ts";
import { GraphService } from "../graph/graph-service.ts";
import {
  inferFallbackCostProfile,
  parsePossibilityCostProfile,
  resolvePossibilitySearchMode,
} from "../graph/possibility-cost.ts";
import { Orchestrator } from "../orchestrator/orchestrator.ts";
import { buildPlanPrompt } from "../orchestrator/planner.ts";
import { rankOpenPossibilitiesByCost } from "../orchestrator/possibility-selector.ts";
import { WorkspaceManager } from "../orchestrator/workspace.ts";
import { createSqliteRepositories } from "../repositories/sqlite/index.ts";

let capturedSessions: Array<{ options: PiSessionOptions; prompt?: string }> = [];

vi.mock("../agent/pi-runtime.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agent/pi-runtime.ts")>();
  return {
    ...actual,
    createSubagentSession: async (options: PiSessionOptions): Promise<AgentSessionHandle> => {
      const entry: { options: PiSessionOptions; prompt?: string } = { options };
      capturedSessions.push(entry);
      const text = JSON.stringify({
        facts: [{ path: "surface/auth/check", content: "probed ok", basedOn: [] }],
        summary: "done",
      });
      return {
        session: {
          messages: [],
          subscribe: () => () => undefined,
          prompt: async (promptText: string) => {
            entry.prompt = promptText;
          },
        } as unknown as AgentSessionHandle["session"],
        lastText: () => text,
        abort: async () => undefined,
        dispose: () => undefined,
      };
    },
    runAbortablePrompt: async (handle: AgentSessionHandle, promptText: string) => {
      await handle.session.prompt(promptText);
      return handle.lastText() ?? "";
    },
    runPrompt: async (handle: AgentSessionHandle, promptText: string) => {
      await handle.session.prompt(promptText);
      return handle.lastText() ?? "";
    },
  };
});

const tempDirs: string[] = [];

function makeTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  capturedSessions = [];
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

const emptyContext: AssembledContext = {
  scope: [],
  delta: [],
  pruned: { kept: [], dropped: 0, ancestorsTruncated: false },
  seenFactIds: [],
};

describe("Hybrid BFS+DFS search mode & surface-organized graph paths", () => {
  it("parses search_mode aliases and resolves bfs vs dfs defaults cleanly", () => {
    expect(parsePossibilityCostProfile({ search_mode: "bfs" }).searchMode).toBe("bfs");
    expect(parsePossibilityCostProfile({ searchMode: "shallow" }).searchMode).toBe("bfs");
    expect(parsePossibilityCostProfile({ search_mode: "deep" }).searchMode).toBe("dfs");

    expect(resolvePossibilitySearchMode({ path: "surface/auth" })).toBe("bfs");
    expect(resolvePossibilitySearchMode({ path: "enum/routes" })).toBe("bfs");
    expect(
      resolvePossibilitySearchMode({
        path: "surface/auth/sqli",
        costProfile: { directSignalStrength: "strong" },
      }),
    ).toBe("dfs");
    expect(resolvePossibilitySearchMode({ path: "vuln/sqli" })).toBe("dfs");
    expect(resolvePossibilitySearchMode({ path: "surface/custom" }, "binary")).toBe("dfs");
    expect(
      resolvePossibilitySearchMode(
        { path: "surface/custom", costProfile: { searchMode: "bfs" } },
        "binary",
      ),
    ).toBe("bfs");
    expect(
      resolvePossibilitySearchMode({
        path: "vuln/secret-forge",
        costProfile: {
          needBruteforce: true,
          directSignalStrength: "medium",
          goalProximity: "direct_goal",
          searchMode: "dfs",
        },
      }),
    ).toBe("bfs");

    const fallbackSurface = inferFallbackCostProfile({ path: "surface/portal" });
    expect(fallbackSurface.searchMode).toBe("bfs");
    expect(fallbackSurface.scope).toBe("broad_scan");

    const fallbackSink = inferFallbackCostProfile({ path: "surface/portal/rce" });
    expect(fallbackSink.scope).toBe("single_target");
  });

  it("caps BFS subagent thinking to medium while keeping DFS subagent uncapped", () => {
    expect(resolveRoleThinkingLevel("max", "subagent", { round: 2, searchMode: "bfs" })).toBe(
      "medium",
    );
    expect(resolveRoleThinkingLevel("high", "subagent", { round: 4, searchMode: "bfs" })).toBe(
      "medium",
    );
    expect(resolveRoleThinkingLevel("low", "subagent", { round: 4, searchMode: "bfs" })).toBe(
      "low",
    );
    expect(resolveRoleThinkingLevel("max", "subagent", { round: 2, searchMode: "dfs" })).toBe(
      "max",
    );
  });

  it("tightens BashLoopDetector threshold to 2 in BFS sandbox mode", async () => {
    const root = makeTmp("suisei-bfs-loop-");
    const artifacts = join(root, "artifacts");
    mkdirSync(artifacts, { recursive: true });
    writeFileSync(join(root, "probe.txt"), "same-output\n", "utf8");

    const bfsTools = createSandboxedBuiltinTools(root, {
      dataRoot: root,
      taskRoot: root,
      sharedArtifactsDir: artifacts,
      isolationLayer: "restricted-fallback",
      searchMode: "bfs",
    });
    const bfsBash = bfsTools.find((t) => t.name === "bash")!;

    const b1 = await bfsBash.execute(
      "b1",
      { command: "cat probe.txt" },
      undefined,
      undefined,
      undefined as never,
    );
    expect((b1.content[0] as { text: string }).text).not.toContain("[反打转提醒]");
    const b2 = await bfsBash.execute(
      "b2",
      { command: "cat probe.txt" },
      undefined,
      undefined,
      undefined as never,
    );
    expect((b2.content[0] as { text: string }).text).toContain("[反打转提醒]");

    const dfsTools = createSandboxedBuiltinTools(root, {
      dataRoot: root,
      taskRoot: root,
      sharedArtifactsDir: artifacts,
      isolationLayer: "restricted-fallback",
      searchMode: "dfs",
    });
    const dfsBash = dfsTools.find((t) => t.name === "bash")!;
    const d2 = await dfsBash.execute(
      "d2",
      { command: "cat probe.txt" },
      undefined,
      undefined,
      undefined as never,
    );
    const d2b = await dfsBash.execute(
      "d2b",
      { command: "cat probe.txt" },
      undefined,
      undefined,
      undefined as never,
    );
    expect((d2.content[0] as { text: string }).text).not.toContain("[反打转提醒]");
    expect((d2b.content[0] as { text: string }).text).not.toContain("[反打转提醒]");
  });

  it("ranks newly uncovered surface BFS alongside confirmed DFS lines for parallel dispatch", () => {
    const db = new Database(":memory:");
    const repos = createSqliteRepositories(db);
    const graph = new GraphService(repos);
    const project = graph.createProject("Hybrid Rank");
    const task = graph.createTask({
      projectId: project.id,
      title: "hybrid rank",
      origin: "http://10.0.0.5:8080",
    });

    const assetFact = graph.addFact({
      taskId: task.id,
      path: "recon/http",
      content: "10.0.0.5:8080 alive",
      origin: "agent",
    });
    const vulnFact = graph.addFact({
      taskId: task.id,
      path: "vuln/upload",
      content: "arbitrary write confirmed",
      origin: "agent",
      basedOn: [assetFact.id],
    });

    const dfsExploit = graph.declarePossibility({
      taskId: task.id,
      creator: "planner",
      path: "exploit/upload-rce",
      description: "Deep exploit of confirmed upload vulnerability",
      from: [vulnFact.id],
      costProfile: {
        expectedCost: "easy",
        scope: "single_target",
        directSignalStrength: "strong",
        goalProximity: "direct_goal",
        searchMode: "dfs",
      },
    });
    const bfsSurface = graph.declarePossibility({
      taskId: task.id,
      creator: "planner",
      path: "surface/admin-panel",
      description: "Broad shallow sweep across newly found admin panel",
      from: [assetFact.id],
      costProfile: {
        expectedCost: "easy",
        scope: "broad_scan",
        estimatedTurns: "few",
        directSignalStrength: "medium",
        goalProximity: "discovery",
        searchMode: "bfs",
      },
    });
    const staleHeavyRecon = graph.declarePossibility({
      taskId: task.id,
      creator: "planner",
      path: "enum/full-wordlist",
      description: "Large wordlist brute-force",
      from: [assetFact.id],
      costProfile: {
        expectedCost: "hard",
        scope: "broad_scan",
        needBruteforce: true,
        estimatedTurns: "many",
        directSignalStrength: "weak",
        goalProximity: "discovery",
        searchMode: "bfs",
      },
    });

    const ranked = rankOpenPossibilitiesByCost({
      possibilities: [staleHeavyRecon, bfsSurface, dfsExploit].map((p) => ({
        ...p,
        sources: p.path === "exploit/upload-rce" ? [vulnFact.id] : [assetFact.id],
      })),
      facts: [assetFact, vulnFact],
      category: "web",
    });

    expect(ranked.readyOrderedIds.slice(0, 2)).toEqual([dfsExploit.id, bfsSurface.id]);
    const bfsBreakdown = ranked.ranked.find((b) => b.possibilityId === bfsSurface.id)!;
    const dfsBreakdown = ranked.ranked.find((b) => b.possibilityId === dfsExploit.id)!;
    expect(bfsBreakdown.searchMode).toBe("bfs");
    expect(dfsBreakdown.searchMode).toBe("dfs");
  });

  it("renders surface graph structure and BFS/DFS strategy prompts", () => {
    const sysPrompt = buildDiscoverySystemPrompt({ taskId: "task_1" });
    expect(sysPrompt).toContain("surface/<功能或接口>/<假设或Sink>");
    expect(sysPrompt).toContain("basedOn");
    expect(sysPrompt).toContain("先验条件与正负对照即时止损");

    const bfsPrompt = buildDiscoveryPrompt({
      possibility: {
        id: "pos_bfs",
        taskId: "task_1",
        description: "Sweep auth surface",
        creator: "planner",
        path: "surface/auth",
        status: "open",
        seq: 1,
        createdAt: 1,
        sources: [],
      },
      taskId: "task_1",
      context: emptyContext,
      goals: [],
      assets: [],
      workspace: "/tmp/ws",
      searchMode: "bfs",
    });
    expect(bfsPrompt).toContain("## 探索策略 (BFS 广度快筛)");
    expect(bfsPrompt).toContain("1~2 次低成本轻量探针");

    const dfsPrompt = buildDiscoveryPrompt({
      possibility: {
        id: "pos_dfs",
        taskId: "task_1",
        description: "Exploit confirmed sink",
        creator: "planner",
        path: "surface/auth/sqli",
        status: "open",
        seq: 2,
        createdAt: 2,
        sources: [],
      },
      taskId: "task_1",
      context: emptyContext,
      goals: [],
      assets: [],
      workspace: "/tmp/ws",
      searchMode: "dfs",
    });
    expect(dfsPrompt).toContain("## 探索策略 (DFS 深度攻坚)");

    const webPlanPrompt = buildPlanPrompt({
      taskId: "task_web",
      taskTitle: "web-hybrid",
      facts: [],
      possibilities: [],
      goals: [],
      category: "web",
      maxDispatch: 4,
    });
    expect(webPlanPrompt).toContain("BFS/DFS 混合并发");
    expect(webPlanPrompt).toContain("先验核验 + 去框架偏置");
    expect(webPlanPrompt).toContain("2~4");
    expect(webPlanPrompt).toContain("`search_mode`(bfs/dfs)");

    const binPlanPrompt = buildPlanPrompt({
      taskId: "task_bin",
      taskTitle: "bin-hybrid",
      facts: [],
      possibilities: [],
      goals: [],
      category: "binary",
    });
    expect(binPlanPrompt).toContain('默认 `search_mode: "dfs"`');
  });

  it("caps BFS thinking to medium and tightens BFS timeout budget while keeping full budget for DFS", async () => {
    const wsDir = makeTmp("suisei-orch-hybrid-");
    const db = new Database(":memory:");
    const repos = createSqliteRepositories(db);
    const graph = new GraphService(repos);
    const checker = new CheckerService(graph, repos, new CheckerRegistry());
    const workspaces = new WorkspaceManager(wsDir);
    const orchestrator = new Orchestrator({
      graph,
      repos,
      checker,
      workspaces,
      thinkingLevel: "max",
      timeoutMs: 900_000,
      factDedupEnabled: false,
    });

    const project = graph.createProject("Hybrid Dispatch");
    const task = graph.createTask({
      projectId: project.id,
      title: "hybrid dispatch",
      origin: "http://127.0.0.1:8000",
    });
    const seed = graph.addFact({
      taskId: task.id,
      path: "recon/web",
      content: "port 8000",
      origin: "agent",
    });

    const bfsPos = graph.declarePossibility({
      taskId: task.id,
      creator: "planner",
      path: "surface/portal",
      description: "BFS probe newly found portal",
      from: [seed.id],
      costProfile: { searchMode: "bfs", scope: "broad_scan" },
    });
    const dfsPos = graph.declarePossibility({
      taskId: task.id,
      creator: "planner",
      path: "vuln/rce",
      description: "DFS exploit confirmed RCE",
      from: [seed.id],
      costProfile: { searchMode: "dfs", scope: "single_target", directSignalStrength: "strong" },
    });

    await orchestrator.dispatch({ possibility: bfsPos, round: 2 });
    await orchestrator.dispatch({ possibility: dfsPos, round: 2 });

    expect(capturedSessions).toHaveLength(2);
    const [bfsSession, dfsSession] = capturedSessions;
    expect(bfsSession?.options.thinkingLevel).toBe("medium");
    expect(bfsSession?.prompt).toContain("本轮限 7m");
    expect(bfsSession?.prompt).toContain("## 探索策略 (BFS 广度快筛)");

    expect(dfsSession?.options.thinkingLevel).toBe("max");
    expect(dfsSession?.prompt).toContain("本轮限 15m");
    expect(dfsSession?.prompt).toContain("## 探索策略 (DFS 深度攻坚)");
  });
});
