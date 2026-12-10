import type { GraphService } from "../graph/graph-service.ts";
import { isOpenPossibility } from "../graph/open-possibilities.ts";
import type { Repositories } from "../repositories/interfaces.ts";
import type { Fact, PossibilityWithSources } from "../types.ts";
import { isBruteForceFailure } from "./brute-force.ts";

/**
 * Chain rules — deterministic stage advancement.
 *
 * The graph records what is *known*; it does not, by itself, say what that
 * knowledge *entitles you to try next*. In the live runs that gap was the
 * dominant failure: an agent would land a set of credentials, report them as
 * a Fact, and the next round's planner — an LLM reading a flat fact list —
 * would start somewhere else entirely. The credentials sat in the graph
 * unused. Across the eight challenges, the same shape repeated: a foothold
 * was reached and never converted, because converting it required someone to
 * notice that "we have a password" implies "try to log in with it".
 *
 * That inference is not a judgment call. It is a rule. So it is implemented
 * as one, outside the model.
 *
 * Each rule looks at a Fact that just landed and, if the Fact's *shape*
 * matches, declares the next Possibility with that Fact as its source. The
 * Possibility is an ordinary one: the planner may dispatch it, a Subagent may
 * claim it, and the supervisor sees it. Nothing bypasses the graph.
 *
 * Three deliberate properties:
 *
 *  1. **Idempotent.** A Fact whose implication has already been declared is
 *     never declared twice. The check is "does any Possibility already cite
 *     this Fact as a source" — which also correctly suppresses a rule when an
 *     agent independently declared the same next step.
 *  2. **Bounded.** At most `maxPerBatch` Possibilities per commit. A rule
 *     firing on a verbose agent's twenty facts must not flood the graph with
 *     twenty directions; the planner dispatches three at a time, and a queue
 *     of duplicates is just noise.
 *  3. **Advisory, never authoritative.** A rule proposes. It cannot seal a
 *     Goal, cannot conclude a Possibility, and does not claim anything. The
 *     worst case of a wrong rule is one extra line in the planner's view.
 *
 * The rules are keyed on *content shape*, not on challenge-specific strings,
 * so they generalize across the challenge set rather than encoding one box.
 */

/** Which implication an agent's Fact licenses. */
export type ChainRuleKind =
  | "credential" // a secret was found -> authenticate with it
  | "session" // an authenticated session exists -> enumerate behind it
  | "privilege" // an authz/authn bypass already works -> drive it into a high-value sink
  | "execution" // code execution -> harvest the objective
  | "read" // arbitrary file read -> harvest the objective
  | "audit" // frontend JS bundle or leaked source discovered -> audit it before blind probing
  | "host"; // a new reachable host -> reconnoiter it

export interface ChainRule {
  kind: ChainRuleKind;
  /** Namespace for the declared Possibility (`cred/<...>`, `exploit/<...>`). */
  path: (fact: Fact) => string;
  /** Human-readable direction the planner will see. */
  describe: (fact: Fact) => string;
  /** Whether this rule's premise holds for the Fact. */
  matches: (fact: Fact) => boolean;
}

/**
 * Detectors.
 *
 * Ordered by specificity: a Fact that says "SSH 登录成功 admin:pass" is both a
 * credential and a session, and the session reading is the more advanced one.
 * `classifyFact` returns the *first* match, so the specific rules come first.
 *
 * The patterns are intentionally loose on wording and strict on shape — an
 * agent writes "凭据", "password", "用户名/口令", "admin:pass" in any
 * combination, and all of those mean the same thing to the next step.
 */
const CREDENTIAL_HINT =
  /(凭据|凭证|口令|密码|弱口令|password|credential|hash|ntlm|用户名[:：]|账号[:：]|admin[:：]|爆破成功|爆破得到|猜解)/i;
const CREDENTIAL_NEGATIVE_HINT =
  /(?:定向)?测试为负|用户名或密码错误|未出现.{0,24}认证绕过|(?:username|password|密码|口令)\s*(?:字段|参数|表单|输入框)|login failed|invalid (?:username|password|credentials)/i;
