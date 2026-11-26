import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { createSubagentSession } from "../agent/pi-runtime.ts";
import { createLoadSkillTool, selectOnDemandSkills } from "../orchestrator/skill-loader.ts";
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

describe("on-demand skill loading (skill 按需加载)", () => {
  it("mounts zero built-in skills on generic Web SQLi recon and defers them to load_skill", () => {
    const selection = selectOnDemandSkills({
      category: "web",
      possibility: { description: "探测 /api/search 的 SQLi 报错注入", path: "vuln/sqli" },
      facts: [makeFact("__origin__", "A search API exposes threat intel")],
      assets: [makeAsset("10.0.177.1:80")],
      taskOrigin: "A search API exposes threat intel",
      repoRoot: REPO_ROOT,
    });

    expect(selection.mountedBuiltinNames).toEqual([]);
    expect(selection.additionalSkillPaths).toEqual([]);
    expect(selection.deferredSkills.map((s) => s.name).sort()).toEqual([
      "asset-discovery",
      "captcha-solver",
      "config-path-fuzz",
      "linux-exploit-suggester",
      "password-spray-fuzz",
      "pivot-http-proxy",
      "token-usage-fuzz",
      "web-path-discovery",
    ]);
    expect(selection.extraReadOnlyPaths).toHaveLength(8);
  });

  it("mounts password-spray-fuzz only when auth/credential/spray signals exist", () => {
    const selection = selectOnDemandSkills({
      category: "web",
      possibility: { description: "对 /login 管理后台尝试常见员工用户名弱口令喷洒", path: "auth/login" },
      facts: [makeFact("recon/routes", "存在 /api/login 登录表单，用户名列表: alice, bob")],
      assets: [makeAsset("10.0.177.1:80")],
      repoRoot: REPO_ROOT,
    });

    expect(selection.mountedBuiltinNames).toEqual(["password-spray-fuzz"]);
    expect(selection.deferredSkills.map((s) => s.name).sort()).toEqual([
      "asset-discovery",
      "captcha-solver",
      "config-path-fuzz",
      "linux-exploit-suggester",
      "pivot-http-proxy",
      "token-usage-fuzz",
      "web-path-discovery",
    ]);

    // Non-auth injection track must NOT pre-mount password-spray-fuzz even when login/admin appear in recon facts.
    const injSelection = selectOnDemandSkills({
      category: "web",
      possibility: { description: "排查签名渲染的模板与占位符注入", path: "inj/ssti-signature" },
      facts: [
        makeFact("recon/routes", "存在 /login 表单，/admin 需要 operator，可见用户 admin, guest"),
      ],
      assets: [makeAsset("10.0.177.1:80")],
      repoRoot: REPO_ROOT,
    });
    expect(injSelection.mountedBuiltinNames).not.toContain("password-spray-fuzz");
    expect(injSelection.deferredSkills.some((s) => s.name === "password-spray-fuzz")).toBe(true);
  });

  it("mounts captcha-solver only when CAPTCHA/OCR signals exist", () => {
    const selection = selectOnDemandSkills({
      category: "web",
      possibility: { description: "识别 /captcha.bmp 并完成优惠券校验", path: "recon/captcha" },
      facts: [makeFact("recon/routes", "GET /captcha.bmp 返回 5x7 点阵验证码")],
      assets: [makeAsset("10.0.177.0:3000")],
      repoRoot: REPO_ROOT,
    });

    expect(selection.mountedBuiltinNames).toEqual(["captcha-solver"]);
  });

  it("mounts linux-exploit-suggester only when foothold/RCE/privesc signals exist", () => {
    const binaryReverse = selectOnDemandSkills({
      category: "binary",
      possibility: { description: "逆向分析 VM 字节码与混淆密钥表", path: "reverse/vm" },
      facts: [makeFact("__origin__", "Reverse the ELF binary")],
      assets: [],
      repoRoot: REPO_ROOT,
    });
    expect(binaryReverse.mountedBuiltinNames).toEqual([]);

    const privesc = selectOnDemandSkills({
      category: "pentest",
      possibility: { description: "已拿低权限 www-data shell，枚举 SUID 与内核提权路径", path: "privesc/web" },
      facts: [makeFact("exploit/rce", "RCE id=33(www-data)")],
      assets: [makeAsset("10.0.177.1:80")],
      repoRoot: REPO_ROOT,
    });
    expect(privesc.mountedBuiltinNames).toContain("linux-exploit-suggester");
  });

  it("defers intel plugin skill path until component/CVE/fingerprint signals appear", () => {
    const fakePlugin: VulnerabilityIntelPlugin = {
      name: "vollection",
      label: "Vollection",
      description: "CVE lookup",
      isActive: () => true,
      getSkillPaths: () => ["/tmp/vollection/SKILL.md"],
      getReadOnlyPaths: () => ["/tmp/vollection"],
    };

    const early = selectOnDemandSkills({
      category: "web",
      possibility: { description: "首页探测", path: "recon/init" },
      facts: [makeFact("__origin__", "Simple portal")],
      assets: [makeAsset("10.0.177.1:80")],
      intelPlugins: [fakePlugin],
      repoRoot: REPO_ROOT,
    });
    expect(early.additionalSkillPaths).not.toContain("/tmp/vollection/SKILL.md");
    expect(early.extraReadOnlyPaths).toContain("/tmp/vollection");

    const identified = selectOnDemandSkills({
      category: "web",
      possibility: { description: "排查组件历史 CVE", path: "vuln/cve" },
      facts: [makeFact("recon/fp", "Apache OFBiz 18.12.10")],
      assets: [makeAsset("10.0.177.1:80", { product: "OFBiz", version: "18.12.10" })],
      intelPlugins: [fakePlugin],
      repoRoot: REPO_ROOT,
    });
    expect(identified.additionalSkillPaths).toContain("/tmp/vollection/SKILL.md");
  });

  it("loads a deferred skill via load_skill tool and exposes its references/ and scripts/", async () => {
    const selection = selectOnDemandSkills({
      category: "web",
      possibility: { description: "探测 /api/search", path: "vuln/sqli" },
      facts: [],
      assets: [],
      repoRoot: REPO_ROOT,
    });

    const tool = createLoadSkillTool({
      skills: selection.deferredSkills,
      cwd: REPO_ROOT,
    });

    const res = await tool.execute("tc_skill", { name: "password-spray-fuzz" } as never, undefined as never, undefined as never);
    expect(res.isError).not.toBe(true);
    const text = (res.content[0] as { text: string }).text;
    expect(text).toContain("password-spray-fuzz");
    expect(text).toContain("references/ssh-pacing.md");
    expect(text).toContain("cred_fuzz_gen.py");

    const tokRes = await tool.execute("tc_token", { name: "token-usage-fuzz" } as never, undefined as never, undefined as never);
    expect(tokRes.isError).not.toBe(true);
    const tokText = (tokRes.content[0] as { text: string }).text;
    expect(tokText).toContain("token-usage-fuzz");
    expect(tokText).toContain("references/token-formats.md");
    expect(tokText).toContain("ffuf");

    const pathRes = await tool.execute("tc_path", { name: "web-path-discovery" } as never, undefined as never, undefined as never);
    expect(pathRes.isError).not.toBe(true);
    const pathText = (pathRes.content[0] as { text: string }).text;
    expect(pathText).toContain("web-path-discovery");
    expect(pathText).toContain("references/ffuf-templates.md");
    expect(pathText).toContain("ffuf");

    const assetRes = await tool.execute("tc_asset", { name: "asset-discovery" } as never, undefined as never, undefined as never);
    expect(assetRes.isError).not.toBe(true);
    const assetText = (assetRes.content[0] as { text: string }).text;
    expect(assetText).toContain("asset-discovery");
    expect(assetText).toContain("references/fingerprints.md");
    expect(assetText).toContain("asset_fingerprint.py");

    const pivotRes = await tool.execute("tc_pivot", { name: "pivot-http-proxy" } as never, undefined as never, undefined as never);
    expect(pivotRes.isError).not.toBe(true);
    const pivotText = (pivotRes.content[0] as { text: string }).text;
    expect(pivotText).toContain("pivot-http-proxy");
    expect(pivotText).toContain("references/relay-backends.md");
    expect(pivotText).toContain("pivot_proxy.py");

    const cfgRes = await tool.execute("tc_cfg", { name: "config-path-fuzz" } as never, undefined as never, undefined as never);
    expect(cfgRes.isError).not.toBe(true);
    const cfgText = (cfgRes.content[0] as { text: string }).text;
    expect(cfgText).toContain("config-path-fuzz");
    expect(cfgText).toContain("config_path_gen.py");
  });

  it("mounts pivot-http-proxy and config-path-fuzz on matching signals while keeping asset-discovery and binary clean", () => {
    const pivotSelection = selectOnDemandSkills({
      category: "web",
      possibility: { description: "跳板容器缺少 curl 和 python3，利用 /dev/tcp 封装代理访问内网", path: "pivot/internal" },
      facts: [makeFact("exploit/rce", "RCE ok, target lacks curl and python")],
      assets: [makeAsset("10.0.177.1:80")],
      repoRoot: REPO_ROOT,
    });
    expect(pivotSelection.mountedBuiltinNames).toContain("pivot-http-proxy");

    const binaryPivot = selectOnDemandSkills({
      category: "binary",
      possibility: { description: "分析 SSRF 或 proxy 模块中的堆溢出", path: "vuln/heap" },
      facts: [makeFact("__origin__", "Binary pwn")],
      assets: [],
      repoRoot: REPO_ROOT,
    });
    expect(binaryPivot.mountedBuiltinNames).not.toContain("pivot-http-proxy");
    expect(binaryPivot.mountedBuiltinNames).not.toContain("config-path-fuzz");

    const fileReadCred = selectOnDemandSkills({
      category: "web",
      possibility: { description: "目录不可列举，用 pg_read_file 枚举配置文件与凭据文件", path: "cred/db" },
      facts: [makeFact("exploit/sqli", "已获得文件读取能力")],
      assets: [makeAsset("10.0.177.1:80")],
      repoRoot: REPO_ROOT,
    });
    expect(fileReadCred.mountedBuiltinNames).toContain("config-path-fuzz");
    expect(fileReadCred.mountedBuiltinNames).not.toContain("asset-discovery");
  });

  it("mounts token-usage-fuzz when token/jwt/bearer/api-key usage signals exist", () => {
    const selection = selectOnDemandSkills({
      category: "web",
      possibility: { description: "探测已获取的 LEDGER_TOKEN 如何用于内网服务鉴权", path: "session/token-auth" },
      facts: [makeFact("cred/env", "从环境变量获取到 LEDGER_TOKEN=secret_123")],
      assets: [makeAsset("172.20.0.5:8080")],
      repoRoot: REPO_ROOT,
    });

    expect(selection.mountedBuiltinNames).toContain("token-usage-fuzz");
  });

  it("mounts web-path-discovery on web recon/route discovery tasks while keeping binary clean", () => {
    const webRecon = selectOnDemandSkills({
      category: "web",
      possibility: { description: "对入口站做路径探测、JS 路由提取与目录枚举", path: "recon/routes" },
      facts: [makeFact("__origin__", "Find hidden admin endpoint")],
      assets: [makeAsset("10.0.177.1:80")],
      repoRoot: REPO_ROOT,
    });
    expect(webRecon.mountedBuiltinNames).toContain("web-path-discovery");
    expect(webRecon.mountedBuiltinNames).toContain("asset-discovery");

    const binaryRecon = selectOnDemandSkills({
      category: "binary",
      possibility: { description: "枚举二进制文件节区与路径信息", path: "recon/elf" },
      facts: [makeFact("__origin__", "Pwn the service")],
      assets: [],
      repoRoot: REPO_ROOT,
    });
    expect(binaryRecon.mountedBuiltinNames).not.toContain("web-path-discovery");
    expect(binaryRecon.mountedBuiltinNames).not.toContain("asset-discovery");
    expect(binaryRecon.mountedBuiltinNames).not.toContain("token-usage-fuzz");
  });

  it("blocks ambient skill auto-discovery when disableAmbientSkills=true", async () => {
    const tempWs = mkdtempSync(join(tmpdir(), "suisei-no-ambient-skills-"));
    try {
      const ambientDir = join(tempWs, ".pi", "skills", "ambient-noise");
      mkdirSync(ambientDir, { recursive: true });
      writeFileSync(
        join(ambientDir, "SKILL.md"),
        "---\nname: ambient-noise\ndescription: Should not be loaded automatically\n---\n\nNoise\n",
        "utf8",
      );

      const handle = await createSubagentSession({
        cwd: tempWs,
        enableWebAccess: false,
        disableAmbientSkills: true,
        additionalSkillPaths: [],
      });
      try {
        const names = handle.session.resourceLoader.getSkills().skills.map((s) => s.name);
        expect(names).not.toContain("ambient-noise");
        expect(names).toEqual([]);
      } finally {
        handle.dispose();
      }
    } finally {
      rmSync(tempWs, { recursive: true, force: true });
    }
  });
});
