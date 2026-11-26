import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  resolveTokenUsageFuzzSkillDir,
  resolveWebPathDiscoverySkillDir,
} from "../orchestrator/brute-force.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");

describe("ffuf-based token-usage-fuzz & web-path-discovery skills", () => {
  it("token-usage-fuzz uses ffuf dual-baseline matrix without custom probe scripts", () => {
    const skillDir = resolveTokenUsageFuzzSkillDir(REPO_ROOT);
    expect(skillDir).toBeDefined();
    expect(existsSync(join(skillDir!, "scripts"))).toBe(false);

    const skillMd = readFileSync(join(skillDir!, "SKILL.md"), "utf8");
    const refMd = readFileSync(join(skillDir!, "references", "token-formats.md"), "utf8");

    expect(skillMd).toContain("name: token-usage-fuzz");
    expect(skillMd).toContain("ffuf");
    expect(skillMd).toContain("-mode clusterbomb");
    expect(skillMd).toContain("-mode pitchfork");
    expect(skillMd).toContain("Wrong-Canary");
    expect(refMd).toContain("ffuf");
    expect(refMd).toContain("[PARSER_SIGNAL]");
  });

  it("web-path-discovery uses ffuf auto-calibration, clusterbomb two-segment routes, and POST/405 rechecks without custom probe scripts", () => {
    const skillDir = resolveWebPathDiscoverySkillDir(REPO_ROOT);
    expect(skillDir).toBeDefined();
    expect(existsSync(join(skillDir!, "scripts"))).toBe(false);

    const skillMd = readFileSync(join(skillDir!, "SKILL.md"), "utf8");
    const refMd = readFileSync(join(skillDir!, "references", "ffuf-templates.md"), "utf8");

    expect(skillMd).toContain("name: web-path-discovery");
    expect(skillMd).toContain("ffuf");
    expect(skillMd).toContain("-ac");
    expect(skillMd).toContain("-mode clusterbomb");
    expect(skillMd).toContain("401,403,405,500");
    expect(skillMd).toContain("/entry/flag");
    expect(refMd).toContain("onelistforallmicro.txt");
    expect(refMd).toContain("-X POST");
    expect(refMd).toContain("FUZZ/flag");
  });
});