/**
 * A *possessed* session, not a discovered login form.
 *
 * The distinction is load-bearing. "返回后台登录页" reports that a login page
 * exists; it is not an authenticated identity, and deriving "enumerate behind
 * the authenticated identity" from it invents a line that cannot be worked.
 * Every alternative below therefore requires a possession/success marker, and
 * the mere sighting of a login page is excluded explicitly.
 */
const SESSION_HINT =
  /(获得|得到|拿到|取得|已持有|成功获取|窃取|窃取到)[^，。;；]{0,12}(会话|session|cookie|jwt|token)|(cookie|jwt|bearer)[^，。;；]{0,6}(已获取|到手|in hand)|登录成功|已登录|authenticated/i;
/**
 * Rejected: content that only *mentions* a login surface.
 *
 * Acts as a veto so a phrase like "登录成功后跳转" inside a description of the
 * page's flow does not read as an accomplished login. Kept deliberately narrow
 * — it must not cancel a genuine "登录成功，拿到 cookie".
 */
const SESSION_NEGATIVE_HINT =
  /(登录页|登录界面|登录框|登录表单|登录入口|登录失败|尝试登录|准备登录|登录成功(?:后|则|跳转))/;
/**
 * A bypass that the target already *accepted*, not a hypothesis about one.
 *
 * This is the gap between "we found a flaw" and "we used it". A run can
 * confirm an authn/authz bypass in several Facts — signature checks skipped,
 * an unvalidated role claim honoured, a gateway header trusted — and then stop
 * there, because converting a bypass into the objective is a *different* step
 * that nobody proposed. Every alternative below therefore requires the target
 * to have already honoured the elevated identity.
 */
const PRIVILEGE_HINT =
  /(?:认证|鉴权|授权|身份|权限|签名|算法)(?:校验)?(?:绕过|失效|缺失|不(?:强制|校验|生效)|未(?:强制|校验|验证))|(?:绕过|跳过)(?:了)?\s*(?:401|403|认证|鉴权|授权|登录|NTLM)|越权|提权|权限提升|(?:alg|algorithm)["']?\s*[=:]\s*["']?none|["']?(?:role|isAdmin|is_admin)["']?\s*[=:]\s*["']?(?:admin|true|operator|root)|伪造[^。;；\n]{0,48}(?:token|会话|身份|签名)[^。;；\n]{0,32}(?:成功|生效|接受|返回\s*200)|(?:从|由)\s*\S{1,16}\s*(?:提升|升级)为\s*(?:admin|operator|root)/i;
/**
 * Rejected: an attempt that did *not* get through.
 *
 * Without this veto a Fact reporting "绕过失败" would license "drive the bypass
 * into a sink" — proposing to exploit a bypass that does not exist.
 */
const PRIVILEGE_NEGATIVE_HINT =
  /(?:测试为负|均(?:返回|为|被拒)|全部\s*(?:401|403)|未(?:能|能成功|成功)?(?:绕过|提权|越权)|无法(?:绕过|提权|越权)|(?:不|未)(?:构成|存在|发现)(?:绕过|提权|越权)|绕过(?:失败|无效|不成立))/i;

const EXECUTION_HINT =  /(命令执行|代码执行|\brce\b|\bgetshell\b|\bshell\b|反弹|\breverse shell\b|\bwebshell\b|写马|上传.{0,12}(?:成功|webshell)|\bwhoami\b|\buid=\d+|\b系统权限|命令回显)/i;
const EXECUTION_NEGATIVE_HINT =
  /(?:定向)?测试为负|(?:shell\s*历史文件|bash_history)[^，。;；]{0,12}不存在|未(?:发现|实现|取得)[^，。;；]{0,16}(?:命令执行|代码执行|rce|shell)/i;
const READ_HINT =
  /(任意文件读|文件读取|目录遍历|path traversal|\.\.\/|\blfi\b|读取到|内容为|文件内容|数据库.*(读出|读取))/i;
const READ_NEGATIVE_HINT =
  /(?:定向)?测试为负|均不存在|均未读取到|未读取到|全部\s*404|不可读取|不包含可回显内容/i;
const HOST_HINT = /(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})/;
const SOURCE_BUNDLE_HINT =
  /(?:\/assets\/[\w.-]+\.js\b|\/static\/js\/[\w.-]+\.js\b|[\w.-]+\.(?:bundle|chunk)\.js\b|\.js\.map\b|\/\.git\/HEAD\b|源码(?:泄漏|泄露|压缩包|备份|下载))/i;
