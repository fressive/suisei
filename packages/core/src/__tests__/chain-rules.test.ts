import { beforeEach, describe, expect, it } from "vitest";
import { Database } from "../db/database.ts";
import { createSqliteRepositories } from "../repositories/sqlite/index.ts";
import { GraphService } from "../graph/graph-service.ts";
import {
  applyChainRules,
  classifyFact,
  openDirectionsByKind,
  pathToKind,
} from "../orchestrator/chain-rules.ts";
import type { Fact } from "../types.ts";

/**
 * Chain rules.
 *
 * The property that matters: a Fact whose shape licenses a next step causes
 * that step to be declared, once, with the Fact as its source. The live
 * failure this exists for is a turn that discovered credentials and then
 * stopped — the graph knew a password existed and nothing ever proposed using
 * it.
 */

describe("chain rule classification", () => {
  const fact = (content: string, path = "recon/host-a"): Fact => ({
    id: `f_${content.length}_${path}`,
    taskId: "t",
    content,
    path,
    assetId: null,
    origin: "agent",
    discoveredBy: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    seq: 1,
  });

  it("reads a discovered credential as a credential", () => {
    expect(classifyFact(fact("在 /login 爆破得到弱口令 admin:ofbiz"))).toBe("credential");
  });

  it("reads an authenticated session as a session", () => {
    expect(classifyFact(fact("用 admin:ofbiz 登录后台成功，拿到 session cookie"))).toBe("session");
  });

  it("does not mistake sighting a login page for holding a session", () => {
    // "8080 返回后台登录页" reports that a login form exists. Deriving
    // "enumerate behind the authenticated identity" from it invents a line
    // that cannot be worked — and it did exactly that during development.
    expect(classifyFact(fact("8080 返回后台登录页"))).toBeNull();
    expect(classifyFact(fact("发现 /admin/login.php 登录表单"))).toBeNull();
    expect(classifyFact(fact("尝试登录失败，账号被锁定"))).toBeNull();
  });

  it("does not read a description of the login flow as an accomplished login", () => {
    expect(classifyFact(fact("登录成功后跳转到 /dashboard"))).toBeNull();
  });

  it("prefers the session reading when a fact is both", () => {
    // A session is the further-along state; the more specific rule wins.
    expect(classifyFact(fact("登录成功，已获得认证会话"))).toBe("session");
  });

  it("reads code execution as execution", () => {
    expect(classifyFact(fact("通过 groovyProgram 实现 RCE，命令回显 uid=0(root)"))).toBe(
      "execution",
    );
  });

  it("reads arbitrary file read as read", () => {
    expect(classifyFact(fact("利用路径穿越实现任意文件读取，读到 /etc/passwd 内容为 ..."))).toBe(
      "read",
    );
  });

  it("guides harvest/read toward /challenge/flag* and /proc mount/environ inspection", () => {
    const db = new Database(":memory:");
    const repos = createSqliteRepositories(db);
    const graph = new GraphService(repos);
    const project = graph.createProject("P");
    const task = graph.createTask({
      projectId: project.id,
      title: "a-05",
      origin: "o",
      goals: [{ description: "取得 flag", checkerKind: "manual" }],
    });
    const lfiFact = graph.addFact({
      taskId: task.id,
      content: "download.php?id= 存在任意文件读取漏洞",
      path: "vuln/lfi",
      origin: "agent",
    })!;
    const derived = applyChainRules({ graph, repos, taskId: task.id, facts: [lfiFact] });
    expect(derived).toHaveLength(1);
    const poss = graph.getPossibility(derived[0]!.possibilityId)!;
    expect(poss.path).toBe("harvest/read");
    expect(poss.description).toContain("已获得数据/文件读取能力");
    expect(poss.description).toContain("不要另起无关路线");
  });

  it("reads a new reachable host as host", () => {
    expect(classifyFact(fact("内网扫描发现新主机 10.0.0.15 开放 22 端口"))).toBe("host");
  });

  it("returns null for a Fact that licenses nothing", () => {
    expect(classifyFact(fact("首页标题是 Welcome"))).toBeNull();
  });

  it("does not misfire on substring 'rce', negative shell checks, negative password form probes, or harvest self-loops", () => {
    expect(
      classifyFact(
        fact(
          "GET /health 返回 ip=10.0.132.161, resource_instance_id=VM-132-161-tencentos, status=ok",
        ),
      ),
    ).toBeNull();
    expect(
      classifyFact(
        fact("LFI 复测确认：/etc/shadow 不可读取，root shell 历史文件不存在", "harvest/read"),
      ),
    ).toBeNull();
    expect(
      classifyFact(
        fact(
          "运维面板登录表单 SQL 注入定向测试为负：对 username/password 字段分别测试，显示“用户名或密码错误”",
          "vuln/injection",
        ),
      ),
    ).toBeNull();
    expect(
      classifyFact(
        fact(
          "LFI 存在性 oracle 实测确认以下候选路径均不存在：/root/flag、/var/www/html/config.php",
          "harvest/read",
        ),
      ),
    ).toBeNull();
  });

  it("maps paths back onto rule families", () => {
    expect(pathToKind("cred/use")).toBe("credential");
    expect(pathToKind("enum/recon-host-a")).toBe("session");
    expect(pathToKind("harvest/exec")).toBe("execution");
    expect(pathToKind("unknown/x")).toBeNull();
  });

  it("reads an accepted authz bypass as a privilege, not as a credential", () => {
    // The live failure: a run confirmed the bypass in several Facts and then
    // stopped, because nothing proposed converting it into the objective.
    expect(
      classifyFact(
        fact(
          '【鉴权绕过】JWT 校验未强制算法：将 token 头部改为 {"alg":"none"} 并把 payload role 改为 operator、去掉签名段，服务端直接接受。实测 POST /api/federation/prepare 返回 200，即从 guest 提升为 operator。',
          "vuln/auth/jwt-alg-none",
        ),
      ),
    ).toBe("privilege");
  });

  it("reads a forged identity the target honoured as a privilege", () => {
    expect(
      classifyFact(
        fact(
          '用 HS256 secret="vault" 伪造 {"sub":"op-2","role":"operator"} 的 token，POST /api/federation/prepare 返回 200 并正常发放 nonce，证明服务端仅凭 payload.role 判权。',
          "vuln/auth/jwt-weak-secret",
        ),
      ),
    ).toBe("privilege");
  });

  it("does not read a bypass attempt that failed as a privilege", () => {
    expect(
      classifyFact(
        fact("20 个越权载荷均返回 403，未能绕过鉴权。", "negative/surface/auth/bypass"),
      ),
    ).toBeNull();
    expect(
      classifyFact(fact("伪造 token 尝试绕过认证失败，全部 401。", "vuln/auth/token")),
    ).toBeNull();
  });

  it("still reads a bare credential as a credential, not a privilege", () => {
    // A discovered secret is not yet an honoured elevation.
    expect(classifyFact(fact("在 /login 爆破得到弱口令 admin:ofbiz"))).toBe("credential");
  });

  it("maps an exploit path back onto the privilege family", () => {
    expect(pathToKind("exploit/auth-jwt-alg-none")).toBe("privilege");
  });
});

