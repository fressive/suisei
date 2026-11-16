import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Database } from "../db/database.ts";
import { createSqliteRepositories } from "../repositories/sqlite/index.ts";
import { GraphService } from "../graph/graph-service.ts";
import {
  buildNucleiArgs,
  createNucleiTool,
  formatFindings,
  isCveId,
  normalizeCve,
  parseNucleiOutput,
  resolveNucleiBin,
  resolveTemplateDir,
  searchTemplates,
  type NucleiExecutor,
  type NucleiFinding,
} from "../plugins/nuclei-tool.ts";

/**
 * The `nuclei` tool.
 *
 * Its job is to replace "the model recalls a CVE from memory and hand-writes
 * a request" with a real product→CVE→POC step. Two properties matter more
 * than the scanning itself:
 *
 *  1. It must be **template-scoped**. A selectorless run sweeps ~13k
 *     templates against a CTF box: minutes of traffic for near-zero signal.
 *  2. A fired template must become a **Fact**, so the same template is not
 *     re-run against the same host by the next Subagent.
 *
 * Listing is a filesystem walk, never `nuclei -tl`: in v3.2 `-tl` walks the
 * whole tree and hangs (measured 240 s, no output, killed). `buildNucleiArgs`
 * refuses a `search` outright so that regression cannot come back silently.
 */

describe("nuclei argument building", () => {
  it("runs a CVE by exact template id", () => {
    const args = buildNucleiArgs({
      action: "scan",
      target: "http://10.0.0.5:8080",
      cve: "cve-2024-39907",
    });
    // Case-normalized, and `-id` (exact) rather than a tag search.
    expect(args).toContain("-id");
    expect(args[args.indexOf("-id") + 1]).toBe("CVE-2024-39907");
    expect(args).toContain("-u");
    expect(args[args.indexOf("-u") + 1]).toBe("http://10.0.0.5:8080");
  });

  it("always disables interactsh and the template updater", () => {
    const args = buildNucleiArgs({ action: "scan", target: "http://x", tags: ["apache"] });
    // An OOB server or an auto-update during a timed run is unacceptable.
    expect(args).toContain("-no-interactsh");
    expect(args).toContain("-disable-update-check");
  });

  it("refuses a selectorless scan unless it is explicitly allowed", () => {
    // This is the guard that stops an accidental full-template sweep.
    expect(() => buildNucleiArgs({ action: "scan", target: "http://x" })).toThrow(/全量模板库/);
  });

  it("permits a selectorless scan when the operator insists", () => {
    const args = buildNucleiArgs({ action: "scan", target: "http://x", allowBroad: true });
    expect(args).toContain("-u");
  });

  it("passes tags and severity through", () => {
    const args = buildNucleiArgs({
      action: "scan",
      target: "http://x",
      tags: ["1panel", "ofbiz"],
      severity: ["critical", "high"],
    });
    expect(args[args.indexOf("-tags") + 1]).toBe("1panel,ofbiz");
    expect(args[args.indexOf("-severity") + 1]).toBe("critical,high");
  });

  it("requires a target for a scan", () => {
    expect(() => buildNucleiArgs({ action: "scan", cve: "CVE-2024-39907" })).toThrow(/target/);
  });

  it("rejects a malformed CVE", () => {
    expect(() =>
      buildNucleiArgs({ action: "scan", target: "http://x", cve: "CVE-2024" }),
    ).toThrow(/CVE/);
  });

  it("anchors template loading to the repo root when known", () => {
    const args = buildNucleiArgs(
      { action: "scan", target: "http://x", cve: "CVE-2024-39907" },
      { templateDir: "C:/Users/x/nuclei-templates" },
    );
    expect(args).toContain("C:/Users/x/nuclei-templates");
  });

  it("never emits -tl — listing is a filesystem walk now", () => {
    // `nuclei -tl` hangs in v3.2; a search must not fall back to it.
    expect(() => buildNucleiArgs({ action: "search", cve: "CVE-2024-39907" })).toThrow(/-tl/);
  });
});

describe("nuclei output parsing", () => {
  it("parses a fired template into a structured finding", () => {
    // Shape taken from real nuclei -jsonl output.
    const line = JSON.stringify({
      "template-id": "CVE-2023-51467",
      info: {
        name: "Apache OFBiz < 18.12.11 - Remote Code Execution",
        severity: "critical",
        classification: { "cve-id": "CVE-2023-51467" },
      },
      "matched-at": "http://10.0.0.6:8080/webtools/control/xmlrpc",
      "extracted-results": ["uid=0(root)"],
    });
    const findings = parseNucleiOutput(line);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.templateId).toBe("CVE-2023-51467");
    expect(findings[0]?.severity).toBe("critical");
    expect(findings[0]?.matchedAt).toContain("/webtools/");
    expect(findings[0]?.extractedResults).toEqual(["uid=0(root)"]);
    expect(findings[0]?.cveIds).toEqual(["CVE-2023-51467"]);
  });

  it("tolerates banners and truncated lines", () => {
    const raw = [
      "[INF] nuclei engine version 3.2.0",
      '{"template-id":"x","info":{"severity":"low"}}',
      '{"template-id":"y","info":{', // truncated by a timeout mid-write
      "",
    ].join("\n");
    const findings = parseNucleiOutput(raw);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.templateId).toBe("x");
  });

  it("renders findings for the agent", () => {
    const findings: NucleiFinding[] = [
      { templateId: "CVE-x", severity: "high", matchedAt: "http://a/b", extractedResults: ["pw"] },
    ];
    const text = formatFindings(findings);
    expect(text).toContain("CVE-x");
    expect(text).toContain("http://a/b");
    expect(formatFindings([])).toContain("没有模板命中");
  });
});

