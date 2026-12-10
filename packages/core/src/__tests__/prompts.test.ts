import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildDiscoveryPrompt,
  buildDiscoverySystemPrompt,
  buildInterruptedSummaryPrompt,
  hasInterruptedHistory,
  loadAgentToolReference,
  renderAsset,
  selectSteppedTail,
  sliceProgressTailStable,
} from "../agent/prompts.ts";
import { resolveRoleThinkingLevel } from "../agent/thinking-policy.ts";
import { buildPlanPrompt } from "../orchestrator/planner.ts";
import { buildSupervisorPrompt } from "../supervisor/llm-supervisor.ts";
import type { AssembledContext } from "../context/context.ts";
import type { AgentTranscriptMessage, Fact, Goal, Possibility } from "../types.ts";

/**
 * The discovery prompt (spec §5.1).
 *
 * The directive has to tell the agent two things it cannot guess:
 *
 *  1. it may submit a result for judgment, but it may not seal a Goal
 *  2. on a platform whose target only exists after a container starts, which
 *     command starts it
 *
 * Without (2) the agent has no address to attack and burns its whole budget
 * asking for one.
 */

const emptyContext: AssembledContext = {
  scope: [],
  delta: [],
  pruned: { kept: [], dropped: 0, ancestorsTruncated: false },
  seenFactIds: [],
};

const possibility: Possibility = {
  id: "pos_1",
  taskId: "task_1",
  description: "攻击目标",
  creator: "main-agent",
  owner: null,
  claimedAt: null,
  lastSeenAt: null,
  toFactId: null,
  toGoalId: null,
  path: "",
  createdAt: "2026-01-01T00:00:00.000Z",
  concludedAt: null,
  seq: 1,
};

const goal: Goal = {
  id: "goal_1",
  taskId: "task_1",
  description: "拿到 flag",
  checkerKind: "programmatic",
  checkerName: "tsec-submit",
  criteria: "平台接受提交的 flag",
  satisfied: false,
  satisfiedAt: null,
  satisfiedByFactId: null,
  createdAt: "2026-01-01T00:00:00.000Z",
};

const build = (checkerHints?: string) =>
  buildDiscoveryPrompt({
    possibility,
    taskId: "task_1",
    context: emptyContext,
    goals: [goal],
    assets: [],
    workspace: "/tmp/ws",
    progressLogPath: "/tmp/ws/progress.log",
    ...(checkerHints ? { checkerHints } : {}),
  });

