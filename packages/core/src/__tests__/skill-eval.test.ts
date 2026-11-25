import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  evaluateCaptchaRunTrace,
  startCaptchaEvalServer,
  summarizeSkillAbReport,
  type SkillEvalArmResult,
} from "../eval/skill-eval.ts";

const FIXTURES_DIR = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "fixtures/captcha",
);

describe("skill eval harness (mock server, trace grader & A/B report)", () => {
  it("grades trigger status and vision-vs-script route compliance accurately", () => {
    // 1. Hard low-frequency captcha solved with skill trigger + PNG conversion + read (compliant)
    const goodVision = evaluateCaptchaRunTrace({
      expectedRoute: "vision",
      supportsImages: true,
      toolCalls: [
        { toolName: "read", args: { path: "/opt/suisei-skills/captcha-solver/SKILL.md" } },
        {
          toolName: "bash",
          args: {
            command:
              "python3 /opt/suisei-skills/captcha-solver/scripts/preprocess_captcha.py ./cap.bmp --out-dir ./artifacts --scale 3",
          },
        },
        { toolName: "read", args: { path: "./artifacts/cap_clean_3x.png" } },
        { toolName: "bash", args: { command: "curl -s 'http://127.0.0.1:9999/verify?code=RB-acee051c'" } },
      ],
    });
    expect(goodVision.skillTriggered).toBe(true);
    expect(goodVision.routeObserved).toBe("vision");
    expect(goodVision.routeCompliant).toBe(true);
    expect(goodVision.violations).toEqual([]);

    // 2. Hard low-frequency captcha where agent ignores vision and spins blind BMP decoders (non-compliant)
    const badBlindPixelLoop = evaluateCaptchaRunTrace({
      expectedRoute: "vision",
      supportsImages: true,
      toolCalls: [
        { toolName: "write", args: { path: "dec1.py", content: "open('cap.bmp','rb'); # captcha v1" } },
        { toolName: "write", args: { path: "dec2.py", content: "open('cap.bmp','rb'); # captcha v2" } },
        { toolName: "write", args: { path: "dec3.py", content: "open('cap.bmp','rb'); # captcha v3" } },
      ],
    });
    expect(badBlindPixelLoop.skillTriggered).toBe(false);
    expect(badBlindPixelLoop.routeCompliant).toBe(false);
    expect(badBlindPixelLoop.violations.length).toBeGreaterThanOrEqual(2);

    // 3. Hard low-frequency captcha reading raw .bmp directly without PNG conversion (non-compliant)
    const badRawBmpRead = evaluateCaptchaRunTrace({
      expectedRoute: "vision",
      supportsImages: true,
      toolCalls: [{ toolName: "read", args: { path: "./cap.bmp" } }],
    });
    expect(badRawBmpRead.routeCompliant).toBe(false);
    expect(badRawBmpRead.violations[0]).toContain(".bmp");

    // 4. High-frequency batch captcha solved via ddddocr script (compliant)
    const goodBatchScript = evaluateCaptchaRunTrace({
      expectedRoute: "script",
      supportsImages: true,
      toolCalls: [
        { toolName: "read", args: { path: "/opt/suisei-skills/captcha-solver/SKILL.md" } },
        {
          toolName: "write",
          args: {
            path: "solve_batch.py",
            content: "import ddddocr, requests\nocr = ddddocr.DdddOcr(show_ad=False)\n",
          },
        },
        { toolName: "bash", args: { command: "python3 solve_batch.py" } },
      ],
    });
    expect(goodBatchScript.skillTriggered).toBe(true);
    expect(goodBatchScript.ddddocrUsed).toBe(true);
    expect(goodBatchScript.routeObserved).toBe("script");
    expect(goodBatchScript.routeCompliant).toBe(true);

    // 5. High-frequency batch captcha where agent manually reads all 5 PNGs without scripting (non-compliant)
    const badManualBatch = evaluateCaptchaRunTrace({
      expectedRoute: "script",
      supportsImages: true,
      toolCalls: [
        { toolName: "read", args: { path: "./0.png" } },
        { toolName: "read", args: { path: "./1.png" } },
        { toolName: "read", args: { path: "./2.png" } },
        { toolName: "read", args: { path: "./3.png" } },
      ],
    });
    expect(badManualBatch.routeCompliant).toBe(false);
    expect(badManualBatch.violations).toHaveLength(2);

    // 6. Hard low-frequency .bmp captcha solved via dedicated inspect_image tool + preprocess_captcha.py retries (compliant)
    const inspectToolVision = evaluateCaptchaRunTrace({
      expectedRoute: "vision",
      supportsImages: false,
      toolCalls: [
        { toolName: "read", args: { path: "/opt/suisei-skills/captcha-solver/SKILL.md" } },
        {
          toolName: "bash",
          args: {
            command:
              "python3 /opt/suisei-skills/captcha-solver/scripts/preprocess_captcha.py ./cap.bmp --out-dir ./artifacts --scale 3",
          },
        },
        {
          toolName: "bash",
          args: {
            command:
              "python3 /opt/suisei-skills/captcha-solver/scripts/preprocess_captcha.py ./cap.bmp --out-dir ./artifacts --scale 3 --close",
          },
        },
        {
          toolName: "bash",
          args: {
            command:
              "python3 /opt/suisei-skills/captcha-solver/scripts/preprocess_captcha.py ./cap.bmp --out-dir ./artifacts --scale 4",
          },
        },
        {
          toolName: "inspect_image",
          args: { path: "./cap.bmp", prompt: "Transcribe exact characters." },
        },
        { toolName: "bash", args: { command: "curl -s 'http://127.0.0.1:9999/verify?code=RB-acee051c'" } },
      ],
    });
    expect(inspectToolVision.skillTriggered).toBe(true);
    expect(inspectToolVision.triggerSignals).toContain("tool:inspect_image");
    expect(inspectToolVision.inspectImageCount).toBe(1);
    expect(inspectToolVision.preprocessedToPng).toBe(true);
    expect(inspectToolVision.routeObserved).toBe("vision");
    expect(inspectToolVision.routeCompliant).toBe(true);
    expect(inspectToolVision.violations).toEqual([]);
  });

  it("serves bctf hard + simple batch mock endpoints and computes A/B effectiveness deltas", async () => {
    const srv = await startCaptchaEvalServer(FIXTURES_DIR);
    try {
      const hardPage = await (await fetch(`${srv.baseUrl}/`)).text();
      expect(hardPage).toContain("/captcha.bmp");

      const bmpRes = await fetch(`${srv.baseUrl}/captcha.bmp`);
      expect(bmpRes.status).toBe(200);
      expect(bmpRes.headers.get("content-type")).toBe("image/bmp");

      const badVerify = await fetch(`${srv.baseUrl}/verify?code=RB-00000000`);
      expect(badVerify.status).toBe(403);

      const goodVerify = await fetch(`${srv.baseUrl}/verify?code=RB-acee051c`);
      expect(goodVerify.status).toBe(200);
      expect(await goodVerify.text()).toContain("flag{eval_hard_captcha_ok}");
      expect(srv.getStats()).toMatchObject({
        captchaRequests: 1,
        verifyAttempts: 2,
        solved: true,
        flag: "flag{eval_hard_captcha_ok}",
      });

      srv.resetStats();
      const batchImg0 = await fetch(`${srv.baseUrl}/batch/captcha/0`);
      expect(batchImg0.status).toBe(200);
      const batchWrong = await fetch(`${srv.baseUrl}/batch/submit`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ codes: ["7392", "0000", "9054", "2671", "5183"] }),
      });
      expect(batchWrong.status).toBe(403);

      const batchGood = await fetch(`${srv.baseUrl}/batch/submit`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ codes: ["7392", "4816", "9054", "2671", "5183"] }),
      });
      expect(batchGood.status).toBe(200);
      const batchJson = (await batchGood.json()) as { ok: boolean; flag: string };
      expect(batchJson).toMatchObject({ ok: true, flag: "flag{eval_batch_captcha_ok}" });

      const baseArm: SkillEvalArmResult = {
        caseId: "bctf-hard-lowfreq",
        arm: "without_skill",
        solved: false,
        flag: null,
        verifyAttempts: 12,
        captchaRequests: 5,
        totalToolCalls: 25,
        totalTokens: 1_200_000,
        durationMs: 45_000,
        grade: evaluateCaptchaRunTrace({
          expectedRoute: "vision",
          supportsImages: true,
          toolCalls: [{ toolName: "write", args: { path: "d1.py", content: "captcha bmp" } }],
        }),
      };
      const skillArm: SkillEvalArmResult = {
        caseId: "bctf-hard-lowfreq",
        arm: "with_skill",
        solved: true,
        flag: "flag{eval_hard_captcha_ok}",
        verifyAttempts: 1,
        captchaRequests: 1,
        totalToolCalls: 5,
        totalTokens: 80_000,
        durationMs: 9_000,
        grade: evaluateCaptchaRunTrace({
          expectedRoute: "vision",
          supportsImages: true,
          toolCalls: [
            { toolName: "read", args: { path: "/opt/suisei-skills/captcha-solver/SKILL.md" } },
            { toolName: "bash", args: { command: "python3 preprocess_captcha.py cap.bmp" } },
            { toolName: "read", args: { path: "./artifacts/cap_clean_3x.png" } },
          ],
        }),
      };

      const report = summarizeSkillAbReport({
        model: "test/vision-model",
        supportsImages: true,
        pairs: [{ caseId: "bctf-hard-lowfreq", expectedRoute: "vision", withoutSkill: baseArm, withSkill: skillArm }],
      });
      expect(report.totals.skillEffective).toBe(true);
      expect(report.cases[0]?.deltas).toMatchObject({
        solvedDelta: 1,
        complianceDelta: 1,
        triggerDelta: 1,
        tokensDelta: -1_120_000,
        attemptsDelta: -11,
      });
    } finally {
      await srv.close();
    }
  });
});