describe("nuclei cve helpers", () => {
  it("recognizes a CVE id", () => {
    expect(isCveId("CVE-2024-39907")).toBe(true);
    expect(isCveId("cve-2023-51467")).toBe(true);
    expect(isCveId("CVE-2024")).toBe(false);
    expect(isCveId("39907")).toBe(false);
  });

  it("normalizes to upper case", () => {
    expect(normalizeCve(" cve-2024-39907 ")).toBe("CVE-2024-39907");
  });
});

describe("nuclei path detection", () => {
  it("prefers an explicit binary path", () => {
    expect(resolveNucleiBin("D:/tools/nuclei.exe", {})).toBe("D:/tools/nuclei.exe");
  });

  it("honors NUCLEI_BIN when it exists", () => {
    expect(resolveNucleiBin(undefined, { NUCLEI_BIN: "D:/n/nuclei.exe" })).toBe("D:/n/nuclei.exe");
  });

  it("falls back to the bare name so PATH resolution can try", () => {
    expect(resolveNucleiBin(undefined, {})).toBe("nuclei");
  });

  it("resolves the template dir from the env var", () => {
    expect(resolveTemplateDir(undefined, { NUCLEI_TEMPLATES: "D:/t" })).toBe("D:/t");
  });
});

/**
 * A throwaway template repository laid out like the real one
 * (`http/cves/<year>/CVE-*.yaml`), so the filesystem search is exercised
 * against real files rather than a mocked runner.
 *
 * Built once for the whole file and torn down in the file-level `afterAll`:
 * both the `searchTemplates` unit tests and the tool-level test need it, and
 * a per-describe lifecycle would delete it out from under the later one.
 */
let templateRoot: string;

function buildTemplateRepo(): string {
  const root = mkdtempSync(join(tmpdir(), "nuclei-tpl-"));
  const write = (rel: string, body: string): void => {
    const full = join(root, rel);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, body, "utf8");
  };
  write(
    "http/cves/2023/CVE-2023-51467.yaml",
    "id: CVE-2023-51467\ntags: cve,apache,ofbiz\n",
  );
  write(
    "http/cves/2024/CVE-2024-39907.yaml",
    "id: CVE-2024-39907\ntags: cve,1panel\n",
  );
  write("http/misconfiguration/apache-druid.yaml", "id: apache-druid\ntags: apache,druid\n");
  write("network/detection/redis-unauth.yaml", "id: redis-unauth\ntags: redis\n");
  return root;
}

describe("nuclei template search", () => {
  beforeEach(() => {
    templateRoot = buildTemplateRepo();
  });
  afterEach(() => {
    if (templateRoot) rmSync(templateRoot, { recursive: true, force: true });
  });

  /** Repo-relative, forward-slashed — the form `-t` takes back. */
  const relPaths = (hits: string[]): string[] =>
    hits.map((h) => relative(templateRoot, h).replace(/\\/g, "/"));

  it("finds a template by CVE id from the filename", () => {
    const hits = searchTemplates(templateRoot, { cve: "cve-2023-51467" });
    expect(hits).toHaveLength(1);
    expect(relPaths(hits)[0]).toBe("http/cves/2023/CVE-2023-51467.yaml");
  });

  it("finds templates by tag from the template body", () => {
    const hits = searchTemplates(templateRoot, { tags: ["apache"] });
    const rel = hits.map((h) => relative(templateRoot, h).replace(/\\/g, "/"));
    expect(rel).toContain("http/cves/2023/CVE-2023-51467.yaml");
    expect(rel).toContain("http/misconfiguration/apache-druid.yaml");
    // redis has nothing to do with apache
    expect(rel).not.toContain("network/detection/redis-unauth.yaml");
  });

  it("finds a template by a free filename fragment", () => {
    const hits = searchTemplates(templateRoot, { match: "druid" });
    expect(hits).toHaveLength(1);
    expect(hits[0]).toContain("apache-druid.yaml");
  });

  it("returns nothing for an unknown CVE", () => {
    expect(searchTemplates(templateRoot, { cve: "CVE-1999-0001" })).toEqual([]);
  });

  it("honours the result limit", () => {
    const hits = searchTemplates(templateRoot, { tags: ["apache"] }, { limit: 1 });
    expect(hits).toHaveLength(1);
  });
});