const SOURCE_BUNDLE_NEGATIVE_HINT =
  /(?:已审计|已完成.{0,8}审计|未发现.{0,12}(?:源码|bundle|敏感|硬编码)|404|不存在)/i;

/** Does the Fact describe something that *is* a secret to be used? */
function looksLikeCredential(content: string): boolean {
  // A failed brute force or negative auth-injection test is the *absence* of a credential,
  // not a credential. Without this veto the chain rules derive "use this credential to log in"
  // from a negative check — precisely the wrong next step.
  if (isBruteForceFailure(content)) return false;
  if (CREDENTIAL_NEGATIVE_HINT.test(content)) return false;
  return CREDENTIAL_HINT.test(content);
}

/**
 * The ordered rule table.
 *
 * The `path` returned by a rule is the same namespace the corresponding
 * Subagent is expected to write its follow-up Facts into, so the planner and
 * the coverage view group them consistently.
 */
export const CHAIN_RULES: readonly ChainRule[] = [
  {
    kind: "session",
    matches: (fact) => SESSION_HINT.test(fact.content) && !SESSION_NEGATIVE_HINT.test(fact.content),
    path: (fact) => `enum/${slug(fact.path)}`,
    describe: () =>
      "已获得认证会话/凭据 —— 在已认证身份下枚举可访问的接口、文件与数据，寻找 flag 或通往内网的跳板",
  },
  {
    kind: "credential",
    matches: (fact) => looksLikeCredential(fact.content),
    path: () => "cred/use",
    describe: () =>
      "已获得凭据 —— 立即用这组凭据验证已发现的关联服务与入口，不要停在“已发现凭据”",
  },
  {
    kind: "privilege",
    matches: (fact) =>
      // Only a Fact the agent already filed as a finding may license an
      // exploit line. `surface/*` is survey output: route maps, WAF policy
      // calibration, and negative probes whose path never got the `negative/`
      // prefix all live there, and matching them turned 8 of 10 derivations
      // on a real task into exploits of things that were never bypassed.
      /^(?:vuln|cred|auth|privesc|lateral)\//i.test(fact.path) &&
      PRIVILEGE_HINT.test(fact.content) &&
      !PRIVILEGE_NEGATIVE_HINT.test(fact.content),
    path: (fact) => `exploit/${slug(fact.path.replace(/^(?:vuln|cred|auth)\//, ""))}`,
    describe: () =>
      "已获得越权/提权身份且目标已接受 —— 立即在该身份下定位并打穿高价值 Sink（配置、凭据、文件、内部服务），不要停在「绕过成功」",
  },
  {
    kind: "execution",
    matches: (fact) =>
      !fact.path.startsWith("negative/") &&
      EXECUTION_HINT.test(fact.content) &&
      !EXECUTION_NEGATIVE_HINT.test(fact.content),
    path: () => "harvest/exec",
    describe: () =>
      "已获得执行权限 —— 立即定位目标数据并审计当前环境中的本地应用代码、配置与关联内部服务，勿先做无根据的外部盲扫",
  },
  {
    kind: "read",
    matches: (fact) =>
      !fact.path.startsWith("negative/") &&
      !fact.path.startsWith("harvest/") &&
      READ_HINT.test(fact.content) &&
      !READ_NEGATIVE_HINT.test(fact.content),
    path: () => "harvest/read",
    describe: () =>
      "已获得数据/文件读取能力 —— 直接沿当前读取路径检索目标数据、环境运行状态与关键配置，不要另起无关路线",
  },
  {
    kind: "audit",
    matches: (fact) =>
      !fact.path.startsWith("negative/") &&
      !fact.path.startsWith("source/") &&
      !fact.path.startsWith("harvest/") &&
      SOURCE_BUNDLE_HINT.test(fact.content) &&
      !SOURCE_BUNDLE_NEGATIVE_HINT.test(fact.content),
    path: () => "source/audit",
    describe: () =>
      "发现源码或前端产物线索 —— 立即获取并审计路由、鉴权、参数与硬编码凭据，不要盲目字典猜解",
  },
  {
    kind: "host",
    matches: (fact) =>
      HOST_HINT.test(fact.content) &&
      /(主机|host|服务|端口|port|网段|可达|recon|扫描)/i.test(fact.content),
    path: (fact) => `recon/${slug(fact.path)}`,
    describe: () =>
      "发现新主机或可达网段 —— 对新目标做基础侦察与组件指纹识别，寻找可用入口（勿重复扫描已知主机）",
  },
];

