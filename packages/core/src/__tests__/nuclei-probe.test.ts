import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const NUCLEI_PROBE_SCRIPT = join(
  REPO_ROOT,
  "skills/asset-discovery/scripts/nuclei_probe.py",
);

describe("nuclei_probe.py lightweight wrapper", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  function setupMockNuclei(behavior: "jsonl" | "capture" = "jsonl") {
    const dir = mkdtempSync(join(tmpdir(), "suisei-nuclei-test-"));
    tempDirs.push(dir);
    const templatesDir = join(dir, "templates");
    for (const sub of [
      "http/technologies",
      "http/exposed-panels",
      "http/exposures",
      "http/cves",
      "http/vulnerabilities",
      "http/misconfiguration",
      "http/default-logins",
      "network/cves",
    ]) {
      mkdirSync(join(templatesDir, sub), { recursive: true });
    }
    writeFileSync(join(templatesDir, ".nuclei-ignore"), "# ignore\n", "utf-8");

    const argsLog = join(dir, "invoked.json");
    const mockBin = join(dir, "nuclei");
    const script =
      behavior === "jsonl"
        ? `#!/usr/bin/env python3
import json, os, sys
open(${JSON.stringify(argsLog)}, "w").write(json.dumps({
  "argv": sys.argv[1:],
  "home": os.environ.get("HOME"),
  "http_proxy": os.environ.get("HTTP_PROXY"),
  "https_proxy": os.environ.get("HTTPS_PROXY"),
}))
print(json.dumps({
  "template-id": "apache-ofbiz-detect",
  "info": {"name": "Apache OFBiz Detect", "severity": "info", "tags": ["tech", "ofbiz"]},
  "matched-at": "http://10.0.0.5:8080/",
  "extracted-results": ["18.12.10"],
}))
print(json.dumps({
  "template-id": "apache-ofbiz-detect",
  "info": {"name": "Apache OFBiz Detect", "severity": "info", "tags": ["tech", "ofbiz"]},
  "matched-at": "http://10.0.0.5:8080/",
  "extracted-results": ["18.12.10"],
}))
print(json.dumps({
  "template-id": "CVE-2024-38856",
  "info": {
    "name": "Apache OFBiz RCE",
    "severity": "critical",
    "tags": "cve,cve2024,ofbiz,rce",
    "classification": {"cve-id": ["CVE-2024-38856"]}
  },
  "matched-at": "http://10.0.0.5:8080/webtools/control/main/ProgramExport",
  "matcher-name": "rce-eval",
}))
`
        : `#!/usr/bin/env python3
import json, os, sys
open(${JSON.stringify(argsLog)}, "w").write(json.dumps({"argv": sys.argv[1:]}))
`;
    writeFileSync(mockBin, script, "utf-8");
    chmodSync(mockBin, 0o755);
    return { dir, templatesDir, mockBin, argsLog };
  }

  it("enforces safe offline/sandbox flags, strips proxies by default, and deduplicates JSONL output", () => {
    const { dir, templatesDir, mockBin, argsLog } = setupMockNuclei("jsonl");
    const outFile = join(dir, "artifacts/nuclei_tech.json");

    const stdout = execFileSync(
      "python3",
      [
        NUCLEI_PROBE_SCRIPT,
        "http://10.0.0.5:8080/",
        "--mode",
        "tech",
        "--templates-dir",
        templatesDir,
        "--nuclei-bin",
        mockBin,
        "--out",
        outFile,
      ],
      {
        encoding: "utf-8",
        env: {
          ...process.env,
          HTTP_PROXY: "http://127.0.0.1:7890",
          HTTPS_PROXY: "http://127.0.0.1:7890",
        },
      },
    );

    const report = JSON.parse(stdout);
    expect(report.ok).toBe(true);
    expect(report.findingCount).toBe(2);
    expect(report.findings[0]).toMatchObject({
      templateId: "apache-ofbiz-detect",
      severity: "info",
      extracted: ["18.12.10"],
    });
    expect(report.findings[1]).toMatchObject({
      templateId: "CVE-2024-38856",
      severity: "critical",
      cveIds: ["CVE-2024-38856"],
    });
    expect(existsSync(outFile)).toBe(true);

    const invoked = JSON.parse(readFileSync(argsLog, "utf-8"));
    expect(invoked.argv).toContain("-duc");
    expect(invoked.argv).toContain("-ni");
    expect(invoked.argv).toContain("-nc");
    expect(invoked.argv).toContain("-jsonl");
    expect(invoked.argv).toContain(join(templatesDir, "http/technologies"));
    expect(invoked.argv).toContain(join(templatesDir, "http/exposed-panels"));
    expect(invoked.http_proxy).toBeNull();
    expect(invoked.https_proxy).toBeNull();
    expect(invoked.home).not.toBe(process.env["HOME"]);
  });

  it("refuses blind full CVE scans unless --id or --tags is explicitly provided", () => {
    const { templatesDir, mockBin } = setupMockNuclei("capture");

    let failed = false;
    let out = "";
    try {
      execFileSync(
        "python3",
        [
          NUCLEI_PROBE_SCRIPT,
          "http://10.0.0.5:8080/",
          "--mode",
          "cve",
          "--templates-dir",
          templatesDir,
          "--nuclei-bin",
          mockBin,
        ],
        { encoding: "utf-8" },
      );
    } catch (err) {
      failed = true;
      out = String((err as { stdout?: string }).stdout ?? "");
    }
    expect(failed).toBe(true);
    const parsed = JSON.parse(out);
    expect(parsed.ok).toBe(false);
    expect(parsed.error).toContain("blind full CVE scans are disallowed");

    const okOut = execFileSync(
      "python3",
      [
        NUCLEI_PROBE_SCRIPT,
        "http://10.0.0.5:8080/",
        "--mode",
        "cve",
        "--tags",
        "ofbiz",
        "--id",
        "CVE-2024-38856",
        "--proxy",
        "http://127.0.0.1:18080",
        "--templates-dir",
        templatesDir,
        "--nuclei-bin",
        mockBin,
      ],
      { encoding: "utf-8" },
    );
    expect(JSON.parse(okOut).ok).toBe(true);

    const vulnsOut = execFileSync(
      "python3",
      [
        NUCLEI_PROBE_SCRIPT,
        "http://10.0.0.5:8080/",
        "--mode",
        "vulns",
        "--tags",
        "ofbiz",
        "--templates-dir",
        templatesDir,
        "--nuclei-bin",
        mockBin,
      ],
      { encoding: "utf-8" },
    );
    expect(JSON.parse(vulnsOut).ok).toBe(true);
  });
});