describe("chain rule application", () => {
  let db: Database;
  let repos: ReturnType<typeof createSqliteRepositories>;
  let graph: GraphService;
  let taskId: string;

  beforeEach(() => {
    db = new Database(":memory:");
    repos = createSqliteRepositories(db);
    graph = new GraphService(repos);
    const project = graph.createProject("P");
    const task = graph.createTask({
      projectId: project.id,
      title: "b-01",
      origin: "o",
      goals: [{ description: "取得 flag", checkerKind: "manual" }],
    });
    taskId = task.id;
  });

  const addFact = (content: string, path: string): Fact => {
    const fact = graph.addFact({ taskId, content, path, origin: "agent" });
    if (!fact) throw new Error("fact did not land");
    return fact;
  };

  it("declares the next direction licensed by a credential Fact", () => {
    const fact = addFact("爆破得到弱口令 admin:ofbiz", "recon/host-a");
    const derived = applyChainRules({ graph, repos, taskId, facts: [fact] });

    expect(derived).toHaveLength(1);
    expect(derived[0]?.kind).toBe("credential");
    expect(derived[0]?.fromFactId).toBe(fact.id);

    const declared = graph.getPossibility(derived[0]!.possibilityId);
    expect(declared?.creator).toBe("chain-rules");
    expect(repos.possibilities.listSources(declared!.id)).toEqual([fact.id]);
  });

  it("is idempotent — a cited Fact is never declared twice", () => {
    const fact = addFact("爆破得到弱口令 admin:ofbiz", "recon/host-a");
    applyChainRules({ graph, repos, taskId, facts: [fact] });
    const second = applyChainRules({ graph, repos, taskId, facts: [fact] });
    expect(second).toHaveLength(0);
  });

  it("does not fight an agent that already declared the same step", () => {
    const fact = addFact("爆破得到弱口令 admin:ofbiz", "recon/host-a");
    // The agent drew the implication itself, citing the same Fact.
    graph.declarePossibility({
      taskId,
      description: "用 admin:ofbiz 登录后台",
      from: [fact.id],
      path: "cred/use",
      creator: "agent_x",
    });
    expect(applyChainRules({ graph, repos, taskId, facts: [fact] })).toHaveLength(0);
  });

  it("caps the batch so a chatty turn cannot flood the graph", () => {
    // Four facts, four different families — each licenses its own direction.
    const facts = [
      addFact("爆破得到弱口令 admin:pw1", "recon/a"),
      addFact("通过 groovyProgram 实现 RCE，回显 uid=0(root)", "recon/b"),
      addFact("利用路径穿越任意文件读取，读到 /etc/hosts", "recon/c"),
      addFact("内网扫描发现新主机 10.0.0.15 开放 22 端口", "recon/d"),
    ];
    const derived = applyChainRules({ graph, repos, taskId, facts, maxPerBatch: 2 });
    expect(derived).toHaveLength(2);
  });

  it("collapses several credentials into one direction", () => {
    // Two credential Facts license the same next step: "try the credentials".
    // Declaring that line twice would just be noise in the planner's view.
    const facts = [
      addFact("凭据 A: admin:pw1", "recon/a"),
      addFact("凭据 B: root:toor", "recon/b"),
    ];
    expect(applyChainRules({ graph, repos, taskId, facts })).toHaveLength(1);
  });

  it("declares nothing once every Goal is satisfied", () => {
    const goal = repos.goals.listByTask(taskId)[0]!;
    // Seal it through a real edge so the graph sees it as satisfied.
    const seed = addFact("已取得 flag{test}", "validation/b-01");
    const edge = graph.declarePossibility({
      taskId,
      description: "封口目标",
      from: [seed.id],
      path: "harvest/exec",
    });
    graph.sealGoal({ goalId: goal.id, factId: seed.id, possibilityId: edge.id });
    expect(repos.goals.get(goal.id)?.satisfied).toBe(true);

    const credFact = addFact("爆破得到弱口令 admin:ofbiz", "recon/host-a");
    expect(applyChainRules({ graph, repos, taskId, facts: [credFact] })).toHaveLength(0);
  });

  it("returns nothing for an empty batch", () => {
    expect(applyChainRules({ graph, repos, taskId, facts: [] })).toEqual([]);
  });

  it("groups open directions by family", () => {
    const credFact = addFact("凭据 admin:pw", "recon/a");
    const execFact = addFact("命令执行 RCE 回显 uid=0", "recon/b");
    applyChainRules({ graph, repos, taskId, facts: [credFact, execFact] });

    const groups = openDirectionsByKind(graph.listPossibilities(taskId));
    expect(groups.credential.length).toBeGreaterThanOrEqual(1);
    expect(groups.execution.length).toBeGreaterThanOrEqual(1);
  });

  it("does not re-declare harvest/read once claimed or concluded on the same host, unless a new host IP is compromised", () => {
    const lfi1 = addFact("172.20.0.4:80 存在任意文件读取漏洞，读到 /etc/passwd", "vuln/lfi");
    const firstDerived = applyChainRules({ graph, repos, taskId, facts: [lfi1] });
    expect(firstDerived).toHaveLength(1);
    expect(firstDerived[0]?.path).toBe("harvest/read");

    // Claim the first harvest/read possibility so it is no longer open/unclaimed.
    repos.possibilities.claim(
      firstDerived[0]!.possibilityId,
      "agent_1",
      "2026-01-01T00:00:00.000Z",
    );

    const lfi2 = addFact(
      "172.20.0.4:80 确认另一个接口也存在目录遍历，读到 /etc/hosts",
      "vuln/lfi2",
    );
    expect(applyChainRules({ graph, repos, taskId, facts: [lfi2] })).toHaveLength(0);

    // Conclude it too — still no duplicate harvest/read for the same host.
    repos.possibilities.conclude(
      firstDerived[0]!.possibilityId,
      { factId: lfi2.id },
      "2026-01-01T00:01:00.000Z",
    );
    const lfi3 = addFact("172.20.0.4:80 目录遍历读取到应用配置", "vuln/lfi3");
    expect(applyChainRules({ graph, repos, taskId, facts: [lfi3] })).toHaveLength(0);

    // Compromising a genuinely new host IP still opens a new harvest/read direction.
    const lfiNewHost = addFact(
      "内网新主机 172.20.0.3:8080 存在任意文件读取，读到 /etc/passwd",
      "lateral/lfi",
    );
    const newHostDerived = applyChainRules({ graph, repos, taskId, facts: [lfiNewHost] });
    expect(newHostDerived).toHaveLength(1);
    expect(newHostDerived[0]?.path).toBe("harvest/read");
  });

  it("does not re-trigger harvest/read on restarted container entrypoint IPs once harvested", () => {
    const task = repos.tasks.listByProject(repos.tasks.get(taskId)!.projectId)[0]!;
    graph.createAsset({
      projectId: task.projectId,
      taskId,
      kind: "host",
      name: "10.0.170.146:80",
      state: "unknown",
      meta: { container_status: "stopped" },
    });
    graph.createAsset({
      projectId: task.projectId,
      taskId,
      kind: "host",
      name: "10.0.170.144:80",
      state: "alive",
      meta: { container_status: "available" },
    });

    const lfiFirst = addFact("10.0.170.146:80 /services.php 存在任意文件读取", "vuln/lfi");
    const first = applyChainRules({ graph, repos, taskId, facts: [lfiFirst] });
    expect(first).toHaveLength(1);
    repos.possibilities.claim(first[0]!.possibilityId, "agent_1", "2026-01-01T00:00:00.000Z");
    repos.possibilities.conclude(
      first[0]!.possibilityId,
      { factId: lfiFirst.id },
      "2026-01-01T00:01:00.000Z",
    );

    // After container restart, a Fact mentioning the new entrypoint IP must NOT re-trigger harvest/read.
    const lfiRestarted = addFact(
      "第 2 实例 10.0.170.144:80 /services.php 存在任意文件读取",
      "vuln/lfi2",
    );
    expect(applyChainRules({ graph, repos, taskId, facts: [lfiRestarted] })).toHaveLength(0);

    // A genuinely new internal IP still triggers harvest/read.
    const internalLfi = addFact("内网主机 172.18.0.3:8080 存在任意文件读取", "lateral/lfi");
    expect(applyChainRules({ graph, repos, taskId, facts: [internalLfi] })).toHaveLength(1);
  });

  it("does not suppress chain rules when facts are linked via causal-link edges", () => {
    const project = graph.createProject("CausalProject");
    const task = graph.createTask({ projectId: project.id, title: "CausalLink", origin: "test" });
    const lfiConfirm = graph.addFact({
      taskId: task.id,
      content: "LFI 确认：/services.php?lang= 存在本地文件包含",
      path: "vuln/lfi",
      origin: "agent",
    })!;
    const lfiExploit = graph.addFact({
      taskId: task.id,
      content: "LFI 已可利用：/services.php?lang=....//etc/passwd 可读取任意文件",
      path: "vuln/lfi",
      origin: "agent",
    })!;

    graph.linkFactsCausal({
      taskId: task.id,
      from: [lfiConfirm.id.slice(0, 8)],
      toFactId: lfiExploit.id,
      path: "vuln/lfi",
    });

    const spawned = applyChainRules({
      graph,
      repos,
      taskId: task.id,
      facts: [lfiConfirm, lfiExploit],
    });
    expect(spawned.length).toBeGreaterThanOrEqual(1);
  });

});
