import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DefaultResourceLoader } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { inspectBuiltinSkills } from "../eval/skill-eval.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");

describe("built-in skills contract & Pi resourceLoader loading", () => {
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
});
