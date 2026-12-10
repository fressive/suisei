import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { createSubagentSession } from "../agent/pi-runtime.ts";
import { selectOnDemandSkills } from "../orchestrator/skill-loader.ts";
import type { VulnerabilityIntelPlugin } from "../plugins/types.ts";
import type { Asset, Fact } from "../types.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");

function makeFact(path: string, content: string): Fact {
  return {
    id: `fact_${path}`,
    taskId: "t1",
    content,
    path,
    assetId: null,
    origin: "subagent",
    discoveredBy: "agent_1",
    createdAt: "2026-11-25T00:00:00.000Z",
    seq: 1,
  };
}

function makeAsset(name: string, meta: Record<string, unknown> = {}): Asset {
  return {
    id: `asset_${name}`,
    projectId: "p1",
    taskId: "t1",
    kind: "host",
    name,
    meta,
    state: "alive",
  };
}

const ALL_BUILTIN_SKILL_NAMES = readdirSync(join(REPO_ROOT, "skills"), { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .sort();

describe("unified Pi native skill loading (available_skills)", () => {
  it("mounts all built-in skills cleanly into additionalSkillPaths for non-binary tasks and keeps extraReadOnlyPaths complete", () => {
    expect(ALL_BUILTIN_SKILL_NAMES.length).toBeGreaterThanOrEqual(9);
    expect(ALL_BUILTIN_SKILL_NAMES).toContain("asset-discovery");
    expect(ALL_BUILTIN_SKILL_NAMES).toContain("ghost-bits-cast-attack");
    expect(ALL_BUILTIN_SKILL_NAMES).toContain("java-deserialization");
    expect(ALL_BUILTIN_SKILL_NAMES).toContain("php-exploits");
    expect(ALL_BUILTIN_SKILL_NAMES).toContain("linux-exploit-suggester");
    expect(ALL_BUILTIN_SKILL_NAMES).toContain("ocr");
    expect(ALL_BUILTIN_SKILL_NAMES).not.toContain("captcha-solver");
    expect(ALL_BUILTIN_SKILL_NAMES).not.toContain("solve-kb");
    expect(ALL_BUILTIN_SKILL_NAMES).not.toContain("hack");
    expect(ALL_BUILTIN_SKILL_NAMES).not.toContain("api-sec");
    expect(ALL_BUILTIN_SKILL_NAMES).not.toContain("business-logic-vulnerabilities");
    expect(ALL_BUILTIN_SKILL_NAMES).not.toContain("windows-privilege-escalation");

    const selection = selectOnDemandSkills({
      category: "web",
      possibility: { description: "探测 /api/search 的 SQLi 报错注入", path: "vuln/sqli" },
      facts: [makeFact("__origin__", "A search API exposes threat intel")],
      assets: [makeAsset("10.0.177.1:80")],
      taskOrigin: "A search API exposes threat intel",
      repoRoot: REPO_ROOT,
    });

    expect([...selection.mountedBuiltinNames].sort()).toEqual(ALL_BUILTIN_SKILL_NAMES);
    expect(selection.additionalSkillPaths).toHaveLength(ALL_BUILTIN_SKILL_NAMES.length);
    expect(selection.extraReadOnlyPaths).toHaveLength(ALL_BUILTIN_SKILL_NAMES.length);
  });

  it("falls back to containerSkillsRoot when repoRoot has no skills directory (Docker runtime layout)", () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "suisei-docker-layout-"));
    try {
      const appDir = join(tempRoot, "app");
      const containerSkills = join(tempRoot, "suisei-skills");
      mkdirSync(appDir, { recursive: true });
      mkdirSync(join(containerSkills, "config-path-fuzz"), { recursive: true });
      writeFileSync(
        join(containerSkills, "config-path-fuzz", "SKILL.md"),
        "---\nname: config-path-fuzz\ndescription: Config fuzzing\n---\n",
        "utf8",
      );

      const selection = selectOnDemandSkills({
        category: "pentest",
        possibility: { description: "Blind file read", path: "cred/lateral" },
        facts: [],
        assets: [],
        repoRoot: appDir,
        containerSkillsRoot: containerSkills,
      });

      expect(selection.mountedBuiltinNames).toContain("config-path-fuzz");
      expect(selection.additionalSkillPaths).toContain(join(containerSkills, "config-path-fuzz"));
      expect(selection.extraReadOnlyPaths).toContain(join(containerSkills, "config-path-fuzz"));
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("mounts category-supported intel plugin skills natively via additionalSkillPaths", () => {
    const webOnlyPlugin: VulnerabilityIntelPlugin = {
      name: "vollection",
      label: "Vollection",
      description: "CVE lookup",
      isActive: () => true,
      supportsCategory: (cat) => cat !== "binary" && cat !== "reverse" && cat !== "pwn",
      getSkillPaths: () => ["/tmp/vollection/SKILL.md"],
      getReadOnlyPaths: () => ["/tmp/vollection"],
    };

    const webSel = selectOnDemandSkills({
      category: "web",
      possibility: { description: "首页探测", path: "recon/init" },
      facts: [makeFact("__origin__", "Simple portal")],
      assets: [makeAsset("10.0.177.1:80")],
      intelPlugins: [webOnlyPlugin],
      repoRoot: REPO_ROOT,
    });
    expect(webSel.additionalSkillPaths).toContain("/tmp/vollection/SKILL.md");
    expect(webSel.extraReadOnlyPaths).toContain("/tmp/vollection");

    const binSel = selectOnDemandSkills({
      category: "binary",
      possibility: { description: "逆向分析二进制文件", path: "reverse/elf" },
      facts: [makeFact("__origin__", "Reverse the ELF binary")],
      assets: [],
      intelPlugins: [webOnlyPlugin],
      repoRoot: REPO_ROOT,
    });
    expect(binSel.additionalSkillPaths).not.toContain("/tmp/vollection/SKILL.md");
  });

  it("excludes Web built-in skills on binary tasks and mounts linux-exploit-suggester only on privesc/foothold signals", () => {
    const binaryReverse = selectOnDemandSkills({
      category: "binary",
      possibility: { description: "逆向分析 VM 字节码与混淆密钥表", path: "reverse/vm" },
      facts: [makeFact("__origin__", "Reverse the ELF binary")],
      assets: [],
      repoRoot: REPO_ROOT,
    });
    expect(binaryReverse.mountedBuiltinNames).toEqual([]);
    expect(binaryReverse.additionalSkillPaths).toEqual([]);
    expect(binaryReverse.extraReadOnlyPaths).toHaveLength(ALL_BUILTIN_SKILL_NAMES.length);

    const binaryPrivesc = selectOnDemandSkills({
      category: "pwn",
      possibility: { description: "已拿低权限 www-data shell，枚举 SUID 与内核提权路径", path: "privesc/local" },
      facts: [makeFact("exploit/rce", "RCE id=33(www-data)")],
      assets: [],
      repoRoot: REPO_ROOT,
    });
    expect(binaryPrivesc.mountedBuiltinNames).toEqual([
      "linux-exploit-suggester",
    ]);
  });

  it("renders mounted skills into Pi <available_skills> without a redundant load_skill tool and blocks ambient noise", async () => {
    const tempWs = mkdtempSync(join(tmpdir(), "suisei-unified-skills-"));
    try {
      const ambientDir = join(tempWs, ".pi", "skills", "ambient-noise");
      mkdirSync(ambientDir, { recursive: true });
      writeFileSync(
        join(ambientDir, "SKILL.md"),
        "---\nname: ambient-noise\ndescription: Should not be loaded automatically\n---\n\nNoise\n",
        "utf8",
      );

      const selection = selectOnDemandSkills({
        category: "web",
        possibility: { description: "Web recon", path: "recon/web" },
        facts: [],
        assets: [],
        repoRoot: REPO_ROOT,
      });

      const handle = await createSubagentSession({
        cwd: tempWs,
        enableWebAccess: false,
        disableAmbientSkills: true,
        additionalSkillPaths: selection.additionalSkillPaths,
      });
      try {
        const names = handle.session.resourceLoader.getSkills().skills.map((s) => s.name).sort();
        expect(names).toEqual(ALL_BUILTIN_SKILL_NAMES);
        expect(names).not.toContain("ambient-noise");
        expect(handle.session.systemPrompt).toContain("<available_skills>");
        expect(handle.session.systemPrompt).not.toContain("load_skill");
      } finally {
        handle.dispose();
      }
    } finally {
      rmSync(tempWs, { recursive: true, force: true });
    }
  });

  it("matches recommendedSkills strictly from branch possibility without leaking historical JWT/RCE scope facts", () => {
    const fileReadMatch = selectOnDemandSkills({
      category: "pentest",
      possibility: {
        description: "Exploit arbitrary file read primitive when directory listing is blocked",
        path: "file/read",
      },
      facts: [makeFact("cred/other", "unrelated branch mentions password spray hydra")],
      scopedFacts: [
        makeFact("exploit/jwt-forge", "JWT secret cracked, obtained JWT token"),
        makeFact("negative/surface/internal", "returned header-only JWT"),
      ],
      assets: [],
      repoRoot: REPO_ROOT,
    });
    expect(fileReadMatch.recommendedSkills.map((s) => s.name)).toEqual(["config-path-fuzz"]);
    expect(fileReadMatch.recommendedSkills[0]!.skillMdPath).toContain("config-path-fuzz/SKILL.md");

    const unrelatedWithJwtHistory = selectOnDemandSkills({
      category: "web",
      possibility: {
        description: "Parse /captcha.bmp and test /verify code validation bypass",
        path: "surface/captcha",
      },
      facts: [],
      scopedFacts: [
        makeFact("surface/auth", "Issued HS256 JWT token"),
        makeFact("negative/surface/jwt", "JWT endpoint ruled out"),
      ],
      assets: [],
      repoRoot: REPO_ROOT,
    });
    expect(unrelatedWithJwtHistory.recommendedSkills.map((s) => s.name)).toEqual(["ocr"]);

    const tokenCarrierMatch = selectOnDemandSkills({
      category: "pentest",
      possibility: {
        description: "Fuzz which Header or Cookie consumes the leaked API Token across endpoints",
        path: "auth/token-probe",
      },
      facts: [],
      assets: [],
      repoRoot: REPO_ROOT,
    });
    expect(tokenCarrierMatch.recommendedSkills.map((s) => s.name)).toEqual(["token-usage-fuzz"]);

    const explicitMention = selectOnDemandSkills({
      category: "web",
      possibility: {
        description: "Run structured probing following password-spray-fuzz guidelines",
        path: "auth/login",
      },
      facts: [],
      assets: [],
      repoRoot: REPO_ROOT,
    });
    expect(explicitMention.recommendedSkills.map((s) => s.name)).toContain("password-spray-fuzz");

    const javaJndiMatch = selectOnDemandSkills({
      category: "web",
      possibility: {
        description: "Test BeanFactory ResourceRef via JNDI LDAP callback and Jolokia MBeanFactory",
        path: "exploit/jndi/beanfactory",
      },
      facts: [],
      assets: [],
      repoRoot: REPO_ROOT,
    });
    expect(javaJndiMatch.recommendedSkills.map((s) => s.name)).toContain("java-deserialization");

    for (const description of [
      "Spring Boot Actuator /actuator/jolokia/list MBeanFactory createStandardContext",
      "需要 javac 编译自定义 ObjectFactory 并打包 jar",
      "ysoserial-net 生成 .NET 反序列化 gadget",
      "rmg scan 摸清 RMI 服务后 serdump 解析字节流",
      "LDAPS ResourceRef BeanFactory 回连",
    ]) {
      const signal = selectOnDemandSkills({
        category: "web",
        possibility: { description, path: "exploit/rce" },
        facts: [],
        assets: [],
        repoRoot: REPO_ROOT,
      });
      expect(signal.recommendedSkills.map((s) => s.name), description).toContain("java-deserialization");
    }

    // The branch itself carries no signal for any built-in skill; the JWT in
    // scopedFacts must not pull one in. (A branch that *does* mention a
    // covered surface — e.g. SQLi → web-exploitation — legitimately matches.)
    const noMatch = selectOnDemandSkills({
      category: "web",
      possibility: { description: "Check /api/items sorting parameter behaviour", path: "surface/api-items" },
      facts: [],
      scopedFacts: [makeFact("surface/auth", "HS256 JWT observed earlier")],
      assets: [],
      repoRoot: REPO_ROOT,
    });
    expect(noMatch.recommendedSkills).toEqual([]);
  });
});