/** Map a Fact onto the first rule whose premise it satisfies. */
export function classifyFact(fact: Fact): ChainRuleKind | null {
  for (const rule of CHAIN_RULES) {
    try {
      if (rule.matches(fact)) return rule.kind;
    } catch {
      /* a malformed content string must not break the sweep */
    }
  }
  return null;
}

/** A direction the rules derived from one Fact. */
export interface DerivedDirection {
  kind: ChainRuleKind;
  description: string;
  path: string;
  fromFactId: string;
  /** The Possibility id, once declared. */
  possibilityId: string;
}

export interface ChainRulesInput {
  graph: GraphService;
  repos: Repositories;
  taskId: string;
  /** The Facts committed by the turn that just finished. */
  facts: readonly Fact[];
  /** Cap on declarations per call. Default 3 (the dispatch width). */
  maxPerBatch?: number;
  /** Creator label written onto the Possibility. */
  creator?: string;
  /**
   * When the Task's Goals are already all satisfied, nothing is declared —
   * there is no objective left to advance toward.
   */
  stopWhenGoalsDone?: boolean;
}

/**
 * Derive and declare the follow-up directions licensed by `facts`.
 *
 * Returns the declarations that actually landed (skipping duplicates and
 * capped at `maxPerBatch`), so the caller can log them and the planner sees
 * them on the next round.
 */
