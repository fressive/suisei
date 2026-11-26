import { existsSync } from "node:fs";
import { join } from "node:path";
import { detectRepoRoot } from "../agent/sandbox-tools.ts";

/**
 * Brute-force wordlist catalogue and fact-outcome classifiers.
 *
 * Keeps the wordlist path constants and separates failed brute-force facts
 * from discovered credentials so chain rules never misread a failed attempt
 * as a usable login credential.
 */

/** Wordlist tiers an agent may reach for, smallest first. */
export const BRUTE_FORCE_WORDLIST_TIERS = [
  "common-100.txt",
  "common-1k.txt",
  "common-10k.txt",
  "common-100k.txt",
] as const;

/** Where each list kind lives inside the runtime image. */
export const BRUTE_FORCE_LIST_PATHS = {
  passwords: "/usr/share/wordlists/passwords/",
  usernames: "/usr/share/wordlists/usernames/",
  defaultCreds: "/usr/share/wordlists/default-creds/all.txt",
  ctfMicro: "/usr/share/wordlists/ctf-micro/",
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

let cachedDefaultPasswordSpraySkillDir: string | null | undefined;
let cachedDefaultCaptchaSkillDir: string | null | undefined;
let cachedDefaultLinuxPrivescSkillDir: string | null | undefined;
let cachedDefaultTokenUsageFuzzSkillDir: string | null | undefined;
let cachedDefaultWebPathDiscoverySkillDir: string | null | undefined;
let cachedDefaultAssetDiscoverySkillDir: string | null | undefined;
let cachedDefaultPivotHttpProxySkillDir: string | null | undefined;
let cachedDefaultConfigPathFuzzSkillDir: string | null | undefined;

function resolveBuiltinSkillDir(skillName: string, repoRoot?: string): string | undefined {
  const candidates: string[] = [`/opt/suisei-skills/${skillName}`];
  const root = repoRoot ?? detectRepoRoot();
  if (root) {
    candidates.push(join(root, "skills", skillName));
  }
  for (const dir of candidates) {
    if (existsSync(join(dir, "SKILL.md"))) {
      return dir;
    }
  }
  return undefined;
}

/**
 * Resolve the built-in `password-spray-fuzz` Pi Skill directory (`SKILL.md` +
 * `scripts/cred_fuzz_gen.py`) from the runtime container (`/opt/suisei-skills`)
 * or the repository root (`<repoRoot>/skills/password-spray-fuzz`).
 */
export function resolvePasswordSpraySkillDir(repoRoot?: string): string | undefined {
  if (!repoRoot && cachedDefaultPasswordSpraySkillDir !== undefined) {
    return cachedDefaultPasswordSpraySkillDir ?? undefined;
  }
  const found = resolveBuiltinSkillDir("password-spray-fuzz", repoRoot);
  if (!repoRoot) cachedDefaultPasswordSpraySkillDir = found ?? null;
  return found;
}

/**
 * Resolve the built-in `captcha-solver` Pi Skill directory (`SKILL.md` +
 * `scripts/preprocess_captcha.py`) from the runtime container (`/opt/suisei-skills`)
 * or the repository root (`<repoRoot>/skills/captcha-solver`).
 */
export function resolveCaptchaSkillDir(repoRoot?: string): string | undefined {
  if (!repoRoot && cachedDefaultCaptchaSkillDir !== undefined) {
    return cachedDefaultCaptchaSkillDir ?? undefined;
  }
  const found = resolveBuiltinSkillDir("captcha-solver", repoRoot);
  if (!repoRoot) cachedDefaultCaptchaSkillDir = found ?? null;
  return found;
}

/**
 * Resolve the built-in `linux-exploit-suggester` Pi Skill directory (`SKILL.md` +
 * `scripts/privesc_enum.sh` + `scripts/linux-exploit-suggester.sh` + `scripts/poc_build.sh`)
 * from `/opt/suisei-skills` or `<repoRoot>/skills/linux-exploit-suggester`.
 */
export function resolveLinuxExploitSuggesterSkillDir(repoRoot?: string): string | undefined {
  if (!repoRoot && cachedDefaultLinuxPrivescSkillDir !== undefined) {
    return cachedDefaultLinuxPrivescSkillDir ?? undefined;
  }
  const found = resolveBuiltinSkillDir("linux-exploit-suggester", repoRoot);
  if (!repoRoot) cachedDefaultLinuxPrivescSkillDir = found ?? null;
  return found;
}

/**
 * Resolve the built-in `token-usage-fuzz` Pi Skill directory (`SKILL.md` +
 * `references/token-formats.md`) from `/opt/suisei-skills` or `<repoRoot>/skills/token-usage-fuzz`.
 */
export function resolveTokenUsageFuzzSkillDir(repoRoot?: string): string | undefined {
  if (!repoRoot && cachedDefaultTokenUsageFuzzSkillDir !== undefined) {
    return cachedDefaultTokenUsageFuzzSkillDir ?? undefined;
  }
  const found = resolveBuiltinSkillDir("token-usage-fuzz", repoRoot);
  if (!repoRoot) cachedDefaultTokenUsageFuzzSkillDir = found ?? null;
  return found;
}

/**
 * Resolve the built-in `web-path-discovery` Pi Skill directory (`SKILL.md` +
 * `references/ffuf-templates.md`) from `/opt/suisei-skills` or `<repoRoot>/skills/web-path-discovery`.
 */
export function resolveWebPathDiscoverySkillDir(repoRoot?: string): string | undefined {
  if (!repoRoot && cachedDefaultWebPathDiscoverySkillDir !== undefined) {
    return cachedDefaultWebPathDiscoverySkillDir ?? undefined;
  }
  const found = resolveBuiltinSkillDir("web-path-discovery", repoRoot);
  if (!repoRoot) cachedDefaultWebPathDiscoverySkillDir = found ?? null;
  return found;
}

/**
 * Resolve the built-in `asset-discovery` Pi Skill directory (`SKILL.md` +
 * `scripts/asset_fingerprint.py` + `references/fingerprints.md`) from
 * `/opt/suisei-skills` or `<repoRoot>/skills/asset-discovery`.
 */
export function resolveAssetDiscoverySkillDir(repoRoot?: string): string | undefined {
  if (!repoRoot && cachedDefaultAssetDiscoverySkillDir !== undefined) {
    return cachedDefaultAssetDiscoverySkillDir ?? undefined;
  }
  const found = resolveBuiltinSkillDir("asset-discovery", repoRoot);
  if (!repoRoot) cachedDefaultAssetDiscoverySkillDir = found ?? null;
  return found;
}

/**
 * Resolve the built-in `pivot-http-proxy` Pi Skill directory (`SKILL.md` +
 * `scripts/pivot_proxy.py` + `references/relay-backends.md`) from
 * `/opt/suisei-skills` or `<repoRoot>/skills/pivot-http-proxy`.
 */
export function resolvePivotHttpProxySkillDir(repoRoot?: string): string | undefined {
  if (!repoRoot && cachedDefaultPivotHttpProxySkillDir !== undefined) {
    return cachedDefaultPivotHttpProxySkillDir ?? undefined;
  }
  const found = resolveBuiltinSkillDir("pivot-http-proxy", repoRoot);
  if (!repoRoot) cachedDefaultPivotHttpProxySkillDir = found ?? null;
  return found;
}

/**
 * Resolve the built-in `config-path-fuzz` Pi Skill directory (`SKILL.md` +
 * `scripts/config_path_gen.py`) from `/opt/suisei-skills` or `<repoRoot>/skills/config-path-fuzz`.
 */
export function resolveConfigPathFuzzSkillDir(repoRoot?: string): string | undefined {
  if (!repoRoot && cachedDefaultConfigPathFuzzSkillDir !== undefined) {
    return cachedDefaultConfigPathFuzzSkillDir ?? undefined;
  }
  const found = resolveBuiltinSkillDir("config-path-fuzz", repoRoot);
  if (!repoRoot) cachedDefaultConfigPathFuzzSkillDir = found ?? null;
  return found;
}