describe("discovery prompt", () => {
  it("tells the agent it may submit a result but not seal a Goal", () => {
    const prompt = build();
    expect(prompt).toContain("submit_result");
    expect(prompt).toContain("无权宣布达成");
    // The tool writes nothing — the main agent records the judgment.
    expect(prompt).toContain("不写入图");
  });

  it("requires following SKILL.md pointers into references/scripts, not just reading the index", () => {
    const sysPrompt = buildDiscoverySystemPrompt({ taskId: "task_1" });
    // A bare "read SKILL.md" rule was satisfied too early in practice: agents stopped at the index
    // and rebuilt equivalent scripts, skipping the CLI flags / oracle calibration in references/.
    expect(sysPrompt).toContain("必须继续 `read`／执行该 reference 或脚本");
    expect(sysPrompt).toContain("`SKILL.md` 只是索引");
    expect(sysPrompt).toContain("只读了 `SKILL.md` 不等于履行了约定");
  });

  it("includes the platform commands when the agent needs them", () => {
    const prompt = build(
      [
        "调用 `submit_result` 工具提交结果。",
        "",
        "本任务来自外部平台，入口地址可能需要先启动容器才能获得：",
        "- 启动容器: suisei tsec start task_1",
        "- 关闭容器: suisei tsec close task_1",
      ].join("\n"),
    );
    expect(prompt).toContain("suisei tsec start task_1");
    expect(prompt).toContain("suisei tsec close task_1");
  });

  it("does not invent platform commands when there are none", () => {
    const prompt = build("只有 submit_result 提示。");
    expect(prompt).not.toContain("tsec start");
  });

  it("states the Goal and its criteria", () => {
    const prompt = build();
    expect(prompt).toContain("拿到 flag");
    expect(prompt).toContain("平台接受提交的 flag");
  });

  it("instructs incremental record_fact usage and JSON possibilities output contract", () => {
    const prompt = build();
    expect(prompt).toContain("record_fact");
    expect(prompt).toContain("一条一条");
    expect(prompt).toContain('"possibilities"');
    expect(prompt).toContain("只包含 JSON");
    expect(prompt).toContain("当前任务 `task_id`: `task_1`");
  });

  it("renders network scope, container epoch warning, vision guidance, validation progress, and active-first assets", () => {
    const acceptedValidationFact: Fact = {
      id: "fact_val_1",
      taskId: "task_1",
      content:
        "checker 确认 goal goal_1 部分成果已提交（Goal 尚未全部满足）：平台接受提交的 flag: flag{first-half}",
      path: "validation/goal_1",
      assetId: null,
      origin: "system",
      discoveredBy: "checker",
      createdAt: "2026-01-01T00:00:00.000Z",
      seq: 2,
    };
    const rejectedValidationFact: Fact = {
      id: "fact_val_2",
      taskId: "task_1",
      content: "平台拒绝提交的 flag: flag{stale-one}（flag 错误）",
      path: "validation/chal_1",
      assetId: null,
      origin: "system",
      discoveredBy: "platform",
      createdAt: "2026-01-01T00:01:00.000Z",
      seq: 3,
    };

    const prompt = buildDiscoveryPrompt({
      possibility,
      taskId: "task_1",
      externalId: "chal_1",
      context: emptyContext,
      goals: [goal],
      assets: [
        {
          id: "asset_old",
          name: "10.0.165.0:80",
          kind: "host",
          state: "unknown",
          meta: { unique_code: "chal_1", container_status: "stopped" },
        },
        {
          id: "asset_new",
          name: "10.0.165.2:80",
          kind: "host",
          state: "alive",
          meta: {
            unique_code: "chal_1",
            container_status: "available",
            product: "nginx",
            version: "1.24.0",
          },
        },
      ],
      workspace: "/tmp/ws/agent_1",
      sharedArtifactsDir: "/tmp/artifacts",
      containerEntrypoints: ["10.0.165.2:80"],
      containerEpoch: 2,
      supportsImages: false,
      validationFacts: [acceptedValidationFact, rejectedValidationFact],
    });

    expect(prompt).toContain("容器实例变更警示");
    expect(prompt).toContain("第 2 次容器实例");
    expect(prompt).toContain("目标网络边界");
    expect(prompt).toContain("10.0.165.2:80");
    expect(prompt).toContain("严禁从攻击侧扫描同网段相邻 IP");
    expect(prompt).toContain("不支持图片视觉输入");
    expect(prompt).toContain("flag{first-half}");
    expect(prompt).toContain("flag{stale-one}");
    expect(prompt).toContain("[已停用旧容器]");
    // Alive asset must appear before stopped historical asset.
    expect(prompt.indexOf("asset_new")).toBeLessThan(prompt.indexOf("asset_old"));

    // The merged single-file tool reference stays concise and is injected directly.
    const toolRef = loadAgentToolReference();
    expect(toolRef).toBeDefined();
    expect(toolRef!.length).toBeLessThan(6_000);
    expect(toolRef).toContain("ffuf");
    expect(toolRef).toContain("hydra");

    const customDir = mkdtempSync(join(tmpdir(), "suisei-tools-ref-"));
    try {
      const customPath = join(customDir, "tools.txt");
      writeFileSync(customPath, "CUSTOM_TOOL_ENTRY foo --json", "utf8");
      expect(loadAgentToolReference(customPath)).toBe("CUSTOM_TOOL_ENTRY foo --json");
    } finally {
      rmSync(customDir, { recursive: true, force: true });
    }

    const sysPrompt = buildDiscoverySystemPrompt({
      taskId: "task_1",
      containerEntrypoints: ["10.0.165.2:80"],
      sharedArtifactsDir: "/tmp/artifacts",
      toolReference: toolRef!,
    });
    expect(sysPrompt).toContain("10.0.165.2:80");
    expect(sysPrompt).toContain("严禁从攻击机侧扫描同网段其他地址");
    expect(sysPrompt).toContain("background_process");
    expect(sysPrompt).toContain("/tmp/artifacts");
    expect(sysPrompt).toContain("blocked/edge");
    expect(sysPrompt).toContain("negative/*");
    expect(sysPrompt).toContain("可用环境与工具参考");
    expect(sysPrompt).toContain("SUISEI AGENT TOOL REFERENCE");
    expect(sysPrompt).not.toContain("php://filter");
    expect(sysPrompt).not.toContain("gunicorn");
    expect(sysPrompt).not.toContain("trust_env=False");

    const revPrompt = buildDiscoveryPrompt({
      possibility,
      taskId: "task_1",
      context: emptyContext,
      goals: [goal],
      assets: [],
      workspace: "/tmp/ws",
      category: "reverse",
    });
    expect(revPrompt).toContain("二进制与程序分析 Agent");
    expect(revPrompt).not.toContain("rotl/rotr");
  });

  it("constrains web intelligence to the target's public tech, never the challenge's own writeup", () => {
    const withWeb = buildDiscoverySystemPrompt({
      taskId: "task_1",
      containerEntrypoints: ["10.0.165.2:80"],
      webAccessEnabled: true,
    });

    // The search recipe that actually produced usable exploit details in a
    // real run: component + version + feature, not bare guessing.
    expect(withWeb).toContain("公网情报检索");
    expect(withWeb).toContain("组件名 + 版本号");

    // The ban on looking up this challenge's own solution or someone else's flag.
    expect(withWeb).toContain("严禁检索本题题解");
    expect(withWeb).toContain("writeup");
    expect(withWeb).toContain("与本题无关的 flag");

    // Without web access none of this is mentioned.
    const withoutWeb = buildDiscoverySystemPrompt({ taskId: "task_1" });
    expect(withoutWeb).not.toContain("严禁检索本题题解");
    expect(withoutWeb).not.toContain("web_search");
  });
});

