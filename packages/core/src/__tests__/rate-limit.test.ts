import { describe, expect, it } from "vitest";
import {
  isRateLimitPollutedFact,
  isUnassessedAttempt,
  resolveRateSensitiveExclusiveKey,
} from "../orchestrator/rate-limit.ts";

describe("rate-limit pollution detection", () => {
  it("flags a batch whose every response was swallowed by the limiter", () => {
    expect(
      isRateLimitPollutedFact({
        path: "negative/probe/cred/web-login",
        content:
          "spray_hits.json 共 434 条记录，434/434 全为 429（正文「请求过于频繁，请稍后再试」），即该批口令 0 条被真实评估。",
      }),
    ).toBe(true);
  });

  it("flags a sweep whose results turned to 429 and are declared unusable", () => {
    expect(
      isRateLimitPollutedFact({
        path: "infra/rate-limit/root-fuzz-burst",
        content:
          "ffuf -t 10 对 366 词根级 wordlist 在数十请求后全线转为 429：最终 315 条记录不可作为否定证据，需重放。",
      }),
    ).toBe(true);
  });

  it("does not flag a plain infrastructure observation about the limiter", () => {
    // Documenting the threshold is useful intel, not a polluted result set.
    expect(
      isRateLimitPollutedFact({
        path: "infra/rate-limit",
        content:
          "POST /api/login 存在 IP 级速率限制：约 13 次快速 POST 后该端点返回 429。",
      }),
    ).toBe(false);
  });

  it("does not flag a conclusive negative that merely mentions 429 noise", () => {
    expect(
      isRateLimitPollutedFact({
        path: "negative/surface/api/login",
        content:
          "20 个注入载荷全部返回 401；期间 2 次请求遇到 429，重测后仍为 401，结论成立。",
      }),
    ).toBe(false);
  });

  it("does not flag content with no limiter response at all", () => {
    expect(
      isRateLimitPollutedFact({
        path: "negative/surface/api/login",
        content: "全部候选均返回 401，无可用凭据。",
      }),
    ).toBe(false);
  });

  it("treats an attempt as unassessed only when every Fact is infra or polluted", () => {
    const polluted = {
      path: "negative/probe/cred/web-login",
      content: "196 条记录中 195 次 401，另有 0 条被真实评估，全为 429。",
    };
    const infra = { path: "infra/rate-limit", content: "429 after 13 requests." };
    const real = {
      path: "vuln/auth/reset",
      content: "resetToken 可离线伪造，429 限流不影响该结论。",
    };

    expect(isUnassessedAttempt([polluted, infra])).toBe(true);
    expect(isUnassessedAttempt([polluted, real])).toBe(false);
    expect(isUnassessedAttempt([])).toBe(false);
  });
});

describe("rate-sensitive exclusive key", () => {
  it("keys brute-force lines by task and target host", () => {
    expect(
      resolveRateSensitiveExclusiveKey({
        taskId: "task_1",
        description: "对 10.0.178.80:3000 的 8 个账号做受限口令测试",
        costProfile: { needBruteforce: true, scope: "single_target" },
      }),
    ).toBe(`task_1${"\u0000"}10.0.178.80`);
  });

  it("keys broad sweeps the same way", () => {
    expect(
      resolveRateSensitiveExclusiveKey({
        taskId: "task_1",
        description: "对 10.0.178.81 做端口发现",
        costProfile: { needBruteforce: false, scope: "broad_scan" },
      }),
    ).toBe(`task_1${"\u0000"}10.0.178.81`);
  });

  it("leaves ordinary lines unconstrained", () => {
    expect(
      resolveRateSensitiveExclusiveKey({
        taskId: "task_1",
        description: "审计 10.0.178.80 的 /js/app.js",
        costProfile: { needBruteforce: false, scope: "single_target" },
      }),
    ).toBeUndefined();
  });

  it("leaves an unidentifiable target unconstrained", () => {
    // A task-wide fallback key would serialize every spray in the Task
    // against every other one, halving concurrency to guard against a hazard
    // that was never established.
    expect(
      resolveRateSensitiveExclusiveKey({
        taskId: "task_1",
        description: "对已发现账号做口令测试",
        costProfile: { needBruteforce: true },
      }),
    ).toBeUndefined();
    expect(
      resolveRateSensitiveExclusiveKey(
        { taskId: "task_1", description: "无主机字面量", costProfile: { needBruteforce: true } },
        "task",
      ),
    ).toBeUndefined();
  });

  it("prefers a resolved assetKey over a host literal in the description", () => {
    expect(
      resolveRateSensitiveExclusiveKey(
        {
          taskId: "task_1",
          description: "spray 10.0.0.9",
          costProfile: { needBruteforce: true },
        },
        "asset_abc",
      ),
    ).toBe(`task_1${"\u0000"}asset_abc`);
  });

  it("keeps different targets independent", () => {
    const a = resolveRateSensitiveExclusiveKey({
      taskId: "t",
      description: "spray 10.0.0.1",
      costProfile: { needBruteforce: true },
    });
    const b = resolveRateSensitiveExclusiveKey({
      taskId: "t",
      description: "spray 10.0.0.2",
      costProfile: { needBruteforce: true },
    });
    expect(a).not.toBe(b);
  });
});

describe("rate-limit pollution: numeric context", () => {
  it("does not read a decimal measurement as a 503 status", () => {
    // `\b503\b` matches inside "0.503" because "." is a word boundary.
    expect(
      isRateLimitPollutedFact({
        path: "negative/surface/web/captcha-bmp/lsb-bitplane-stego",
        content:
          "位平面统计近似随机：R/G/B 的 bit0/bit1 置位比分别为 0.527/0.528、0.509/0.441、0.503/0.446；全部候选均无偏置，结论成立。",
      }),
    ).toBe(false);
  });

  it("does not read a negated limiter mention as pollution", () => {
    expect(
      isRateLimitPollutedFact({
        path: "surface/entry/api-login/rate-limit-key",
        content: "连续 20 次快速 POST /api/login 全部 401 且未出现 429，说明阈值高于 20。",
      }),
    ).toBe(false);
    expect(
      isRateLimitPollutedFact({
        path: "negative/surface/template/preview",
        content: "共 41 请求，串行 ≤1req/s，全程无 429；方法矩阵全部 404。",
      }),
    ).toBe(false);
  });

  it("does not read a conclusive batch that merely discusses the limiter", () => {
    expect(
      isRateLimitPollutedFact({
        path: "negative/surface/password/reset-token-forgery/blind-structured",
        content:
          "共实测 281 个结构化候选令牌，0 命中；全部 400，期间偶发 429 已重测，结论成立。",
      }),
    ).toBe(false);
  });
});
