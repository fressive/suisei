import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  BRUTE_FORCE_LIST_PATHS,
  BRUTE_FORCE_WORDLIST_TIERS,
  isBruteForceFailure,
  isBruteForceSuccess,
  resolvePasswordSpraySkillDir,
} from "../orchestrator/brute-force.ts";
import { classifyFact } from "../orchestrator/chain-rules.ts";
import { computeCoverage } from "../orchestrator/coverage.ts";
import { buildDiscoverySystemPrompt } from "../agent/prompts.ts";
import { buildPlanPrompt } from "../orchestrator/planner.ts";
import type { Fact, Goal } from "../types.ts";

const INSTALL_WORDLISTS_SCRIPT = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../../../scripts/install-wordlists.sh",
);

const fact = (content: string, path: string): Fact =>
  ({
    id: `f_${content.length}`,
    taskId: "t1",
    content,
    path,
    assetId: null,
    origin: "agent",
    discoveredBy: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    seq: 1,
  }) as Fact;

const goal: Goal = {
  id: "g1",
  taskId: "t1",
  description: "get flag",
  checkerKind: "manual",
  checkerName: null,
  criteria: "",
  createdAt: "2026-01-01T00:00:00.000Z",
  satisfiedAt: null,
} as Goal;

describe("brute-force discipline", () => {
  it("reads a failed brute force as a failure, not a credential", () => {
    for (const content of [
      "SSH 22 admin 用 common-100.txt 爆破失败，共尝试 100 个口令",
      "对 mysql 口令爆破失败，未命中",
      "口令爆破无果",
      "弱口令尝试失败",
      "爆破失败",
      "穷举未命中任何口令",
    ]) {
      expect(isBruteForceFailure(content)).toBe(true);
    }
  });

  it("does not mistake a successful brute force for a failure", () => {
    for (const content of [
      "爆破得到弱口令 admin:ofbiz",
      "在 /login 爆破成功，拿到 admin:ofbiz",
      "找到凭据 admin:ofbiz",
      "开放 80 端口运行 nginx",
      "SQL 注入成功读取 users 表",
    ]) {
      expect(isBruteForceFailure(content)).toBe(false);
    }
    expect(isBruteForceSuccess("爆破得到弱口令 admin:ofbiz")).toBe(true);
  });

  it("stops deriving a credential direction from a failed brute force", () => {
    // The bug this guards: a failed attempt was classified as a credential,
    // so the chain rules told the planner to "use this credential to log in".
    expect(classifyFact(fact("SSH 22 admin 用 common-100.txt 爆破失败", "cred/ssh"))).toBeNull();
    expect(classifyFact(fact("口令爆破无果", "cred/ssh"))).toBeNull();
    // A real credential still derives the direction.
    expect(classifyFact(fact("爆破得到弱口令 admin:ofbiz", "cred/ssh"))).toBe("credential");
  });

  it("keeps login brute force available immediately without evidence gating", () => {
    const report = computeCoverage({
      facts: [],
      possibilities: [],
      goals: [goal],
      category: "web",
    });
    expect(report.untried.map((f) => f.id)).toContain("auth-brute");
    expect(report.untried.map((f) => f.id)).toContain("auth");
  });

  it("does not impose brute-force prohibitions in agent or planner prompts", () => {
    const agent = buildDiscoverySystemPrompt({ taskId: "t1", webAccessEnabled: true });
    const planner = buildPlanPrompt({
      taskId: "t1",
      taskTitle: "x",
      category: "web",
      goals: [goal],
      facts: [],
      possibilities: [],
    } as never);

    expect(agent).toContain(BRUTE_FORCE_LIST_PATHS.passwords);
    expect(agent).toContain("common-100.txt");
    expect(agent).not.toContain("禁止在无明显提示下进行爆破");
    expect(agent).not.toContain("无明确线索时禁止直接使用 10 万级词表");
    expect(planner).not.toContain("禁止在无明显提示下规划爆破方向");
    expect(planner).not.toContain("不得规划 10 万级词表");
    expect(BRUTE_FORCE_WORDLIST_TIERS[0]).toBe("common-100.txt");
  });

  it("maps password tiers in install-wordlists.sh to high-coverage SecLists corpora instead of Xato", () => {
    const script = readFileSync(INSTALL_WORDLISTS_SCRIPT, "utf-8");

    expect(script).not.toContain("xato-net-10-million-passwords");
    expect(script).toContain(
      "passwords common-100.txt Passwords/Common-Credentials/2025-199_most_used_passwords.txt",
    );
    expect(script).toContain(
      "passwords common-1k.txt Passwords/Honeypot-Captures/SSH-passwords_1000_14d_2026-08_LureScope.txt",
    );
    expect(script).toContain(
      "passwords common-10k.txt Passwords/Common-Credentials/Pwdb_top-10000.txt",
    );
    expect(script).toContain(
      "passwords common-100k.txt Passwords/Common-Credentials/Pwdb_top-100000.txt",
    );
    expect(script).toContain(
      "passwords chinese-top1k.txt Passwords/Common-Credentials/Language-Specific/Chinese-common-password-list-top-1000.txt",
    );
    expect(script).toContain(
      "passwords chinese-top100k.txt Passwords/Common-Credentials/Language-Specific/Chinese-common-password-list-top-100000.txt",
    );
    expect(script).toContain(
      "passwords honeypot-multi.txt Passwords/Honeypot-Captures/multiplesources-passwords-fabian-fingerle.de.txt",
    );
  });

  it("mounts password-spray-fuzz skill and generates Product@xxx, person-name mutations, template transfers, and spray-ordered pairs", () => {
    const skillDir = resolvePasswordSpraySkillDir();
    expect(skillDir).toBeDefined();
    const skillDoc = readFileSync(join(skillDir!, "SKILL.md"), "utf-8");
    expect(skillDoc).toContain("name: password-spray-fuzz");
    expect(skillDoc).toContain("产品名/组件名@xxx");
    expect(skillDoc).toContain("人名 × Password1k");

    const scriptPath = join(skillDir!, "scripts", "cred_fuzz_gen.py");
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-spray-gen-"));
    try {
      const outPw = join(tempDir, "passwords.txt");
      const outPairs = join(tempDir, "spray_pairs.txt");
      execFileSync("python3", [
        scriptPath,
        "--users",
        "admin,zhangsan,bob",
        "--products",
        "dify,tsec",
        "--years",
        "2025,2026",
        "--known-passwords",
        "Alice@2025!",
        "--tier",
        "none",
        "--out-passwords",
        outPw,
        "--out-pairs",
        outPairs,
      ]);

      const passwords = readFileSync(outPw, "utf-8").splitlines
        ? []
        : readFileSync(outPw, "utf-8").trim().split("\n");
      const pairs = readFileSync(outPairs, "utf-8").trim().split("\n");

      // Product@xxx mutations
      expect(passwords).toContain("Dify@123");
      expect(passwords).toContain("dify@123");
      expect(passwords).toContain("Dify@2025!");
      expect(passwords).toContain("Tsec@2026");

      // Person-name mutations
      expect(passwords).toContain("zhangsan123");
      expect(passwords).toContain("Zhangsan@2025");
      expect(passwords).toContain("zhangsan@dify");

      // Known password template transfer (`Alice@2025!` -> `Zhangsan@2025!`, `Bob@2025!`, `Admin@2025!`)
      expect(passwords).toContain("Zhangsan@2025!");
      expect(passwords).toContain("Bob@2025!");
      expect(passwords).toContain("Admin@2025!");

      // Spray order: round-robins across users first instead of exhausting all passwords on `admin`
      expect(pairs[0]?.startsWith("admin:")).toBe(true);
      expect(pairs[1]?.startsWith("zhangsan:")).toBe(true);
      expect(pairs[2]?.startsWith("bob:")).toBe(true);
      expect(pairs).toContain("zhangsan:Dify@123");
      expect(pairs).toContain("bob:Bob@2025!");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
