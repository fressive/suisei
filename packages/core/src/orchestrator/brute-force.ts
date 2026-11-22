/**
 * Brute-force discipline — the single source of truth.
 *
 * The rules live in one module because four call sites depend on them and
 * they used to disagree: the agent prompt forbade brute force, the planner
 * prompt forbade it, yet the coverage catalogue listed "登录爆破" as an
 * untried surface and pushed it as work to do.
 *
 * The scope of this module is *policy*, not enforcement of the agent's shell.
 * An agent may still run `hydra` directly; what the policy fixes is that
 * nobody — planner, coverage catalogue or chain rules — treats a failed
 * brute force as a discovered credential, and that a bounded failure says
 * what it covered.
 */

/** Wordlist tiers an agent may reach for, smallest first. */
export const BRUTE_FORCE_WORDLIST_TIERS = [
  "common-100.txt",
  "common-1k.txt",
  "common-10k.txt",
  "common-100k.txt",
] as const;

/**
 * The largest wordlist an agent may use without a concrete hint.
 *
 * `common-100k.txt` and `rockyou` are reachable, but only once the target
 * itself points at a credential.
 */
export const BRUTE_FORCE_MAX_TIER_WITHOUT_HINT = "common-1k.txt";

/** Where each list kind lives inside the runtime image. */
export const BRUTE_FORCE_LIST_PATHS = {
  passwords: "/usr/share/wordlists/passwords/",
  usernames: "/usr/share/wordlists/usernames/",
  defaultCreds: "/usr/share/wordlists/default-creds/all.txt",
} as const;

/**
 * Phrasings that mean "the brute force did not work".
 *
 * A failed attempt must never read as a discovered credential: the chain
 * rules would otherwise derive "use this credential to log in" from it, which
 * is the exact opposite of what the failure says.
 */
export const BRUTE_FORCE_FAILURE_HINT =
  /(爆破|猜解|穷举|试(?:码|口令|密码))[^，。;；]{0,16}(失败|无果|未命中|不中|没成功|无效|超时|无解)|(?:弱口令|口令|密码|凭据)[^，。;；]{0,10}(失败|无果|未命中|无效)|失败[^，。;；]{0,10}(爆破|猜解|穷举|口令|密码|凭据|弱口令)|(?:无|未|没)[^，。;；]{0,6}(成功|命中|匹配|找到)|(?:wrong|incorrect|failed|no match|not found|exhausted)/i;

/**
 * Phrasings that mean "the brute force worked".
 *
 * Only these may be read as a credential.
 */
export const BRUTE_FORCE_SUCCESS_HINT =
  /(爆破|猜解|穷举)[^，。;；]{0,16}(成功|得到|命中|拿下|通过|成功登录)|成功[^，。;；]{0,10}(爆破|猜解|穷举)/i;

/** Does this Fact report a *failed* credential attempt? */
export function isBruteForceFailure(content: string): boolean {
  return BRUTE_FORCE_FAILURE_HINT.test(content);
}

/**
 * Does this Fact report a *successful* credential attempt?
 *
 * A failure wins over a success phrase: "爆破失败，未命中" contains 爆破 but
 * must never be read as a credential.
 */
export function isBruteForceSuccess(content: string): boolean {
  return BRUTE_FORCE_SUCCESS_HINT.test(content) && !isBruteForceFailure(content);
}

/**
 * The agent-facing rule text.
 *
 * Rendered into the Subagent system prompt. It names the concrete wordlist
 * paths so the agent does not have to discover them, and it states the size
 * ceiling explicitly.
 */
export const BRUTE_FORCE_AGENT_RULE =
  "- **禁止在无明显提示下进行爆破**：无源码/配置/页面明确依据时勿盲目爆破登录/SSH/密钥/哈希；有线索时仅用小规模常用词表配全量已枚举用户名定向验证，严禁误将目录词表（如 `onelistforall*.txt`）当作密码词表——口令词表用 `/usr/share/wordlists/passwords/`（`common-100.txt`/`common-1k.txt`/`common-10k.txt`/`common-100k.txt`），用户名词表用 `/usr/share/wordlists/usernames/`，设备默认凭据用 `/usr/share/wordlists/default-creds/all.txt`（`user:pass`）；无明确线索时禁止直接使用 10 万级词表。";

/**
 * The planner-facing rule text.
 *
 * The planner has no tools and never reads the wordlist catalogue, so it
 * cannot judge whether a direction already used a big list. Give it the same
 * tier vocabulary the agent has, plus the negative-conclusion check.
 */
export const BRUTE_FORCE_PLANNER_RULE =
  "- **禁止在无明显提示下规划爆破方向**：无源码/配置/页面明确依据时勿规划口令/密钥/Token 爆破，优先漏洞利用与认证绕过；确需定向验证时按口令词表分级（`common-100.txt`→`common-1k.txt`→`common-10k.txt`→`common-100k.txt`，位于 `/usr/share/wordlists/passwords/`），无明确线索时不得规划 10 万级词表。";

/**
 * The negative-conclusion rule for the *writer* (Subagent).
 *
 * The agent is the one that has to state what a failed attempt actually
 * covered, so it carries the write-side requirement: name the users, the
 * wordlist and the size.
 */
export const BRUTE_FORCE_NEGATIVE_RULE =
  "- **严谨限定负结论边界**：失败类 `record_fact` 须标明实测用户名列表、词表规模与端口（并写明所用词表路径与条目数），严禁由单用户失败外推到全部已枚举账户。";

/**
 * The negative-conclusion rule for the *reader* (Planner).
 *
 * The planner never writes facts, so its rule is about how to read one: a
 * "爆破失败" Fact is only valid for the users and wordlist it names.
 */
export const BRUTE_FORCE_NEGATIVE_CHECK_RULE =
  "- **核验负结论的覆盖边界**：遇到「口令/爆破失败」Fact 先核查实际覆盖用户名与词表（如仅测 `admin`、误用路径词表或词表过小时，勿外推否决其他已枚举用户）。";

/**
 * Require a failed brute force to state what it actually covered.
 *
 * A bounded failure ("tried 3 users x 100 passwords") is useful evidence.
 * An unbounded one ("爆破失败") reads as "this credential is not guessable"
 * and can wrongly close off a direction.
 *
 * Returns a rejection reason, or `null` when the Fact is acceptable.
 */
export function validateBruteForceNegative(content: string): { reason: string } | null {
  if (!isBruteForceFailure(content)) return null;
  // Accept any statement of scope: a wordlist name, a user/password count,
  // or an explicit "users x passwords" product.
  const hasScope =
    /wordlist|词表|common-\d+|rockyou|darkweb|probable|ncsc/i.test(content) ||
    /\d+\s*[x×*]\s*\d+/i.test(content) ||
    /\d+\s*(?:个)?(?:用户|账户|账号|口令|密码|passwords?|users?|credentials?)/i.test(content);
  if (hasScope) return null;
  return {
    reason:
      "负结论须写明实测范围（用户列表、词表路径与条目数或尝试次数），" +
      '例如「SSH 22: 3 users x 100 passwords (common-100.txt) 全部失败」——' +
      "未写明范围的失败结论会被读成「该凭据不可猜」，从而误关方向。",
  };
}
