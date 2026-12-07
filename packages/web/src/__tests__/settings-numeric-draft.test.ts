import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { RuntimeSettings } from "../api.ts";
import { applyUnifiedModelToRoles } from "../components/ModelPicker.tsx";
import { validateRuntimeIntDrafts } from "../components/SettingsModal.tsx";

const BASE_RUNTIME: RuntimeSettings = {
  agentModel: "ds2/test",
  plannerModel: "ds2/test",
  supervisorModel: "ds2/test",
  judgeModel: "ds2/test",
  visionModel: "ds2/test",
  provider: "",
  thinkingLevel: "high",
  maxConcurrentSubagents: 20,
  maxConcurrentPerTask: 4,
  maxConcurrentPerProvider: 20,
  timeoutMs: 900_000,
  maxSubagents: 20,
  maxDispatchPerRound: 4,
  autoScheduleEnabled: true,
  factDedupEnabled: true,
  schedulePolicy: "fifo",
  platformMaxContainers: 3,
  maxConcurrentTasks: 3,
  maxConcurrentRemoteTasks: 3,
  maxConcurrentLocalTasks: 3,
  autoHintAfterMinutes: 0,
  autoHintAfterRounds: 0,
  autoHintAfterTokensM: 0,
};

describe("SettingsModal numeric draft validation", () => {
  it("does not immediately clamp empty inputs to 1 in JSX onChange handlers or cap single-agent timeout at 900s", () => {
    const src = readFileSync(new URL("../components/SettingsModal.tsx", import.meta.url), "utf8");
    expect(src).not.toMatch(/Math\.max\(1,\s*Number\(e\.target\.value\)/);
    expect(src).not.toMatch(/timeoutSecNum\s*>\s*900/);
    expect(src).not.toMatch(/max=\{900\}/);
  });

  it("rejects cleared empty integer drafts instead of falling back to stale values", () => {
    const res = validateRuntimeIntDrafts(BASE_RUNTIME, {
      maxConcurrentSubagents: "",
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error).toContain("全局并发上限");
    }
  });

  it("rejects values below minimum or decimals, and accepts valid multi-digit integers", () => {
    const tooSmall = validateRuntimeIntDrafts(BASE_RUNTIME, {
      maxConcurrentPerTask: "0",
    });
    expect(tooSmall.ok).toBe(false);

    const decimal = validateRuntimeIntDrafts(BASE_RUNTIME, {
      maxConcurrentPerProvider: "12.5",
    });
    expect(decimal.ok).toBe(false);

    const valid = validateRuntimeIntDrafts(BASE_RUNTIME, {
      maxConcurrentSubagents: "12",
      maxConcurrentPerTask: "5",
      maxConcurrentRemoteTasks: "0",
    });
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.values.maxConcurrentSubagents).toBe(12);
      expect(valid.values.maxConcurrentPerTask).toBe(5);
      expect(valid.values.maxConcurrentRemoteTasks).toBe(0);
    }
  });

  it("applies a chosen model across all five role model fields and wires UnifiedModelBar", () => {
    const updated = applyUnifiedModelToRoles(BASE_RUNTIME, "  openai/gpt-5.2  ");
    expect(updated.agentModel).toBe("openai/gpt-5.2");
    expect(updated.plannerModel).toBe("openai/gpt-5.2");
    expect(updated.supervisorModel).toBe("openai/gpt-5.2");
    expect(updated.judgeModel).toBe("openai/gpt-5.2");
    expect(updated.visionModel).toBe("openai/gpt-5.2");
    expect(updated.maxConcurrentSubagents).toBe(20);

    const settingsSrc = readFileSync(
      new URL("../components/SettingsModal.tsx", import.meta.url),
      "utf8",
    );
    const projectSrc = readFileSync(
      new URL("../components/ProjectModal.tsx", import.meta.url),
      "utf8",
    );
    expect(settingsSrc).toContain("<UnifiedModelBar");
    expect(projectSrc).toContain("<UnifiedModelBar");
  });
});
