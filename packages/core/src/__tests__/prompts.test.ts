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
} from "../agent/prompts.ts";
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

    const toolRef = loadAgentToolReference();
    expect(toolRef).toContain("SUISEI AGENT TOOL REFERENCE");
    expect(toolRef).toContain("ffuf");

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
      toolReference: toolRef,
    });
    expect(sysPrompt).toContain("10.0.165.2:80");
    expect(sysPrompt).toContain("严禁从攻击机侧扫描入口所在 /24");
    expect(sysPrompt).toContain("禁止在无明显提示下进行爆破");
    expect(sysPrompt).toContain("access.log");
    expect(sysPrompt).toContain("/tmp/artifacts");
    expect(sysPrompt).toContain("控制单步思考长度");
    expect(sysPrompt).toContain("脚本落盘防截断");
    expect(sysPrompt).toContain("可用环境与工具参考");
    expect(sysPrompt).toContain("SUISEI AGENT TOOL REFERENCE");

    const revPrompt = buildDiscoveryPrompt({
      possibility,
      taskId: "task_1",
      context: emptyContext,
      goals: [goal],
      assets: [],
      workspace: "/tmp/ws",
      category: "reverse",
    });
    expect(revPrompt).toContain("rotl/rotr");
  });

  it("constrains web intelligence to the target's public tech, never the challenge's own writeup", () => {
    const withWeb = buildDiscoverySystemPrompt({
      taskId: "task_1",
      containerEntrypoints: ["10.0.165.2:80"],
      webAccessEnabled: true,
    });

    // The search recipe that actually produced usable exploit details in a
    // real run: component + version + vulnerability trait, not a bare CVE hunt.
    expect(withWeb).toContain("检索式要带特征");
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
    const webIdx = sysPrompt.indexOf("公网情报检索（`pi-web-access`）");
    expect(volIdx).toBeGreaterThan(-1);
    expect(webIdx).toBeGreaterThan(volIdx);
    expect(sysPrompt).toContain("先查 `vollection`");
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
    expect(webAssetPrompt).toContain('vollection(action="search")');
    // The asset hint is where an agent with a fingerprinted product is most
    // likely to search, so the writeup/flag ban must be restated here.
    expect(webAssetPrompt).toContain("禁止检索本题题解");
    expect(webAssetPrompt).toContain("不得提交检索结果中出现的、与本题无关的 flag");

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

  it("includes Docker bridge gateway disambiguation, scoped negative-fact rules, and pre-scan progress reminders", () => {
    const sysPrompt = buildDiscoverySystemPrompt({
      taskId: "task_gw",
      containerEntrypoints: ["10.0.10.2:8080"],
    });

    expect(sysPrompt).toContain("172.x.0.1");
    expect(sysPrompt).toContain("严谨限定负结论边界");
    expect(sysPrompt).toContain("耗时操作前先报进度");
    expect(sysPrompt).toContain("onelistforall*.txt");
  });
});
