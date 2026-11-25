import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { buildDiscoveryPrompt, buildDiscoverySystemPrompt } from "../agent/prompts.ts";
import { resolveCaptchaSkillDir } from "../orchestrator/brute-force.ts";
import type { Goal, Possibility } from "../types.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");

const goal: Goal = {
  id: "g1",
  taskId: "t1",
  description: "get flag",
  checkerKind: "manual",
  checkerName: null,
  criteria: "",
  satisfied: false,
  satisfiedAt: null,
  satisfiedByFactId: null,
  createdAt: "2026-01-01T00:00:00.000Z",
};

const possibility: Possibility = {
  id: "pos_1",
  taskId: "t1",
  description: "solve captcha",
  creator: "planner",
  owner: "agent_1",
  claimedAt: "2026-01-01T00:00:00.000Z",
  lastSeenAt: "2026-01-01T00:00:00.000Z",
  toFactId: null,
  toGoalId: null,
  path: "recon/captcha",
  createdAt: "2026-01-01T00:00:00.000Z",
  concludedAt: null,
  supersededAt: null,
  seq: 1,
};

describe("captcha-solver skill", () => {
  it("mounts captcha-solver skill with ddddocr script workflow and vision fallback guidance", () => {
    const skillDir = resolveCaptchaSkillDir();
    expect(skillDir).toBeDefined();

    const skillDoc = readFileSync(join(skillDir!, "SKILL.md"), "utf-8");
    expect(skillDoc).toContain("name: captcha-solver");
    expect(skillDoc).toContain("ddddocr");
    expect(skillDoc).toContain("preprocess_captcha.py");
    expect(skillDoc).toContain("高频");
    expect(skillDoc).toContain("低频");
    expect(skillDoc).toContain("read");

    const scriptPath = join(skillDir!, "scripts", "preprocess_captcha.py");
    expect(existsSync(scriptPath)).toBe(true);

    const dockerfile = readFileSync(join(REPO_ROOT, "Dockerfile"), "utf-8");
    expect(dockerfile).toContain("ddddocr");
    expect(dockerfile).toContain(
      "chmod 0755 /opt/suisei-skills/captcha-solver/scripts/preprocess_captcha.py",
    );
    expect(dockerfile).toContain(
      "chmod 0755 /opt/suisei-skills/captcha-solver/scripts/solve_captcha.py",
    );
  });

  it("keeps captcha-solving playbooks inside captcha-solver skill rather than bloating main discovery prompts", () => {
    const sysPrompt = buildDiscoverySystemPrompt({ taskId: "t1", webAccessEnabled: true });
    expect(sysPrompt).not.toContain("验证码");
    expect(sysPrompt).not.toContain("ddddocr");
    expect(sysPrompt).not.toContain("dot_matrix_wave");

    const baseInput = {
      possibility,
      taskId: "t1",
      context: { scope: [], delta: [], filteredIds: [] },
      goals: [goal],
      assets: [],
      workspace: "/tmp/ws",
    };

    const visionPrompt = buildDiscoveryPrompt({ ...baseInput, supportsImages: true });
    expect(visionPrompt).toContain("支持视觉识别");
    expect(visionPrompt).not.toContain("验证码");
    expect(visionPrompt).not.toContain("ddddocr");
    expect(visionPrompt).not.toContain("preprocess_captcha.py");

    const textOnlyPrompt = buildDiscoveryPrompt({ ...baseInput, supportsImages: false });
    expect(textOnlyPrompt).toContain("不支持图片视觉输入");
    expect(textOnlyPrompt).not.toContain("验证码");
    expect(textOnlyPrompt).not.toContain("ddddocr");
  });

  it("preprocess_captcha.py converts BMPs into raw/clean upscaled PNGs and suppresses isolated specks", () => {
    const skillDir = resolveCaptchaSkillDir();
    expect(skillDir).toBeDefined();
    const scriptPath = join(skillDir!, "scripts", "preprocess_captcha.py");
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-captcha-prep-"));

    try {
      const py = `
from pathlib import Path
from PIL import Image

tmp = Path(${JSON.stringify(tempDir)})
bmp = tmp / "sample.bmp"
out_dir = tmp / "out"

img = Image.new("RGB", (40, 20), (255, 255, 255))
px = img.load()
# Draw a 3x4 solid foreground block (kept) and a single isolated 1px speck (removed).
for y in range(4, 8):
    for x in range(6, 9):
        px[x, y] = (10, 20, 80)
px[30, 15] = (10, 20, 80)
img.save(bmp, format="BMP")

import subprocess, sys
res = subprocess.run(
    [sys.executable, ${JSON.stringify(scriptPath)}, str(bmp), "--out-dir", str(out_dir), "--scale", "3"],
    capture_output=True, text=True, check=True
)
assert "dark_px=13->12" in res.stdout, res.stdout
raw_png = out_dir / "sample_raw_3x.png"
clean_png = out_dir / "sample_clean_3x.png"
assert raw_png.is_file() and clean_png.is_file()
assert Image.open(raw_png).size == (120, 60)
assert Image.open(clean_png).size == (120, 76)
print("ok")
`;
      const out = execFileSync("python3", ["-c", py], {
        encoding: "utf-8",
        timeout: 30_000,
      });
      expect(out.trim()).toBe("ok");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("solve_captcha.py registers dot_matrix_wave template and decodes bctf BMP fixtures accurately", () => {
    const skillDir = resolveCaptchaSkillDir();
    expect(skillDir).toBeDefined();
    const solverPath = join(skillDir!, "scripts", "solve_captcha.py");
    expect(existsSync(solverPath)).toBe(true);

    const listOut = execFileSync("python3", [solverPath, "--list"], {
      encoding: "utf-8",
      timeout: 15_000,
    });
    expect(listOut).toContain("dot_matrix_wave");

    const fixturesDir = join(
      REPO_ROOT,
      "packages/core/src/__tests__/fixtures/captcha",
    );
    for (const [file, expected] of [
      ["bctf_cap2.bmp", "RB-acee051c"],
      ["bctf_cap3.bmp", "RB-8e4bb1f3"],
    ] as const) {
      const jsonOut = execFileSync(
        "python3",
        [
          solverPath,
          join(fixturesDir, file),
          "--template",
          "dot_matrix_wave",
          "--prefix",
          "RB-",
          "--length",
          "8",
          "--charset",
          "hex",
          "--json",
        ],
        { encoding: "utf-8", timeout: 15_000 },
      );
      const parsed = JSON.parse(jsonOut) as {
        template: string;
        text: string;
        uncertain_slots: unknown[];
      };
      expect(parsed.template).toBe("dot_matrix_wave");
      expect(parsed.text).toBe(expected);
      expect(Array.isArray(parsed.uncertain_slots)).toBe(true);
    }
  });
});
