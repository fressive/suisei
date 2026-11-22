import { describe, expect, it } from "vitest";
import { resolveFactSourceLink, resolveTaskFactSources } from "../agent/fact-tool-link.ts";
import type { AgentRunRecord, Fact } from "../types.ts";

function makeFact(overrides: Partial<Fact> & Pick<Fact, "id" | "content" | "path">): Fact {
  return {
    taskId: "task_1",
    assetId: null,
    origin: "agent",
    discoveredBy: "agent_1",
    createdAt: "2026-11-22T00:00:00.000Z",
    seq: 1,
    ...overrides,
  };
}

function makeRun(
  overrides: Partial<AgentRunRecord> & Pick<AgentRunRecord, "id" | "messages">,
): AgentRunRecord {
  return {
    taskId: "task_1",
    kind: "subagent",
    parentAgentId: "planner_1",
    possibilityId: "pos_1",
    round: 1,
    model: "openai/gpt-5",
    status: "completed",
    startedAt: "2026-11-22T00:00:00.000Z",
    finishedAt: "2026-11-22T00:00:10.000Z",
    factIds: [],
    spawnedPossibilityIds: [],
    claimedGoalIds: [],
    ...overrides,
  };
}

describe("fact-tool-link", () => {
  it("resolves record_fact calls by toolResult shortId, prefers creator over dedup hit, and handles content fallback", () => {
    const f1 = makeFact({
      id: "abcdef1234567890",
      content: "ELF 64-bit LSB executable",
      path: "recon/binary",
      discoveredBy: "agent_1",
    });
    const f2 = makeFact({
      id: "9988776655443322",
      content: "VM opcode table at 0x4020",
      path: "reverse/vm",
      discoveredBy: "agent_1",
    });
    const originFact = makeFact({
      id: "0000000011111111",
      content: "Start target",
      path: "__origin__",
      origin: "external",
      discoveredBy: null,
    });
    const manualFact = makeFact({
      id: "2222222233333333",
      content: "Operator hint",
      path: "manual/note",
      origin: "external",
      discoveredBy: "operator",
    });

    const run1 = makeRun({
      id: "agent_1",
      round: 2,
      factIds: [f1.id, f2.id],
      messages: [
        {
          role: "assistant",
          timestamp: 100,
          blocks: [
            { type: "thinking", thinking: "Check file type" },
            {
              type: "toolCall",
              id: "call_rec_1",
              name: "record_fact",
              arguments: { content: "ELF 64-bit LSB executable", path: "recon/binary" },
            },
          ],
        },
        {
          role: "toolResult",
          timestamp: 110,
          toolCallId: "call_rec_1",
          toolName: "record_fact",
          blocks: [
            {
              type: "text",
              text: "已实时写入 Fact [abcdef12] (recon/binary): ELF 64-bit LSB executable",
            },
          ],
        },
        {
          role: "assistant",
          timestamp: 120,
          blocks: [
            {
              type: "toolCall",
              id: "call_rec_2",
              name: "record_fact",
              arguments: { content: "  VM   opcode table at 0x4020 ", path: "reverse/vm" },
            },
          ],
        },
      ],
    });

    const run2 = makeRun({
      id: "agent_2",
      round: 3,
      factIds: [],
      messages: [
        {
          role: "assistant",
          timestamp: 200,
          blocks: [
            {
              type: "toolCall",
              id: "call_dup_1",
              name: "record_fact",
              arguments: { content: "Binary is 64-bit ELF", path: "recon/binary" },
            },
          ],
        },
        {
          role: "toolResult",
          timestamp: 210,
          toolCallId: "call_dup_1",
          toolName: "record_fact",
          blocks: [
            {
              type: "text",
              text: "该 Fact 已存在 [abcdef12] (recon/binary): ELF 64-bit LSB executable",
            },
          ],
        },
      ],
    });

    const sources = resolveTaskFactSources([f1, f2, originFact, manualFact], [run1, run2]);

    expect(sources[f1.id]).toEqual({
      factId: f1.id,
      agentId: "agent_1",
      agentKind: "subagent",
      round: 2,
      status: "completed",
      toolCallId: "call_rec_1",
      toolName: "record_fact",
      messageIndex: 0,
      blockIndex: 1,
      sourceKind: "record_fact",
    });

    expect(sources[f2.id]).toEqual({
      factId: f2.id,
      agentId: "agent_1",
      agentKind: "subagent",
      round: 2,
      status: "completed",
      toolCallId: "call_rec_2",
      toolName: "record_fact",
      messageIndex: 2,
      blockIndex: 0,
      sourceKind: "record_fact",
    });

    expect(sources[originFact.id]).toBeUndefined();
    expect(sources[manualFact.id]).toBeUndefined();
  });

  it("disambiguates multiple submit_result calls on the same goal and matches submit_flag / container without prefix collisions", () => {
    const failedJudgeFact = makeFact({
      id: "val_fail_1",
      content: "checker 判定 goal goal_1 未满足，理由：wrong candidate flag",
      path: "validation/goal_1",
      origin: "system",
      discoveredBy: "agent_sub",
    });
    const passedJudgeFact = makeFact({
      id: "val_pass_1",
      content: "checker 判定 goal goal_1 已满足，理由：verified flag{real}",
      path: "validation/goal_1",
      origin: "system",
      discoveredBy: "agent_sub",
    });
    const submitFlagFact = makeFact({
      id: "flag_fact_12",
      content: "平台接受提交的 flag: flag{12}（正确；本题已全部通关）",
      path: "validation/chal-1",
      origin: "system",
      discoveredBy: "platform",
    });
    const containerFact = makeFact({
      id: "container_8080",
      content: "靶场容器已就绪，入口地址 10.0.0.5:8080",
      path: "recon/chal-1",
      origin: "external",
      discoveredBy: null,
    });
    const summaryFact = makeFact({
      id: "summary_fact_1",
      content: "End-of-turn JSON finding",
      path: "recon/misc",
      origin: "agent",
      discoveredBy: "agent_sub",
    });

    const run = makeRun({
      id: "agent_sub",
      factIds: [summaryFact.id],
      messages: [
        {
          role: "assistant",
          timestamp: 10,
          blocks: [
            {
              type: "toolCall",
              id: "call_container_80",
              name: "container",
              arguments: { action: "start" },
            },
            {
              type: "toolCall",
              id: "call_container_8080",
              name: "container",
              arguments: { action: "start" },
            },
          ],
        },
        {
          role: "toolResult",
          timestamp: 15,
          toolCallId: "call_container_80",
          toolName: "container",
          blocks: [{ type: "text", text: "容器已启动，入口地址: 10.0.0.5:80" }],
        },
        {
          role: "toolResult",
          timestamp: 16,
          toolCallId: "call_container_8080",
          toolName: "container",
          blocks: [{ type: "text", text: "容器已启动，入口地址: 10.0.0.5:8080" }],
        },
        {
          role: "assistant",
          timestamp: 20,
          blocks: [
            {
              type: "toolCall",
              id: "call_flag_1",
              name: "submit_flag",
              arguments: { flag: "flag{1}" },
            },
            {
              type: "toolCall",
              id: "call_flag_12",
              name: "submit_flag",
              arguments: { flag: "flag{12}" },
            },
          ],
        },
        {
          role: "toolResult",
          timestamp: 25,
          toolCallId: "call_flag_1",
          toolName: "submit_flag",
          blocks: [{ type: "text", text: "平台接受了这个 flag。" }],
        },
        {
          role: "toolResult",
          timestamp: 26,
          toolCallId: "call_flag_12",
          toolName: "submit_flag",
          blocks: [{ type: "text", text: "平台接受了这个 flag。正确" }],
        },
        {
          role: "assistant",
          timestamp: 30,
          blocks: [
            {
              type: "toolCall",
              id: "call_sr_fail",
              name: "submit_result",
              arguments: { goal_id: "goal_1", result: "flag{bad}" },
            },
            {
              type: "toolCall",
              id: "call_sr_pass",
              name: "submit_result",
              arguments: { goal_id: "goal_1", result: "flag{real}" },
            },
          ],
        },
        {
          role: "toolResult",
          timestamp: 35,
          toolCallId: "call_sr_fail",
          toolName: "submit_result",
          blocks: [{ type: "text", text: "checker 判定: 不通过 — wrong candidate flag" }],
        },
        {
          role: "toolResult",
          timestamp: 36,
          toolCallId: "call_sr_pass",
          toolName: "submit_result",
          blocks: [{ type: "text", text: "checker 判定: 通过 — verified flag{real}" }],
        },
      ],
    });

    const sources = resolveTaskFactSources(
      [failedJudgeFact, passedJudgeFact, submitFlagFact, containerFact, summaryFact],
      [run],
    );

    expect(sources[failedJudgeFact.id]?.toolCallId).toBe("call_sr_fail");
    expect(sources[failedJudgeFact.id]?.sourceKind).toBe("submit_result");
    expect(sources[passedJudgeFact.id]?.toolCallId).toBe("call_sr_pass");
    expect(sources[submitFlagFact.id]?.toolCallId).toBe("call_flag_12");
    expect(sources[submitFlagFact.id]?.sourceKind).toBe("submit_flag");
    expect(sources[containerFact.id]?.toolCallId).toBe("call_container_8080");
    expect(sources[containerFact.id]?.sourceKind).toBe("container");
    expect(sources[summaryFact.id]).toMatchObject({
      agentId: "agent_sub",
      toolCallId: null,
      toolName: null,
      sourceKind: "agent_summary",
    });

    expect(resolveFactSourceLink(passedJudgeFact, [run])?.toolCallId).toBe("call_sr_pass");
  });
});