export function applyChainRules(input: ChainRulesInput): DerivedDirection[] {
  const { graph, repos, taskId, facts } = input;
  const maxPerBatch = Math.max(1, input.maxPerBatch ?? 3);
  const creator = input.creator ?? "chain-rules";
  const derived: DerivedDirection[] = [];

  if (facts.length === 0) return derived;
  if (input.stopWhenGoalsDone !== false) {
    const goals = repos.goals.listByTask(taskId);
    if (goals.length > 0 && goals.every((goal) => goal.satisfied)) return derived;
  }

  // The dedupe key is the source Fact, not the description: if any
  // Possibility — ours or an agent's — already cites this Fact, the
  // implication is on the board and a second copy is noise.
  const cited = new Set<string>();
  for (const possibility of repos.possibilities.listByTaskWithSources(taskId)) {
    if (possibility.creator === "causal-link") continue;
    for (const sourceId of possibility.sources ?? []) cited.add(sourceId);
  }

  // Also suppress a *fresh* declaration against a line that already exists
  // with the same path and near-identical meaning. Content addresses the
  // Fact, but two different Facts can license the same next step (e.g. two
  // credential Facts), and the planner does not need both.
  const existingPossibilities = repos.possibilities.listByTaskWithSources(taskId);
  const taskFactsById = new Map(repos.facts.listByTask(taskId).map((f) => [f.id, f]));
  const extractIps = (text: string): string[] => text.match(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g) ?? [];

  const task = repos.tasks.get(taskId);
  const containerEntryIps = new Set<string>();
  for (const asset of repos.assets.listByTask(taskId)) {
    const isEntryAsset =
      typeof asset.meta["container_status"] === "string" ||
      Boolean(task?.externalId && asset.meta["unique_code"] === task.externalId);
    if (!isEntryAsset) continue;
    for (const ip of extractIps(asset.name)) {
      containerEntryIps.add(ip);
    }
  }

  // Suppress re-declaring any path that is already open OR currently active.
  // Also suppress re-declaring generic `harvest/read` / `harvest/exec` when one
  // already ran on the same host (or on the task's container entrypoint across
  // restarts), so multi-round discoveries do not spawn duplicate harvest loops.
  const declaredPaths = new Set<string>();
  const harvestedIpsByPath = new Map<string, Set<string>>();
  for (const possibility of existingPossibilities) {
    if (
      isOpenPossibility(possibility) ||
      (possibility.owner &&
        !possibility.toFactId &&
        !possibility.toGoalId &&
        !possibility.supersededAt)
    ) {
      declaredPaths.add(possibility.path);
    }
    if (possibility.path === "harvest/read" || possibility.path === "harvest/exec") {
      let ips = harvestedIpsByPath.get(possibility.path);
      if (!ips) {
        ips = new Set<string>();
        harvestedIpsByPath.set(possibility.path, ips);
      }
      const relatedFactIds = new Set<string>(possibility.sources ?? []);
      if (possibility.toFactId) relatedFactIds.add(possibility.toFactId);
      for (const targetId of repos.possibilities.listTargets(possibility.id)) {
        relatedFactIds.add(targetId);
      }
      let sawAnyIp = false;
      let touchedEntryIp = false;
      for (const srcId of relatedFactIds) {
        const srcFact = taskFactsById.get(srcId);
        if (!srcFact) continue;
        for (const ip of extractIps(srcFact.content)) {
          sawAnyIp = true;
          ips.add(ip);
          if (containerEntryIps.has(ip)) touchedEntryIp = true;
        }
      }
      if (touchedEntryIp || !sawAnyIp) {
        for (const entryIp of containerEntryIps) ips.add(entryIp);
      }
    }
  }

  // Newest first: the most recent finding is the most actionable.
  const ordered = [...facts].sort((a, b) => b.seq - a.seq);

  for (const fact of ordered) {
    if (derived.length >= maxPerBatch) break;
    if (
      fact.path.startsWith("__") ||
      fact.path.startsWith("validation/") ||
      fact.path.startsWith("negative/")
    ) {
      continue;
    }
    if (cited.has(fact.id)) continue;

    const kind = classifyFact(fact);
    if (!kind) continue;

    const rule = CHAIN_RULES.find((candidate) => candidate.kind === kind);
    if (!rule) continue;

    const path = rule.path(fact);
    if (declaredPaths.has(path)) continue;
    const priorIps = harvestedIpsByPath.get(path);
    if (priorIps !== undefined) {
      const factIps = extractIps(fact.content);
      const hasNewHostIp = factIps.some((ip) => !priorIps.has(ip));
      if (!hasNewHostIp) continue;
    }

    // A rule's `from` is the Fact that licensed it — never empty, which is
    // the invariant `declarePossibility` enforces.
    try {
      const possibility = graph.declarePossibility({
        taskId,
        description: rule.describe(fact),
        from: [fact.id],
        path,
        creator,
      });
      declaredPaths.add(path);
      derived.push({
        kind,
        description: possibility.description,
        path,
        fromFactId: fact.id,
        possibilityId: possibility.id,
      });
    } catch {
      // A dangling reference here would mean the Fact vanished mid-call,
      // which cannot happen inside one process. Skip rather than throw: a
      // failed chain rule must never fail the turn that produced it.
    }
  }

  return derived;
}

/**
 * The currently open directions, grouped by rule family.
 *
 * Used by the coverage view (#39) so the planner can see which stage lines
 * are already waiting versus which are untouched.
 */
export function openDirectionsByKind(
  possibilities: readonly PossibilityWithSources[],
): Record<ChainRuleKind, PossibilityWithSources[]> {
  const groups: Record<ChainRuleKind, PossibilityWithSources[]> = {
    credential: [],
    session: [],
    privilege: [],
    execution: [],
    read: [],
    audit: [],
    host: [],
  };
  for (const possibility of possibilities) {
    if (possibility.toFactId || possibility.toGoalId) continue;
    const kind = pathToKind(possibility.path);
    if (kind) groups[kind].push(possibility);
  }
  return groups;
}

/** Reverse-map a Possibility path onto the rule family that would create it. */
export function pathToKind(path: string): ChainRuleKind | null {
  const head = path.split("/")[0]?.toLowerCase() ?? "";
  switch (head) {
    case "cred":
      return "credential";
    case "enum":
      return "session";
    case "exploit":
      return "privilege";
    case "harvest":
      return "execution";
    case "source":
      return "audit";
    case "recon":
      return "host";
    default:
      return null;
  }
}

/** A filesystem-safe fragment of a Fact's namespace, for use inside a path. */
function slug(value: string): string {
  const cleaned = value
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned.length > 0 ? cleaned.slice(0, 40) : "target";
}
