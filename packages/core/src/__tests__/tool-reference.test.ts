import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  CONTAINER_TOOLS_FILE,
  MAX_TOOL_REFERENCE_CHARS,
  REPO_TOOLS_FILE,
  loadAgentToolReference,
  renderToolReferenceIndex,
  resolveToolReferenceBlock,
} from "../agent/tool-reference.ts";

describe("merged single-file tool reference", () => {
  it("keeps a concise single tools.txt in the repo well under the truncation cap", () => {
    expect(existsSync(REPO_TOOLS_FILE)).toBe(true);
    const content = readFileSync(REPO_TOOLS_FILE, "utf-8");
    expect(content.length).toBeLessThan(6_000);
    expect(content.length).toBeLessThan(MAX_TOOL_REFERENCE_CHARS);

    expect(content).toContain("ffuf");
    expect(content).toContain("onelistforallmicro.txt");
    expect(content).toContain("ctf-micro/");
    expect(content).toContain("flag_hunting.txt");
    expect(content).not.toContain("NO BLIND ESCALATION");
    expect(content).not.toContain("ONLY on concrete target hint");
    expect(content).toContain("passwords/common-100.txt");
    expect(content).toContain("/usr/share/wordlists/passwords/common-100.txt");
    expect(content).toContain("chinese-top10k.txt");
    expect(content).toContain("ncsc-100k.txt");
    expect(content).toContain("-L ./users.txt");
    expect(content).toContain("PHP pivot relay");
    expect(content).toContain("hydra");
    expect(content).toContain("john");
    expect(content).toContain("tesseract");
    expect(content).toContain("nmap");
    expect(content).toContain("binwalk");
    expect(content).toContain("checksec");
    expect(content).toContain("pwntools");
    expect(content).toContain("Non-interactive");
  });

  it("loads tools.txt directly as a single block by default", () => {
    if (existsSync(CONTAINER_TOOLS_FILE)) return;
    const loaded = loadAgentToolReference();
    expect(loaded).toBeDefined();
    expect(loaded).toContain("SUISEI AGENT TOOL REFERENCE");

    const block = resolveToolReferenceBlock();
    expect(block?.kind).toBe("legacy");
    expect(block?.text).toBe(loaded);
  });

  it("prefers an explicit toolsFile override and falls back to explicit toolsDir", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-tools-override-"));
    try {
      const customFile = join(tempDir, "custom-tools.txt");
      writeFileSync(customFile, "CUSTOM_SINGLE_FILE foo", "utf8");
      const fileBlock = resolveToolReferenceBlock({ toolsFile: customFile });
      expect(fileBlock).toEqual({ kind: "legacy", text: "CUSTOM_SINGLE_FILE foo" });

      const customDir = join(tempDir, "dir");
      const blockFromDir = resolveToolReferenceBlock({ toolsDir: customDir });
      // Empty dir falls back cleanly to repo tools.txt.
      expect(blockFromDir?.kind).toBe("legacy");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("renders an empty index without throwing", () => {
    expect(renderToolReferenceIndex([])).toContain("可用环境与工具参考");
  });
});
