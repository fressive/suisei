import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import {
  decodeJwtIdentity,
  formatSavedAccountsList,
  getAccountPaths,
  listSavedAccounts,
  loadLatestLocalRun,
  normalizeAccountName,
  parseArgs,
  readCachedAuth,
  recordAccountInRegistry,
  removeSavedAccount,
  resolveAccountContext,
  saveTokenToStateFile,
  switchActiveAccount,
} from "../../../../scripts/tsec-run.mjs";

const execFileAsync = promisify(execFile);
const SCRIPT_PATH = resolve(import.meta.dirname, "../../../../scripts/tsec-run.mjs");

function makeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.sig`;
}

describe("tsec-run multi-account management", () => {
  it("validates account names and parses account CLI flags cleanly", () => {
    expect(normalizeAccountName("work-1.cn_02")).toBe("work-1.cn_02");
    expect(() => normalizeAccountName("")).toThrow(/无效账号名/);
    expect(() => normalizeAccountName("..")).toThrow(/无效账号名/);
    expect(() => normalizeAccountName("../evil")).toThrow(/无效账号名/);
    expect(() => normalizeAccountName("a/b")).toThrow(/无效账号名/);

    const p1 = parseArgs(["--account", "alice", "--bctf", "--enqueue=b-*"]);
    expect(p1.account).toBe("alice");
    expect(p1.hasRunFlag).toBe(true);
    expect(p1.setQuery).toBe("9");

    const p2 = parseArgs(["--switch-account=bob"]);
    expect(p2.switchAccount).toBe("bob");
    expect(p2.hasRunFlag).toBe(false);

    const p3 = parseArgs(["--use-account", "carol", "--login-only"]);
    expect(p3.switchAccount).toBe("carol");
    expect(p3.loginOnly).toBe(true);

    const p4 = parseArgs(["--list-accounts"]);
    expect(p4.listAccounts).toBe(true);

    const p5 = parseArgs(["--delete-account", "old"]);
    expect(p5.removeAccount).toBe("old");

    expect(() => parseArgs(["--account", "alice", "--switch-account", "bob"])).toThrow(
      /不能同时指定不同的账号名/,
    );
  });

  it("migrates legacy tsec-auth.json, manages multiple accounts, and isolates latest.<account>.env", () => {
    const dir = mkdtempSync(join(tmpdir(), "suisei-tsec-acc-"));
    try {
      const paths = getAccountPaths(dir);
      const tsecUrl = "https://tsec.example.test";
      const legacyToken = makeJwt({ username: "legacy_user", exp: 2000000000 });
      saveTokenToStateFile(paths.legacyStateFile, tsecUrl, { token: legacyToken, username: "" });

      // Legacy file is auto-migrated as active "default"
      const initial = listSavedAccounts(paths);
      expect(initial.active).toBe("default");
      expect(initial.accounts).toHaveLength(1);
      expect(initial.accounts[0]).toMatchObject({
        name: "default",
        username: "legacy_user",
        active: true,
        hasStateFile: true,
      });

      // Add second account without changing active default
      const bobToken = makeJwt({ sub: "bob_42" });
      const bobCtx = resolveAccountContext(parseArgs(["--account", "bob"]), paths);
      saveTokenToStateFile(bobCtx.stateFile, tsecUrl, { token: bobToken, username: "" });
      recordAccountInRegistry(
        "bob",
        bobCtx.stateFile,
        bobCtx.profileDir,
        tsecUrl,
        { token: bobToken, username: decodeJwtIdentity(bobToken) },
        paths,
        { setActive: false },
      );

      let summary = listSavedAccounts(paths);
      expect(summary.active).toBe("default");
      expect(summary.accounts.map((a) => `${a.name}:${a.username}:${a.active}`)).toEqual([
        "bob:bob_42:false",
        "default:legacy_user:true",
      ]);
      expect(formatSavedAccountsList(summary)).toContain("* default");
      expect(formatSavedAccountsList(summary)).toContain("bob");

      // Switch active account to bob and verify resolveAccountContext defaults to bob
      switchActiveAccount("bob", paths);
      const activeCtx = resolveAccountContext(parseArgs([]), paths);
      expect(activeCtx.accountName).toBe("bob");
      expect(readCachedAuth(activeCtx.stateFile, tsecUrl)?.token).toBe(bobToken);

      // Per-account latest env isolation
      const ovpnAlice = join(paths.outDir, "alice.ovpn");
      const ovpnBob = join(paths.outDir, "bob.ovpn");
      saveTokenToStateFile(ovpnAlice, tsecUrl, { token: legacyToken, username: "legacy_user" });
      writeFileSync(ovpnAlice, "remote 1.1.1.1 1194\n");
      writeFileSync(ovpnBob, "remote 2.2.2.2 1194\n");
      writeFileSync(
        join(paths.outDir, "latest.default.env"),
        `TSEC_ACCOUNT=default\nBENCHMARK_TOKEN=tok-default\nTSEC_OVPN_PATH=${ovpnAlice}\n`,
      );
      writeFileSync(
        join(paths.outDir, "latest.bob.env"),
        `TSEC_ACCOUNT=bob\nBENCHMARK_TOKEN=tok-bob\nTSEC_OVPN_PATH=${ovpnBob}\n`,
      );
      writeFileSync(
        join(paths.outDir, "latest.env"),
        `TSEC_ACCOUNT=bob\nBENCHMARK_TOKEN=tok-bob\nTSEC_OVPN_PATH=${ovpnBob}\n`,
      );

      expect(
        loadLatestLocalRun(paths.outDir, { accountName: "default", requireAccountSpecific: true })
          .benchmarkToken,
      ).toBe("tok-default");
      expect(
        loadLatestLocalRun(paths.outDir, { accountName: "bob", requireAccountSpecific: true })
          .benchmarkToken,
      ).toBe("tok-bob");
      expect(() =>
        loadLatestLocalRun(paths.outDir, { accountName: "carol", requireAccountSpecific: true }),
      ).toThrow(/未找到账号 "carol" 的上次评测记录/);

      // Removing active account falls back cleanly to remaining account
      const removed = removeSavedAccount("bob", paths);
      expect(removed).toEqual({ removed: "bob", nextActive: "default" });
      expect(existsSync(bobCtx.stateFile)).toBe(false);
      summary = listSavedAccounts(paths);
      expect(summary.active).toBe("default");
      expect(summary.accounts).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("switches and lists accounts end-to-end via CLI with TSEC_HOME", async () => {
    const aliceToken = makeJwt({ username: "alice_cli" });
    const bobToken = makeJwt({ username: "bob_cli" });
    const seenAuthHeaders: string[] = [];

    const server = createServer((req, res) => {
      if (req.url === "/api/v1/my/agents/options") {
        const auth = String(req.headers.authorization || "");
        seenAuthHeaders.push(auth);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify([{ id: "ag1", agent_tag: "suisei" }]));
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", () => resolveListen()));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("expected tcp port");
    const tsecUrl = `http://127.0.0.1:${addr.port}`;

    const tsecHome = mkdtempSync(join(tmpdir(), "suisei-tsec-cli-"));
    const env = { ...process.env, TSEC_HOME: tsecHome };

    try {
      await execFileAsync(
        process.execPath,
        [SCRIPT_PATH, "--tsec-url", tsecUrl, "--account", "alice", "--token", aliceToken, "--login-only"],
        { env },
      );
      await execFileAsync(
        process.execPath,
        [SCRIPT_PATH, "--tsec-url", tsecUrl, "--account", "bob", "--token", bobToken, "--login-only"],
        { env },
      );

      const list1 = await execFileAsync(process.execPath, [SCRIPT_PATH, "--list-accounts"], { env });
      expect(list1.stdout).toContain("* alice");
      expect(list1.stdout).toContain("user=alice_cli");
      expect(list1.stdout).toContain("  bob");
      expect(list1.stdout).toContain("user=bob_cli");

      const sw = await execFileAsync(process.execPath, [SCRIPT_PATH, "--switch-account", "bob"], {
        env,
      });
      expect(sw.stdout).toContain("已切换默认激活账号为: bob (bob_cli)");

      const list2 = await execFileAsync(process.execPath, [SCRIPT_PATH, "--list-accounts"], { env });
      expect(list2.stdout).toContain("* bob");
      expect(list2.stdout).toContain("  alice");

      // Confirm registry JSON persisted active=bob
      const reg = JSON.parse(readFileSync(join(tsecHome, "tsec-accounts.json"), "utf-8"));
      expect(reg.active).toBe("bob");
      expect(seenAuthHeaders).toEqual([`Bearer ${aliceToken}`, `Bearer ${bobToken}`]);
    } finally {
      server.close();
      rmSync(tsecHome, { recursive: true, force: true });
    }
  });

  it("parses --remote-container and --remote-ovpn options cleanly", () => {
    const parsedDefault = parseArgs(["--ssh", "debian@host", "--remote-container", "suisei"]);
    expect(parsedDefault.sshTarget).toBe("debian@host");
    expect(parsedDefault.remoteContainer).toBe("suisei");
    expect(parsedDefault.explicitRemoteOvpn).toBe(false);

    const parsedExplicit = parseArgs([
      "--ssh=debian@host",
      "--remote-container=suisei",
      "--remote-ovpn",
      "/data/custom.ovpn",
    ]);
    expect(parsedExplicit.remoteContainer).toBe("suisei");
    expect(parsedExplicit.remoteOvpn).toBe("/data/custom.ovpn");
    expect(parsedExplicit.explicitRemoteOvpn).toBe(true);
  });
});