describe("interrupted summary prompt", () => {
  const knownFact: Fact = {
    id: "fact_known_12345678",
    taskId: "task_1",
    content: "目标开放 8080 端口",
    path: "recon",
    assetId: null,
    origin: "agent",
    discoveredBy: "agent-0",
    createdAt: "2026-01-01T00:00:00.000Z",
    seq: 1,
  };

  it("detects whether an interrupted run produced meaningful history", () => {
    const initialUserOnly: AgentTranscriptMessage[] = [
      { role: "user", timestamp: 1, blocks: [{ type: "text", text: "directive" }] },
      { role: "assistant", timestamp: 2, blocks: [{ type: "text", text: "{}" }] },
    ];
    expect(
      hasInterruptedHistory({ messages: initialUserOnly, progressEntries: [], lastText: "{}" }),
    ).toBe(false);

    expect(
      hasInterruptedHistory({
        messages: initialUserOnly,
        progressEntries: [{ phase: "recon/web", goal: "scan endpoints" }],
        lastText: "",
      }),
    ).toBe(true);

    expect(
      hasInterruptedHistory({
        messages: [
          ...initialUserOnly,
          {
            role: "toolResult",
            timestamp: 3,
            toolName: "bash",
            blocks: [{ type: "text", text: "HTTP/1.1 200 OK" }],
          },
        ],
        progressEntries: [],
      }),
    ).toBe(true);
  });

  it("renders stop reason, progress, tool outputs, and strict verification rules", () => {
    const prompt = buildInterruptedSummaryPrompt({
      possibility,
      taskId: "task_1",
      stopReason: "timeout",
      knownFacts: [knownFact],
      assets: [
        {
          id: "asset_1",
          name: "http://127.0.0.1:8080",
          kind: "url",
          state: "up",
          meta: { product: "Apache httpd", version: "2.4.54" },
        },
      ],
      goals: [goal],
      progressEntries: [
        {
          phase: "recon/web",
          goal: "枚举后台路由",
          evidence: ["artifacts/routes.txt"],
          excluded: ["/login 返回 404"],
          next: "检查 /admin",
        },
      ],
      messages: [
        { role: "user", timestamp: 1, blocks: [{ type: "text", text: "ORIGINAL_DIRECTIVE_SKIP" }] },
        {
          role: "assistant",
          timestamp: 2,
          blocks: [
            { type: "toolCall", id: "tc_1", name: "bash", arguments: { command: "curl -i :8080" } },
          ],
        },
        {
          role: "toolResult",
          timestamp: 3,
          toolName: "bash",
          blocks: [{ type: "text", text: "Found /admin panel (HTTP 200)" }],
        },
      ],
      lastText: "正在进一步分析 /admin 页面...",
    });

    expect(prompt).toContain("执行超时 (timeout)");
    expect(prompt).toContain("目标开放 8080 端口");
    expect(prompt).toContain("枚举后台路由");
    expect(prompt).toContain("Found /admin panel (HTTP 200)");
    expect(prompt).toContain("正在进一步分析 /admin 页面...");
    expect(prompt).toContain("task_id: `task_1`");
    expect(prompt).toContain("[Apache httpd 2.4.54]");
    expect(prompt).toContain("宁可少一条，不可脏一条");
    expect(prompt).not.toContain("ORIGINAL_DIRECTIVE_SKIP");
  });

  it("prioritizes active intel plugins (vollection) ahead of web_search in discovery system and asset prompts", () => {
    const intelHint =
      "- **首选漏洞与 PoC 知识库（`vollection` 插件 · 在线 API）**：识别组件后优先用 `vollection` 查询与 `extract_poc` 提取 PoC。";

    const sysPrompt = buildDiscoverySystemPrompt({
      taskId: "task_vol",
      webAccessEnabled: true,
      intelHints: [intelHint],
    });
    const volIdx = sysPrompt.indexOf("vollection");
    const webIdx = sysPrompt.indexOf("公网情报检索");
    expect(volIdx).toBeGreaterThan(-1);
    expect(webIdx).toBeGreaterThan(volIdx);
    // The nuclei tool was removed: it was never installed in the runtime image,
    // so every call it received failed.
    expect(sysPrompt).not.toContain("nuclei");

    const webAssetPrompt = buildDiscoveryPrompt({
      possibility,
      taskId: "task_vol",
      context: { scope: [knownFact], delta: [], summary: [] },
      goals: [goal],
      assets: [
        {
          id: "asset_ofbiz",
          name: "http://127.0.0.1:8080",
          kind: "url",
          state: "up",
          meta: { product: "Apache OFBiz", version: "18.12" },
        },
      ],
      workspace: "/tmp/ws",
      intelHints: [intelHint],
    });
    expect(webAssetPrompt).toContain("[已知组件漏洞优先排查]");
    expect(webAssetPrompt).toContain("Apache OFBiz 18.12");
    expect(webAssetPrompt).toContain("优先检索本地漏洞库与公开技术资料");
    // The asset hint is where an agent with a fingerprinted product is most
    // likely to search, so the writeup/flag ban must be restated here.
    expect(webAssetPrompt).toContain("禁止检索本题题解");
    expect(webAssetPrompt).toContain("无关 flag");

    const reverseAssetPrompt = buildDiscoveryPrompt({
      possibility,
      taskId: "task_vol",
      category: "reverse",
      context: { scope: [knownFact], delta: [], summary: [] },
      goals: [goal],
      assets: [
        {
          id: "asset_bin",
          name: "chall",
          kind: "file",
          state: "up",
          meta: { product: "ELF", version: "1.0" },
        },
      ],
      workspace: "/tmp/ws",
      intelHints: [intelHint],
    });
    expect(reverseAssetPrompt).not.toContain("[已知组件漏洞优先排查]");
  });

  it("keeps discovery system prompt minimal and free of tech-specific boilerplate", () => {
    const sysPrompt = buildDiscoverySystemPrompt({
      taskId: "task_gw",
      containerEntrypoints: ["10.0.10.2:8080"],
    });

    expect(sysPrompt).toContain("基础设施/网关节点");
    expect(sysPrompt).not.toContain("严谨限定负结论边界");
    expect(sysPrompt).toContain("background_process");
    expect(sysPrompt).not.toContain("record_progress");
    expect(sysPrompt).not.toContain("chinese-top10k.txt");
    expect(sysPrompt).not.toContain("access.log");
    expect(sysPrompt).not.toContain("/proc/self/mountinfo");

    const planMinimal = buildPlanPrompt({
      taskId: "task_gw",
      taskTitle: "Minimal",
      goals: [goal],
      facts: [],
      possibilities: [],
      coverageSection: "## 攻击面覆盖\nSQLi",
    });
    expect(planMinimal).not.toContain("## 攻击面覆盖");

    const discMinimal = buildDiscoveryPrompt({
      possibility,
      taskId: "task_gw",
      context: { scope: [knownFact], delta: [], summary: [] },
      goals: [goal],
      assets: [],
      workspace: "/tmp/ws",
      coverageDiscipline: "## 推进纪律\n尚未尝试的攻击面族",
    });
    expect(discMinimal).not.toContain("## 推进纪律");
    expect(discMinimal).not.toContain("尚未尝试的攻击面族");
  });

  it("preserves stable KV-cache prefixes across tasks, sibling subagents, stepped fact windows, and supervisor ticks", () => {
    const commonPrefixLen = (a: string, b: string): number => {
      const limit = Math.min(a.length, b.length);
      let i = 0;
      while (i < limit && a[i] === b[i]) i += 1;
      return i;
    };

    // 1. Stepped tail keeps identical prefix when crossing maxItems + stride additions.
    const nums = Array.from({ length: 85 }, (_, i) => i);
    const s81 = selectSteppedTail(nums.slice(0, 81), 80, 20);
    const s85 = selectSteppedTail(nums.slice(0, 85), 80, 20);
    expect(s81[0]).toBe(20);
    expect(s85[0]).toBe(20);
    expect(s85.slice(0, s81.length)).toEqual(s81);

    // Stable progress slicing aligns on stepped boundaries instead of shifting on every byte.
    const baseLog = Array.from(
      { length: 24 },
      (_, i) => `## line-${String(i).padStart(2, "0")} ${"x".repeat(35)}`,
    ).join("\n");
    const tail1 = sliceProgressTailStable(baseLog, 500);
    const tail2 = sliceProgressTailStable(`${baseLog}\n## line-extra ${"y".repeat(30)}`, 500);
    expect(tail1.truncated).toBe(true);
    expect(tail2.truncated).toBe(true);
    expect(tail2.text.startsWith(tail1.text)).toBe(true);

    // 2. Discovery system prompt shares static rules + tool reference prefix across different Tasks.
    const toolRefText = loadAgentToolReference()!;
    const sysA = buildDiscoverySystemPrompt({
      taskId: "task_alpha",
      containerEntrypoints: ["10.0.0.1:80"],
      sharedArtifactsDir: "/data/task_alpha/artifacts",
      toolReference: toolRefText,
      webAccessEnabled: true,
    });
    const sysB = buildDiscoverySystemPrompt({
      taskId: "task_beta",
      containerEntrypoints: ["10.0.9.9:8080"],
      sharedArtifactsDir: "/data/task_beta/artifacts",
      toolReference: toolRefText,
      webAccessEnabled: true,
    });
    const sysShared = commonPrefixLen(sysA, sysB);
    expect(sysA.slice(0, sysShared)).toContain("可用环境与工具参考");
    expect(sysB.slice(0, sysShared)).toContain("严禁检索本题题解");
    // The tool reference is task-independent and must sit BEFORE the
    // task-scoped block, so it stays in the shared KV-cache prefix.
    expect(sysA.indexOf("可用环境与工具参考")).toBeLessThan(sysA.indexOf("## 当前任务上下文"));

    // 3. Discovery user prompt shares Role + Format + Goals + Assets + Scope prefix across siblings.
    const sharedScope: Fact = {
      id: "fact_scope_1",
      taskId: "task_1",
      content: "开放 80 端口运行 nginx",
      path: "recon/port",
      assetId: null,
      origin: "agent",
      discoveredBy: "a1",
      createdAt: "2026-01-01T00:00:00.000Z",
      seq: 2,
    };
    const subA = buildDiscoveryPrompt({
      possibility: { ...possibility, id: "pos_a", description: "枚举 /admin 接口" },
      taskId: "task_1",
      context: { scope: [sharedScope], delta: [], pruned: emptyContext.pruned, seenFactIds: [] },
      goals: [goal],
      assets: [{ id: "asset_1", name: "10.0.0.1:80", kind: "host", state: "alive" }],
      workspace: "/tmp/ws/agent_a",
    });
    const subB = buildDiscoveryPrompt({
      possibility: { ...possibility, id: "pos_b", description: "测试 /api 上传漏洞" },
      taskId: "task_1",
      context: { scope: [sharedScope], delta: [], pruned: emptyContext.pruned, seenFactIds: [] },
      goals: [goal],
      assets: [{ id: "asset_1", name: "10.0.0.1:80", kind: "host", state: "alive" }],
      workspace: "/tmp/ws/agent_b",
    });
    const subShared = commonPrefixLen(subA, subB);
    expect(subA.slice(0, subShared)).toContain("开放 80 端口运行 nginx");
    expect(subA.slice(0, subShared)).toContain("拿到 flag");

    // 4. Planner prompt preserves prefix across stepped fact additions and volatile tail edits.
    const manyFacts: Fact[] = Array.from({ length: 84 }, (_, i) => ({
      id: `fact_${String(i).padStart(4, "0")}`,
      taskId: "task_1",
      content: `发现条目 ${i} ${"v".repeat(20)}`,
      path: "recon/web",
      assetId: null,
      origin: "agent",
      discoveredBy: "a1",
      createdAt: "2026-01-01T00:00:00.000Z",
      seq: i + 1,
    }));
    const planR1 = buildPlanPrompt(
      {
        taskId: "task_1",
        taskTitle: "b-01",
        goals: [goal],
        facts: manyFacts.slice(0, 81),
        possibilities: [possibility],
        assets: [{ id: "a1", name: "10.0.0.1:80", kind: "host", state: "alive" }],
      },
      80,
    );
    const planR2 = buildPlanPrompt(
      {
        taskId: "task_1",
        taskTitle: "b-01",
        goals: [{ ...goal, satisfied: true }],
        facts: manyFacts,
        possibilities: [{ ...possibility, owner: "agent_1" }],
        assets: [{ id: "a1", name: "10.0.0.1:80", kind: "host", state: "alive" }],
        supervisorFeedback: {
          terminate: [],
          stalled: [],
          replan: true,
          unaddressedGoals: ["goal_1"],
          reasoning: "需要重规划",
        },
      },
      80,
    );
    const planShared = commonPrefixLen(planR1, planR2);
    expect(planR1.slice(0, planShared)).toContain("发现条目 20");
    expect(planR1.slice(0, planShared)).toContain("发现条目 80");
    expect(planShared / planR1.length).toBeGreaterThan(0.8);

    // 5. Supervisor prompt preserves prefix across watchdog ticks when lastSeen/activeCmd change.
    const supT1 = buildSupervisorPrompt(
      {
        taskId: "task_1",
        taskTitle: "b-01",
        goals: [goal],
        active: [
          { ...possibility, owner: "agent_1", lastSeenAt: "2026-01-01T00:01:00.000Z", sources: [] },
        ],
        openPossibilities: [],
        facts: manyFacts.slice(0, 20),
        activeExecutionHints: { [possibility.id]: 'bash("python3 scan.py", 30s)' },
        ruleDecision: {
          terminate: [],
          stalled: [],
          replan: false,
          unaddressedGoals: [],
          reasoning: "第1次巡检",
        },
      },
      60,
      4000,
    );
    const supT2 = buildSupervisorPrompt(
      {
        taskId: "task_1",
        taskTitle: "b-01",
        goals: [goal],
        active: [
          { ...possibility, owner: "agent_1", lastSeenAt: "2026-01-01T00:02:30.000Z", sources: [] },
        ],
        openPossibilities: [],
        facts: manyFacts.slice(0, 20),
        activeExecutionHints: { [possibility.id]: 'bash("python3 scan.py", 120s)' },
        ruleDecision: {
          terminate: [],
          stalled: [],
          replan: false,
          unaddressedGoals: [],
          reasoning: "第2次巡检",
        },
      },
      60,
      4000,
    );
    const supShared = commonPrefixLen(supT1, supT2);
    expect(supT1.slice(0, supShared)).toContain("发现条目 19");
    expect(supShared / supT1.length).toBeGreaterThan(0.75);
  });

  it("resolves role thinking levels with full passthrough for planner/subagent", () => {
    expect(resolveRoleThinkingLevel("high", "supervisor")).toBe("low");
    expect(resolveRoleThinkingLevel("xhigh", "supervisor")).toBe("low");
    expect(resolveRoleThinkingLevel("max", "judge")).toBe("low");
    expect(resolveRoleThinkingLevel("high", "planner")).toBe("high");
    expect(resolveRoleThinkingLevel("xhigh", "planner")).toBe("xhigh");
    expect(resolveRoleThinkingLevel("max", "planner")).toBe("max");
    expect(resolveRoleThinkingLevel("high", "subagent", { round: 1 })).toBe("high");
    expect(resolveRoleThinkingLevel("xhigh", "subagent", { round: 2 })).toBe("xhigh");
    expect(resolveRoleThinkingLevel("max", "subagent", { round: 2 })).toBe("max");
    expect(resolveRoleThinkingLevel("high", "summary")).toBe("off");

    // Never raises lower operator settings upward.
    expect(resolveRoleThinkingLevel("low", "planner")).toBe("low");
    expect(resolveRoleThinkingLevel("off", "subagent", { round: 2 })).toBe("off");
    expect(resolveRoleThinkingLevel("", "subagent", { round: 1 })).toBeUndefined();

    const sys = buildDiscoverySystemPrompt({ taskId: "t1" });
    expect(sys).toContain("record_fact");
  });

  it("renders asset banner alongside fingerprint and instructs HTTP title extraction", () => {
    expect(
      renderAsset({
        id: "asset_http",
        name: "http://10.0.0.5:8080",
        kind: "url",
        state: "alive",
        meta: {
          product: "nginx",
          version: "1.24.0",
          banner: "<title>Admin &amp; Portal</title>",
        },
      }),
    ).toBe(
      "- [asset_http] url http://10.0.0.5:8080 (alive) [nginx 1.24.0] [banner: Admin & Portal]",
    );

    expect(
      renderAsset({
        id: "asset_stack",
        name: "10.0.185.144:80",
        kind: "host",
        state: "alive",
        meta: {
          banner: "Portal",
          components: [
            { name: "nginx", role: "reverse-proxy" },
            { name: "PostgreSQL", role: "database" },
          ],
        },
      }),
    ).toBe(
      "- [asset_stack] host 10.0.185.144:80 (alive) [components: nginx (reverse-proxy), PostgreSQL (database)] [banner: Portal]",
    );

    const longBanner = "A".repeat(160);
    const renderedLong = renderAsset({
      id: "asset_long",
      name: "10.0.0.5:22",
      kind: "service",
      state: "alive",
      meta: { banner: longBanner },
    });
    expect(renderedLong).toContain("[banner: ");
    expect(renderedLong).toContain("…]");

    const prompt = buildDiscoveryPrompt({
      possibility,
      taskId: "task_1",
      context: emptyContext,
      goals: [goal],
      assets: [
        {
          id: "asset_http",
          name: "http://10.0.0.5:8080",
          kind: "url",
          state: "alive",
          meta: { product: "nginx", version: "1.24.0", banner: "Admin Portal" },
        },
      ],
      workspace: "/tmp/ws/agent_1",
    });
    expect(prompt).toContain("[banner: Admin Portal]");
    expect(prompt).toContain("真实服务组件与页面标题");
  });

  it("preserves accepted flag slot and source location across discovery and planner prompts", () => {
    const valFact1: Fact = {
      id: "val_flag_1",
      taskId: "task_1",
      content:
        "checker 确认 goal goal_1 部分成果已提交（Goal 尚未全部满足）：平台接受提交的 第 1 个 flag: flag{aaa111}（来源: Web /challenge/flag1.txt）；第 1 个 flag 正确，还剩 3 个 flag",
      path: "validation/goal_1",
      assetId: null,
      origin: "system",
      discoveredBy: "agent_1",
      createdAt: "2026-01-01T00:00:00.000Z",
      seq: 1,
    };
    const subPrompt = buildDiscoveryPrompt({
      possibility,
      taskId: "task_1",
      context: emptyContext,
      goals: [goal],
      assets: [],
      workspace: "/tmp/ws/agent_2",
      containerEpoch: 2,
      validationFacts: [valFact1],
    });
    expect(subPrompt).toContain("#1 `flag{aaa111}`（来源: Web /challenge/flag1.txt）");
    expect(subPrompt).toContain("禁止再去以下已验收位置找新 flag");
    expect(subPrompt).toContain("禁止重复读取或提交");

    const planPrompt = buildPlanPrompt(
      {
        taskId: "task_1",
        taskTitle: "b-01",
        goals: [goal],
        facts: [valFact1],
        possibilities: [],
        containerEpoch: 2,
        intelHints: ["- 使用 vollection 查库"],
      },
      80,
    );
    expect(planPrompt).toContain("#1 `flag{aaa111}`（来源: Web /challenge/flag1.txt）");
    expect(planPrompt).toContain("避免重复派发这些位置");
    expect(planPrompt).not.toContain("过滤宿主网桥网关噪音");
    expect(planPrompt).not.toContain("反代版本防错配");
    expect(planPrompt).toContain("已知漏洞规划原则");
    expect(planPrompt).toContain("容器实例状态");
    expect(planPrompt).toContain("第 2 个容器实例");
    expect(planPrompt).toContain(
      "按优先级选 <=3 个立即派发（写已有 id 前 8 位或 `@new:0/@new:1/@new:2`",
    );
  });

  it("scales Planner prompt dispatch cap dynamically from maxDispatch", () => {
    const baseInput = {
      taskId: "task_1",
      taskTitle: "b-01",
      goals: [goal],
      facts: [],
      possibilities: [],
    };
    const prompt4 = buildPlanPrompt({ ...baseInput, maxDispatch: 4 }, 80);
    expect(prompt4).toContain(
      "按优先级选 <=4 个立即派发（写已有 id 前 8 位或 `@new:0/@new:1/@new:2/@new:3`",
    );

    const prompt8 = buildPlanPrompt({ ...baseInput, maxDispatch: 8 }, 80);
    expect(prompt8).toContain("按优先级选 <=8 个立即派发（写已有 id 前 8 位或 `@new:0..@new:7`");

    const prompt1 = buildPlanPrompt({ ...baseInput, maxDispatch: 1 }, 80);
    expect(prompt1).toContain("按优先级选 <=1 个立即派发（写已有 id 前 8 位或 `@new:0`");
  });

  it("renders dedicated manual/negative boundaries and active background processes in discovery prompt", () => {
    const manualFact: Fact = {
      id: "fact_manual_001",
      taskId: "task_1",
      content: "目标容器不允许访问外部互联网",
      path: "manual/external",
      assetId: null,
      origin: "external",
      discoveredBy: "operator",
      createdAt: "2026-01-01T00:00:00.000Z",
      seq: 2,
    };
    const negFact: Fact = {
      id: "fact_neg_001",
      taskId: "task_1",
      content: "/admin 接口使用 common-1k.txt 测试 admin 弱口令全部 401",
      path: "negative/vuln/web",
      assetId: null,
      origin: "agent",
      discoveredBy: "a1",
      createdAt: "2026-01-01T00:00:00.000Z",
      seq: 3,
    };
    const prompt = buildDiscoveryPrompt({
      possibility,
      taskId: "task_1",
      context: {
        scope: [manualFact, negFact],
        delta: [],
        pruned: emptyContext.pruned,
        seenFactIds: [manualFact.id, negFact.id],
      },
      goals: [goal],
      assets: [],
      workspace: "/tmp/ws",
      activeBackgroundProcesses: [
        {
          id: "bg_tunnel_1",
          label: "socks5-relay",
          command: "chisel client 10.0.0.1:9000 R:1080:socks",
          pid: 4321,
          logPath: "/tmp/artifacts/bg_tunnel_1.log",
        },
      ],
    });

    expect(prompt).toContain("## 人工确认环境边界");
    expect(prompt).toContain("目标容器不允许访问外部互联网");
    expect(prompt).toContain("## 已排除方向与负结论边界");
    expect(prompt).toContain("common-1k.txt 测试 admin 弱口令全部 401");
    expect(prompt).toContain("## 当前任务已存活后台进程");
    expect(prompt).toContain("[bg_tunnel_1] (socks5-relay) pid=4321");
    expect(prompt).toContain("chisel client 10.0.0.1:9000 R:1080:socks");

    const planWithManual = buildPlanPrompt(
      {
        taskId: "task_1",
        taskTitle: "manual-boundary-test",
        goals: [goal],
        facts: [manualFact, negFact],
        possibilities: [],
      },
      40,
    );
    expect(planWithManual).toContain("## 人工确认环境边界");
    expect(planWithManual).toContain("目标容器不允许访问外部互联网");
    expect(planWithManual).toContain("普通 `negative/*` 在前置条件变化后仍可复测");

    const sysPrompt = buildDiscoverySystemPrompt({ taskId: "task_1" });
    expect(sysPrompt).toContain("negative/*");
    expect(sysPrompt).not.toContain("Bottle");
    expect(sysPrompt).not.toContain("%import");
    expect(sysPrompt).not.toContain("vault/ledger/sentinel");
    expect(sysPrompt).not.toContain("死操作数");

    const planClean = buildPlanPrompt(
      {
        taskId: "task_1",
        taskTitle: "clean-test",
        goals: [goal],
        facts: [],
        possibilities: [],
      },
      40,
    );
    expect(planClean).not.toContain("vault-db");
    expect(planClean).not.toContain("死操作数");

    const interruptedPrompt = buildInterruptedSummaryPrompt({
      possibility,
      taskId: "task_1",
      stopReason: "turn_budget_exhausted",
      knownFacts: [],
      assets: [],
      goals: [goal],
      messages: [],
      progressEntries: [],
    });
    expect(interruptedPrompt).toContain("negative/<path>");

    const seededPrompt = buildDiscoveryPrompt({
      possibility,
      taskId: "task_1",
      context: {
        ...emptyContext,
        contextSeeds: {
          products: ["FastAPI"],
          envPrefixes: ["billing"],
          serviceNames: ["internal-store"],
          usernames: ["alice"],
        },
      },
      goals: [goal],
      assets: [],
      workspace: "/tmp/ws",
      progressLogPath: "/tmp/ws/progress.log",
    });
    expect(seededPrompt).toContain("Context Seeds");
    expect(seededPrompt).toContain("FastAPI");
    expect(seededPrompt).toContain("billing");
    expect(seededPrompt).toContain("internal-store");
    expect(seededPrompt).toContain("alice");
    expect(seededPrompt).not.toContain("本分支强匹配技能");

    const skillPrompt = buildDiscoveryPrompt({
      possibility,
      taskId: "task_1",
      context: emptyContext,
      goals: [goal],
      assets: [],
      workspace: "/tmp/ws",
      progressLogPath: "/tmp/ws/progress.log",
      recommendedSkills: [
        {
          name: "config-path-fuzz",
          skillMdPath: "/opt/suisei-skills/config-path-fuzz/SKILL.md",
          reason: "涉及受限文件读取/路径盲猜且无法直接列目录",
        },
      ],
    });
    expect(skillPrompt).toContain("本分支强匹配技能（先读后做，且必须跟到 references）");
    expect(skillPrompt).toContain('read("/opt/suisei-skills/config-path-fuzz/SKILL.md")');
    // Two-step obligation: SKILL.md is only an index; the agent must follow through to references/scripts.
    expect(skillPrompt).toContain("必须继续 `read`／执行");
    expect(skillPrompt).toContain("只读了 `SKILL.md` 就自建等价脚本视为未履约");

    const staleStoppedRendered = renderAsset({
      id: "asset_stale_alive",
      name: "10.0.175.120:80",
      kind: "host",
      state: "alive",
      meta: { unique_code: "chal_1", container_status: "stopped" },
    });
    expect(staleStoppedRendered).toContain("(stopped)");
    expect(staleStoppedRendered).not.toContain("(alive)");
    expect(staleStoppedRendered).toContain("[已停用旧容器]");

    const siblingPrompt = buildDiscoveryPrompt({
      possibility,
      taskId: "task_1",
      context: emptyContext,
      goals: [goal],
      assets: [],
      workspace: "/tmp/ws",
      progressLogPath: "/tmp/ws/progress.log",
      siblingPossibilities: [
        {
          id: "pos_running_1234",
          path: "exploit/service-a/rce",
          targetLabel: "10.0.177.241:5050",
          status: "running",
        },
      ],
    });
    expect(siblingPrompt).toContain("同任务并发与待命方向（勿重复声明或越界撞车）");
    expect(siblingPrompt).toContain("[运行中] `pos_runn` (exploit/service-a/rce) [目标: 10.0.177.241:5050]");
    expect(siblingPrompt).toContain("勿再用 `record_fact` 重复写同一 flag 值");
  });
});