/**
 * Tool-level behaviour, with the process runner injected so nothing is spawned.
 */
describe("nuclei tool", () => {
  let db: Database;
  let repos: ReturnType<typeof createSqliteRepositories>;
  let graph: GraphService;
  // The tool-level search test needs a real repo of its own: the previous
  // describe tears its copy down in `afterEach`.
  let toolTemplateRoot: string;

  beforeEach(() => {
    db = new Database(":memory:");
    repos = createSqliteRepositories(db);
    graph = new GraphService(repos);
    toolTemplateRoot = buildTemplateRepo();
  });

  afterEach(() => {
    rmSync(toolTemplateRoot, { recursive: true, force: true });
  });

  const setup = () => {
    const project = graph.createProject("P");
    const task = graph.createTask({
      projectId: project.id,
      title: "c-09",
      origin: "o",
      externalId: "c-09",
      goals: [],
    });
    return { project, task };
  };

  const stubExecutor = (
    stdout: string,
    calls: Array<{ args: string[] }> = [],
    exitCode = 0,
  ): NucleiExecutor => {
    return async ({ args }) => {
      calls.push({ args });
      return { stdout, stderr: "", exitCode };
    };
  };

  it("records fired templates as Facts through the main agent", async () => {
    const { task } = setup();
    const recorded: NucleiFinding[][] = [];
    const tool = createNucleiTool({
      graph,
      taskId: task.id,
      cwd: ".",
      executor: stubExecutor(
        JSON.stringify({
          "template-id": "CVE-2023-51467",
          info: { name: "OFBiz RCE", severity: "critical" },
          "matched-at": "http://x/webtools",
        }),
      ),
      recordFindings: (findings) => {
        recorded.push(findings);
        for (const finding of findings) {
          graph.addFact({
            taskId: task.id,
            content: `nuclei 模板 ${finding.templateId} 命中`,
            path: "recon/c-09/nuclei",
            origin: "agent",
          });
        }
      },
    });

    const result = await tool.execute(
      "c1",
      { action: "scan", target: "http://x", cve: "CVE-2023-51467" },
      undefined,
      undefined,
      undefined as never,
    );

    expect(recorded).toHaveLength(1);
    expect(recorded[0]?.[0]?.templateId).toBe("CVE-2023-51467");
    expect(graph.listFacts(task.id).some((f) => f.content.includes("CVE-2023-51467"))).toBe(true);
    expect((result.content[0] as { text: string }).text).toContain("命中");
  });

  it("errors cleanly when the request would be a full sweep", async () => {
    const { task } = setup();
    const tool = createNucleiTool({
      graph,
      taskId: task.id,
      cwd: ".",
      executor: stubExecutor(""),
    });
    const result = await tool.execute(
      "c1",
      { action: "scan", target: "http://x" },
      undefined,
      undefined,
      undefined as never,
    );
    expect(result.isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toContain("全量模板库");
  });

  it("lists matching templates for a search without spawning nuclei", async () => {
    const { task } = setup();
    const calls: Array<{ args: string[] }> = [];
    const tool = createNucleiTool({
      graph,
      taskId: task.id,
      cwd: ".",
      templateDir: toolTemplateRoot,
      // If search ever spawned the process this would record a call and the
      // assertion below would fail.
      executor: stubExecutor("", calls),
    });
    const result = await tool.execute(
      "c1",
      { action: "search", cve: "CVE-2023-51467" },
      undefined,
      undefined,
      undefined as never,
    );
    const text = (result.content[0] as { text: string }).text;
    expect(text).toContain("http/cves/2023/CVE-2023-51467.yaml");
    expect(text).not.toContain(toolTemplateRoot); // reported relative to the repo root
    expect(result.isError).toBeFalsy();
    expect(calls).toHaveLength(0);
  });

  it("errors with a fix when the template repo is missing", async () => {
    const { task } = setup();
    const tool = createNucleiTool({
      graph,
      taskId: task.id,
      cwd: ".",
      templateDir: join(toolTemplateRoot, "does-not-exist"),
      executor: stubExecutor(""),
    });
    const result = await tool.execute(
      "c1",
      { action: "search", cve: "CVE-2023-51467" },
      undefined,
      undefined,
      undefined as never,
    );
    expect(result.isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toContain("NUCLEI_TEMPLATES");
  });

  it("reports an execution failure without throwing", async () => {
    const { task } = setup();
    const tool = createNucleiTool({
      graph,
      taskId: task.id,
      cwd: ".",
      executor: async () => {
        throw new Error("ENOENT: nuclei not found");
      },
    });
    const result = await tool.execute(
      "c1",
      { action: "scan", target: "http://x", tags: ["apache"] },
      undefined,
      undefined,
      undefined as never,
    );
    expect(result.isError).toBe(true);
    // The message has to point at the fix, not just fail.
    expect((result.content[0] as { text: string }).text).toContain("NUCLEI_BIN");
  });
});
