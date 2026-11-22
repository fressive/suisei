import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  CONTAINER_TOOLS_DIR,
  REPO_TOOLS_DIR,
  TOOL_REFERENCE_MANIFEST,
  loadToolReferenceIndex,
  renderToolReferenceIndex,
  resolveToolReferenceBlock,
  resolveToolReferenceRoot,
} from "../agent/tool-reference.ts";

describe("per-domain tool reference", () => {
  it("keeps a 1:1 manifest <-> file mapping in the repo", () => {
    for (const entry of TOOL_REFERENCE_MANIFEST) {
      expect(existsSync(join(REPO_TOOLS_DIR, entry.file))).toBe(true);
    }
    const onDisk = readdirSync(REPO_TOOLS_DIR).filter((f) => f.endsWith(".txt"));
    expect(onDisk.sort()).toEqual(TOOL_REFERENCE_MANIFEST.map((e) => e.file).sort());
  });

  it("keeps the resident routing table small and free of command details", () => {
    const index = loadToolReferenceIndex();
    expect(index).toBeDefined();
    // The whole point of the split: the resident index stays tiny.
    expect(index!.text.length).toBeLessThan(1600);
    expect(index!.text).toContain("可用环境与工具参考");
    expect(index!.text).toContain("read");
    for (const leak of [
      "ffuf",
      "hydra",
      "hashcat",
      "tesseract",
      "nmap",
      "/usr/share/wordlists/passwords/",
    ]) {
      expect(index!.text).not.toContain(leak);
    }
  });

  it("moves the command details into the per-domain files", () => {
    const read = (file: string) => readFileSync(join(REPO_TOOLS_DIR, file), "utf-8");
    expect(read("web-enum.txt")).toContain("ffuf");
    expect(read("web-enum.txt")).toContain("NO BLIND ESCALATION");
    // The wordlist catalogue lists paths relative to /usr/share/wordlists/
    // (stated in its own header); the absolute form appears where a command
    // actually consumes one.
    expect(read("wordlists.txt")).toContain("passwords/common-100.txt");
    expect(read("cred-testing.txt")).toContain("/usr/share/wordlists/passwords/common-100.txt");
    expect(read("cred-testing.txt")).toContain("hydra");
    expect(read("hash-recovery.txt")).toContain("hashcat");
    expect(read("ocr-stego.txt")).toContain("tesseract");
    expect(read("network.txt")).toContain("nmap");
    expect(read("archives-text.txt")).toContain("binwalk");
    expect(read("binary-triage.txt")).toContain("checksec");
    expect(read("python-automation.txt")).toContain("pwntools");
    expect(read("core.txt")).toContain("non-interactive");
  });

  it("lists every manifest entry in the rendered index", () => {
    const index = loadToolReferenceIndex()!;
    for (const entry of index.entries) {
      expect(entry.path).toBe(join(index.root, entry.file));
      expect(index.text).toContain(entry.path);
      expect(index.text).toContain(entry.scenario);
    }
    expect(index.entries.length).toBe(TOOL_REFERENCE_MANIFEST.length);
  });

  it("resolves the repo directory when the container directory is absent", () => {
    if (existsSync(CONTAINER_TOOLS_DIR)) return; // inside the image the container dir wins
    expect(resolveToolReferenceRoot()).toBe(REPO_TOOLS_DIR);
  });

  it("prefers an explicit directory and ignores an empty one", () => {
    const index = loadToolReferenceIndex(REPO_TOOLS_DIR);
    expect(index).toBeDefined();
    expect(index!.root).toBe(REPO_TOOLS_DIR);

    const block = resolveToolReferenceBlock({ toolsDir: REPO_TOOLS_DIR });
    expect(block?.kind).toBe("index");
  });

  it("renders an empty index without throwing", () => {
    expect(renderToolReferenceIndex([])).toContain("可用环境与工具参考");
  });
});
