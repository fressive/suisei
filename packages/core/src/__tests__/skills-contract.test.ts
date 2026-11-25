import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DefaultResourceLoader } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import {
  inspectBuiltinSkills,
  loadCaptchaFixtureManifest,
} from "../eval/skill-eval.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const FIXTURES_DIR = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "fixtures/captcha",
);

describe("built-in skills contract & fixture regression (Layer 1 & Layer 2)", () => {
  it("validates every skill directory under skills/, permissions, Dockerfile chmod, and Pi resourceLoader loading", async () => {
    const checks = inspectBuiltinSkills(REPO_ROOT);
    expect(checks.length).toBeGreaterThanOrEqual(2);

    const dockerfile = readFileSync(join(REPO_ROOT, "Dockerfile"), "utf8");
    for (const skill of checks) {
      expect(skill.errors, `skill ${skill.name}: ${skill.errors.join("; ")}`).toEqual([]);
      for (const script of skill.scripts) {
        expect(dockerfile).toContain(`/opt/suisei-skills/${skill.name}/scripts/${script.name}`);
      }
    }

    const tempCwd = mkdtempSync(join(tmpdir(), "suisei-skill-loader-"));
    try {
      const loader = new DefaultResourceLoader({
        cwd: tempCwd,
        agentDir: join(tempCwd, ".pi"),
        additionalSkillPaths: checks.map((c) => c.dir),
        noExtensions: true,
        noPromptTemplates: true,
        noThemes: true,
      });
      await loader.reload();
      const loaded = loader.getSkills();
      expect(loaded.diagnostics.filter((d) => d.type === "error")).toEqual([]);
      const loadedNames = new Set(loaded.skills.map((s) => s.name));
      for (const skill of checks) {
        expect(loadedNames.has(skill.name)).toBe(true);
      }
    } finally {
      rmSync(tempCwd, { recursive: true, force: true });
    }
  });

  it("preprocesses every captcha fixture case (bctf hard BMPs + simple PNG batch) cleanly", () => {
    const manifest = loadCaptchaFixtureManifest(FIXTURES_DIR);
    expect(manifest.cases.map((c) => c.id)).toEqual(["bctf-hard-lowfreq", "simple-highfreq-batch"]);

    const prepScript = join(REPO_ROOT, "skills/captcha-solver/scripts/preprocess_captcha.py");
    expect(existsSync(prepScript)).toBe(true);

    const tempOut = mkdtempSync(join(tmpdir(), "suisei-fixture-prep-"));
    try {
      const allFiles = manifest.cases.flatMap((c) => c.items.map((i) => join(FIXTURES_DIR, i.file)));
      const py = `
import subprocess, sys
from pathlib import Path
from PIL import Image

script = ${JSON.stringify(prepScript)}
out_dir = Path(${JSON.stringify(tempOut)})
files = ${JSON.stringify(allFiles)}

for fp in files:
    p = Path(fp)
    res = subprocess.run(
        [sys.executable, script, str(p), "--out-dir", str(out_dir), "--scale", "3"],
        capture_output=True, text=True, check=True
    )
    raw_png = out_dir / f"{p.stem}_raw_3x.png"
    clean_png = out_dir / f"{p.stem}_clean_3x.png"
    assert raw_png.is_file() and clean_png.is_file(), res.stdout
    orig_w, orig_h = Image.open(p).size
    assert Image.open(raw_png).size == (orig_w * 3, orig_h * 3)
    assert Image.open(clean_png).size == (orig_w * 3, orig_h * 3 + 16)
print("ok", len(files))
`;
      const out = execFileSync("python3", ["-c", py], {
        encoding: "utf-8",
        timeout: 60_000,
      });
      expect(out.trim()).toBe(`ok ${allFiles.length}`);
    } finally {
      rmSync(tempOut, { recursive: true, force: true });
    }
  });
});
