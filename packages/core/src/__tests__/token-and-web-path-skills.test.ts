import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import {
  resolveAssetDiscoverySkillDir,
  resolveConfigPathFuzzSkillDir,
  resolveTokenUsageFuzzSkillDir,
  resolveWebPathDiscoverySkillDir,
} from "../orchestrator/brute-force.ts";

const execFileAsync = promisify(execFile);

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

  it("asset-discovery separates reverse-proxy headers from Web framework fingerprints via asset_fingerprint.py", async () => {
    const skillDir = resolveAssetDiscoverySkillDir(REPO_ROOT);
    expect(skillDir).toBeDefined();
    const skillMd = readFileSync(join(skillDir!, "SKILL.md"), "utf8");
    const refMd = readFileSync(join(skillDir!, "references", "fingerprints.md"), "utf8");
    const scriptPath = join(skillDir!, "scripts", "asset_fingerprint.py");
    expect(existsSync(scriptPath)).toBe(true);
    expect(skillMd).toContain("name: asset-discovery");
    expect(skillMd).toContain("asset_fingerprint.py");
    expect(refMd).toContain("FastAPI");

    const server = createServer((req, res) => {
      res.setHeader("Server", "nginx/1.24.0");
      if (req.url === "/openapi.json") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ openapi: "3.1.0", info: { title: "FastAPI", version: "0.110.0" } }));
        return;
      }
      if (req.url === "/__suisei_fp_404__") {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ detail: "Not Found" }));
        return;
      }
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Set-Cookie": "session=eyJ1c2VyIjoiZ3Vlc3QifQ.sig; HttpOnly",
      });
      res.end('<html><head><title>Portal App</title></head><body><script src="/assets/app-123.js"></script></body></html>');
    });

    await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", () => resolveListen()));
    try {
      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("unexpected server address");
      const { stdout: out } = await execFileAsync(
        "python3",
        [scriptPath, `http://127.0.0.1:${addr.port}/`, "--deep", "--json"],
        { encoding: "utf8", timeout: 15_000 },
      );
      const parsed = JSON.parse(out) as {
        http: Array<{
          reachable: boolean;
          title: string;
          proxy_layer: string;
          components: Array<{ name: string; category: string }>;
          js_bundles: string[];
          recommended_record_fact: { product: string | null; banner: string };
        }>;
      };
      expect(parsed.http).toHaveLength(1);
      const entry = parsed.http[0]!;
      expect(entry.reachable).toBe(true);
      expect(entry.title).toBe("Portal App");
      expect(entry.proxy_layer).toBe("nginx/1.24.0");
      expect(entry.components.some((c) => c.name === "FastAPI" && c.category === "web-framework")).toBe(true);
      expect(entry.components.some((c) => c.name === "Flask" && c.category === "web-framework")).toBe(true);
      expect(entry.js_bundles).toContain("/assets/app-123.js");
      expect(entry.recommended_record_fact.banner).toBe("Portal App");
      // Primary recommended product should be the backend framework, NOT the outer nginx proxy.
      expect(entry.recommended_record_fact.product).not.toBe("nginx");
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }

    // Reverse-proxy-only target (e.g. bare `Server: nginx` without identified backend) must keep product=null.
    const proxyOnlyServer = createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", Server: "nginx" });
      res.end("<html><head><title>App Console</title></head><body>ok</body></html>");
    });
    await new Promise<void>((resolveListen) => proxyOnlyServer.listen(0, "127.0.0.1", () => resolveListen()));
    try {
      const addr = proxyOnlyServer.address();
      if (!addr || typeof addr === "string") throw new Error("unexpected server address");
      const { stdout: out, stderr: _err } = await execFileAsync(
        "python3",
        [scriptPath, `http://127.0.0.1:${addr.port}/`, "--json"],
        { encoding: "utf8", timeout: 15_000 },
      );
      const parsed = JSON.parse(out) as {
        http: Array<{
          proxy_layer: string;
          recommended_record_fact: {
            product: string | null;
            banner: string;
            components: Array<{ name: string; role?: string }>;
          };
        }>;
      };
      expect(parsed.http[0]?.proxy_layer).toBe("nginx");
      expect(parsed.http[0]?.recommended_record_fact.product).toBeNull();
      expect(parsed.http[0]?.recommended_record_fact.banner).toBe("App Console");
      expect(parsed.http[0]?.recommended_record_fact.components).toEqual([
        { name: "nginx", role: "reverse-proxy" },
      ]);
    } finally {
      await new Promise<void>((resolveClose) => proxyOnlyServer.close(() => resolveClose()));
    }
  });

  it("config-path-fuzz deterministically expands directory x stem x role x extension candidates", async () => {
    const skillDir = resolveConfigPathFuzzSkillDir(REPO_ROOT);
    expect(skillDir).toBeDefined();
    const skillMd = readFileSync(join(skillDir!, "SKILL.md"), "utf8");
    expect(skillMd).toContain("name: config-path-fuzz");
    const genPath = join(skillDir!, "scripts", "config_path_gen.py");
    expect(existsSync(genPath)).toBe(true);

    const { stdout } = await execFileAsync(
      "python3",
      [genPath, "--dirs", "/var/lib/postgresql,/app", "--stems", "alpha,beta", "--max", "200"],
      { encoding: "utf8", timeout: 10_000 },
    );
    const lines = stdout.trim().split("\n");
    expect(lines.length).toBeGreaterThan(20);
    expect(lines).toContain("/var/lib/postgresql/alpha_credentials.conf");
    expect(lines).toContain("/var/lib/postgresql/alpha_credential.json");
    expect(lines).toContain("/var/lib/postgresql/alpha-credential.json");
    expect(lines).toContain("/var/lib/postgresql/beta-secret.env");
    expect(lines).toContain("/app/alpha_config.json");

    const vaultRun = await execFileAsync(
      "python3",
      [genPath, "--dirs", "/var/lib/postgresql,/etc/periodic/daily", "--stems", "vault", "--max", "600"],
      { encoding: "utf8", timeout: 10_000 },
    );
    const vaultLines = vaultRun.stdout.trim().split("\n");
    expect(vaultLines).toContain("/var/lib/postgresql/vault_credential.json");
    expect(vaultLines).toContain("/var/lib/postgresql/vault-credential.json");
    expect(vaultLines).toContain("/var/lib/postgresql/.vault_credential.json");
    expect(vaultLines).toContain("/etc/periodic/daily/vault-credential");

    const multiStemRun = await execFileAsync(
      "python3",
      [genPath, "--dirs", "/var/lib/postgresql", "--stems", "vault,vault-db,sync-agent,postgres", "--max", "300"],
      { encoding: "utf8", timeout: 10_000 },
    );
    const multiStemLines = multiStemRun.stdout.trim().split("\n");
    expect(multiStemLines).toContain("/var/lib/postgresql/sync-agent-credentials.txt");
    expect(multiStemLines).toContain("/var/lib/postgresql/sync-agent.conf");
    expect(multiStemLines).toContain("/var/lib/postgresql/.env");
    expect(multiStemLines).toContain("/var/lib/postgresql/.pgpass");
    expect(multiStemLines).toContain("/var/lib/postgresql/creds.conf");

    const webPathMd = readFileSync(join(resolveWebPathDiscoverySkillDir(REPO_ROOT)!, "SKILL.md"), "utf8");
    expect(webPathMd).toContain("pivot-http-proxy");
    expect(webPathMd).toContain("-rate 3");
    const tokenMd = readFileSync(join(resolveTokenUsageFuzzSkillDir(REPO_ROOT)!, "SKILL.md"), "utf8");
    expect(tokenMd).toContain("pivot-http-proxy");
    expect(tokenMd).toContain("-rate 3");
  });
});
