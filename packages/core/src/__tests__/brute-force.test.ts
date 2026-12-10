import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

    expect(agent).not.toContain("禁止在无明显提示下进行爆破");
    expect(agent).not.toContain("无明确线索时禁止直接使用 10 万级词表");
    expect(planner).not.toContain("禁止在无明显提示下规划爆破方向");
    expect(planner).not.toContain("不得规划 10 万级词表");
    expect(BRUTE_FORCE_LIST_PATHS.passwords).toContain("/usr/share/wordlists/passwords/");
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
    expect(script).toContain("42aef6ea7f3af714a822710b4f350e9cf55dcd2f");
    for (const file of [
      "flag_hunting.txt",
      "lfi.txt",
      "passwords.txt",
      "paths.txt",
      "sqli.txt",
      "usernames.txt",
    ]) {
      expect(script).toContain(`ctf-micro ${file} docker/worker/wordlists/ctf-micro/${file}`);
    }
    expect(BRUTE_FORCE_LIST_PATHS.ctfMicro).toBe("/usr/share/wordlists/ctf-micro/");
  });

  it("mounts password-spray-fuzz skill and generates Product@xxx, person-name mutations, template transfers, and spray-ordered pairs", () => {
    const skillDir = resolvePasswordSpraySkillDir();
    expect(skillDir).toBeDefined();
    const skillDoc = readFileSync(join(skillDir!, "SKILL.md"), "utf-8");
    expect(skillDoc).toContain("name: password-spray-fuzz");
    expect(skillDoc).toContain("`product@xxx`");
    expect(skillDoc).toContain("`name × Password1k`");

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

      // Default --years spans the most recent 10 years (newest-first)
      const defaultPw = join(tempDir, "default_years_passwords.txt");
      execFileSync("python3", [
        scriptPath,
        "--users",
        "admin,zhangsan",
        "--products",
        "weaver",
        "--tier",
        "none",
        "--out-passwords",
        defaultPw,
      ]);
      const defaultPasswords = readFileSync(defaultPw, "utf-8").trim().split("\n");
      const currentYear = new Date().getFullYear();
      const oldestRecentYear = currentYear - 9;
      expect(defaultPasswords).toContain(`Weaver@${currentYear}`);
      expect(defaultPasswords).toContain(`Weaver@${currentYear - 3}`);
      expect(defaultPasswords).toContain(`Weaver@${oldestRecentYear}`);
      expect(defaultPasswords).toContain(`Zhangsan@${oldestRecentYear}`);
      expect(defaultPasswords).not.toContain(`Weaver@${oldestRecentYear - 1}`);

      // Tier budget reservation & product interleaving: even with many products + users and a tight
      // --max-passwords cap, base wordlist entries and late products (e.g. `weaver`) are preserved.
      const extraWl = join(tempDir, "extra_1k.txt");
      writeFileSync(extraWl, ["wl_alpha", "P@ssword", "wl_omega"].join("\n") + "\n", "utf-8");
      const boundedPw = join(tempDir, "bounded_passwords.txt");
      const boundedPairs = join(tempDir, "bounded_pairs.txt");
      execFileSync("python3", [
        scriptPath,
        "--users",
        "admin,editor,zhangwei,wangjianguo,liminghui,shenke,oa,webapp,ftpuser,root",
        "--products",
        "shenke,deeptech,weaver,portal,oa,core",
        "--tier",
        "none",
        "--extra-wordlist",
        extraWl,
        "--max-passwords",
        "400",
        "--max-pairs",
        "2500",
        "--out-passwords",
        boundedPw,
        "--out-pairs",
        boundedPairs,
      ]);
      const boundedPasswords = readFileSync(boundedPw, "utf-8").trim().split("\n");
      const boundedPairsList = readFileSync(boundedPairs, "utf-8").trim().split("\n");
      expect(boundedPasswords.length).toBeLessThanOrEqual(400);
      expect(boundedPasswords).toContain("P@ssword");
      expect(boundedPasswords).toContain("wl_alpha");
      expect(boundedPasswords).toContain("wl_omega");
      expect(boundedPasswords).toContain("Weaver@2023");
      expect(boundedPasswords.indexOf("P@ssword")).toBeLessThan(60);
      expect(boundedPasswords.indexOf("Weaver@2023")).toBeLessThan(220);
      expect(boundedPairsList).toContain("admin:P@ssword");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

const SSH_SPRAY_SCRIPT = () =>
  join(resolvePasswordSpraySkillDir()!, "scripts", "ssh_spray.py");

describe("ssh_spray executor", () => {
  it("ships the standard SSH spray executor next to the generator and chmods it in the image", () => {
    const skillDir = resolvePasswordSpraySkillDir();
    expect(skillDir).toBeDefined();
    expect(existsSync(SSH_SPRAY_SCRIPT())).toBe(true);

    // Container copy must be executable, not just present.
    const dockerfile = readFileSync(
      resolve(dirname(fileURLToPath(import.meta.url)), "../../../../Dockerfile"),
      "utf-8",
    );
    expect(dockerfile).toContain("chmod 0755 /opt/suisei-skills/password-spray-fuzz/scripts/ssh_spray.py");

    const skillDoc = readFileSync(join(skillDir!, "SKILL.md"), "utf-8");
    expect(skillDoc).toContain("ssh_spray.py");
    expect(skillDoc).toContain("back off and requeue rather than counting as a wrong password");
    expect(skillDoc).toContain("`admin`/`root` first");

    // Probe-before-spray loop is agent-controlled methodology, not baked into the script
    expect(skillDoc).toContain("Probe the target's rate-limit characteristics before committing to a tier");
    expect(skillDoc).toContain("ssh-keyscan");
    expect(skillDoc).toContain("slow is better than banned");
    expect(skillDoc).toContain("probe/cred/<service>");
    expect(skillDoc).toContain("Changing tier means changing pace");

    const toolsRef = readFileSync(
      resolve(dirname(fileURLToPath(import.meta.url)), "../../../../tools.txt"),
      "utf-8",
    );
    expect(toolsRef).toContain("ssh_spray.py");
    expect(toolsRef).toContain("CIRCUIT_OPEN");
    expect(toolsRef).toContain("BEFORE spray: probe limits");
  });

  it("--help answers loss-free / connection-reuse / admin-first guarantees without paramiko installed", () => {
    const help = execFileSync("python3", [SSH_SPRAY_SCRIPT(), "--help"], {
      encoding: "utf-8",
    });
    expect(help).toContain("Loss-free");
    expect(help).toContain("--threads");
    expect(help).toContain("default: 2");
    expect(help).toContain("--auths-per-conn");
    expect(help).toContain("default: 5");
    expect(help).toContain("--max-retries");
  });

  it("batches single-user blocks (admin/root first) and classifies soft vs hard connect errors", () => {
    // Requires nothing but stdlib: pure functions inlined via `python3 -c`.
    const py = `
import importlib.util, socket
spec = importlib.util.spec_from_file_location("ssh_spray", ${JSON.stringify(SSH_SPRAY_SCRIPT())})
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)

# admin/root are hoisted first in user order
assert m.order_users(["bob", "admin", "root", "carol"]) == ["admin", "root", "bob", "carol"]

# build_batches: password-outer pairs become single-user batches of <=K,
# block-interleaved so every user's block i runs before anyone's block i+1.
pairs = [(u, f"p{i}") for i in range(8) for u in ("bob", "carol", "admin")]
batches = m.build_batches(pairs, 3)
assert [(b.user, len(b.passwords)) for b in batches] == [
    ("admin", 3), ("bob", 3), ("carol", 3),
    ("admin", 3), ("bob", 3), ("carol", 3),
    ("admin", 2), ("bob", 2), ("carol", 2),
], batches

# soft (retry) vs hard (definitive) connection error classification
assert m.is_soft_connection_error(EOFError()) is True
assert m.is_soft_connection_error(socket.timeout()) is True
assert m.is_soft_connection_error(ConnectionResetError()) is True
assert m.is_soft_connection_error(m.SSHException("Error reading SSH protocol banner")) is True
assert m.is_soft_connection_error(ConnectionRefusedError()) is False
assert m.is_soft_connection_error(m.SSHException("Authentication failed.")) is False
assert m.is_soft_connection_error(socket.gaierror()) is False
print("ok")
`;
    const out = execFileSync("python3", ["-c", py], { encoding: "utf-8" });
    expect(out.trim()).toBe("ok");
  });

  it.runIf(process.env.SUITE !== "ci-heavy")(
    "requeues banner-dropped connections instead of counting them as wrong passwords",
    () => {
      // In-process paramiko server: first two TCP connections are closed
      // before the banner (client sees "Error reading SSH protocol banner").
      const py = `
import subprocess, socket, sys, threading, time
import paramiko
from paramiko import RSAKey

host_key = RSAKey.generate(2048)
banner_drop = 2
dropped = 0
served = []

class Iface(paramiko.ServerInterface):
    def __init__(self):
        self.attempts = []
    def get_allowed_auths(self, username):
        return "password"
    def check_auth_password(self, username, password):
        self.attempts.append((username, password))
        return paramiko.AUTH_FAILED

lsock = socket.socket()
lsock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
lsock.bind(("127.0.0.1", 0))
lsock.listen(16)
port = lsock.getsockname()[1]

def accept_loop():
    global dropped
    while True:
        try:
            conn, _ = lsock.accept()
        except OSError:
            return
        if dropped < banner_drop:
            dropped += 1
            conn.close()
            continue
        t = paramiko.Transport(conn)
        iface = Iface()
        t.add_server_key(host_key)
        t.start_server(server=iface)
        threading.Thread(target=t.join, args=(30,), daemon=True).start()
        served.append(iface)

acceptor = threading.Thread(target=accept_loop, daemon=True)
acceptor.start()

pairs_file = "/tmp/spray_vitest_pairs.txt"
with open(pairs_file, "w") as f:
    f.write("u1:alpha\\nu2:beta\\nu3:gamma\\n")

r = subprocess.run(
    [sys.executable, ${JSON.stringify(SSH_SPRAY_SCRIPT())}, "127.0.0.1",
     "--port", str(port), "--pairs", pairs_file, "--threads", "1",
     "--auths-per-conn", "5", "--backoff", "0.1", "--max-backoff", "0.5"],
    capture_output=True, text=True, timeout=120,
)
out = r.stdout
assert "tested=3" in out and "hits=0" in out, out
# 3 single-user batches, 2 of them hit the pre-banner drops and were re-enqueued
assert "requeued=2" in out, out
assert "unanswered=0" in out, out
assert "NOT a wrong-password verdict" not in out, out
total = sum(len(i.attempts) for i in served)
assert total == 3, [(i.attempts) for i in served]
print("ok")
`;
      const out = execFileSync("python3", ["-c", py], {
        encoding: "utf-8",
        timeout: 180_000,
      });
      expect(out.trim()).toBe("ok");
      rmSync("/tmp/spray_vitest_pairs.txt", { force: true });
    },
  );

  it.runIf(process.env.SUITE !== "ci-heavy")(
    "trips CIRCUIT_OPEN early when connections continuously drop with zero verdicts",
    () => {
      const py = `
import subprocess, socket, sys, threading

lsock = socket.socket()
lsock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
lsock.bind(("127.0.0.1", 0))
lsock.listen(16)
port = lsock.getsockname()[1]

stop_srv = threading.Event()
def drop_loop():
    while not stop_srv.is_set():
        try:
            lsock.settimeout(0.2)
            conn, _ = lsock.accept()
            conn.close()
        except socket.timeout:
            continue
        except OSError:
            return

t = threading.Thread(target=drop_loop, daemon=True)
t.start()

pairs_file = "/tmp/spray_vitest_circuit.txt"
with open(pairs_file, "w") as f:
    for i in range(12):
        f.write(f"u{i}:pw{i}\\n")

r = subprocess.run(
    [sys.executable, ${JSON.stringify(SSH_SPRAY_SCRIPT())}, "127.0.0.1",
     "--port", str(port), "--pairs", pairs_file, "--threads", "2",
     "--auths-per-conn", "1", "--backoff", "0.05", "--max-backoff", "0.1",
     "--max-retries", "5", "--circuit-threshold", "3"],
    capture_output=True, text=True, timeout=60,
)
stop_srv.set()
lsock.close()
out = r.stdout
assert "CIRCUIT_OPEN" in out, out
assert "tested=0 hits=0" in out, out
assert "unanswered=12" in out, out
print("ok")
`;
      const out = execFileSync("python3", ["-c", py], {
        encoding: "utf-8",
        timeout: 90_000,
      });
      expect(out.trim()).toBe("ok");
      rmSync("/tmp/spray_vitest_circuit.txt", { force: true });
    },
  );
});
