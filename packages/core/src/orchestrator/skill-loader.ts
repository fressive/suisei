import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { detectRepoRoot } from "../agent/sandbox-tools.ts";
import type { VulnerabilityIntelPlugin } from "../plugins/types.ts";
import type { Fact, Possibility } from "../types.ts";
import type { PromptAsset } from "../agent/prompts.ts";
import { isBinaryCategory } from "./category.ts";

export type BuiltinSkillName = string;

export interface BuiltinSkillDescriptor {
  name: BuiltinSkillName;
  dir: string;
  skillMdPath: string;
}

export interface SelectOnDemandSkillsInput {
  category?: string;
  possibility: Pick<Possibility, "description" | "path">;
  facts: readonly Fact[];
  assets: readonly PromptAsset[];
  taskOrigin?: string;
  intelPlugins?: readonly VulnerabilityIntelPlugin[];
  repoRoot?: string;
  /** Override container skills directory (defaults to `/opt/suisei-skills`, mainly for tests). */
  containerSkillsRoot?: string;
}

export interface OnDemandSkillSelection {
  /** Skill paths/files mounted natively via Pi's `DefaultResourceLoader` (`<available_skills>`). */
  additionalSkillPaths: string[];
  /** All skill & intel directories allowed for read/exec inside the sandbox. */
  extraReadOnlyPaths: string[];
  /** Names of built-in skills mounted into `<available_skills>` for this run. */
  mountedBuiltinNames: BuiltinSkillName[];
}

const LINUX_PRIVESC_SIGNAL_RE =
  /(?:\b(?:privesc|priv.?esc|suid|sgid|sudo|pkexec|polkit|dirtypipe|dirtycow|pwnkit|kernel|uname|linux-exploit|linpeas|foothold|webshell|reverse.?shell|rce|www-data|uid=\d+|capabilities|getcap|docker\.sock|gtfobins|lpe)\b|提权|内核|低权限|立足点|反弹\s*shell)/i;

const DEFAULT_CONTAINER_SKILLS_ROOT = "/opt/suisei-skills";
let cachedDefaultBuiltinSkills: BuiltinSkillDescriptor[] | undefined;

function discoverBuiltinSkills(
  repoRoot?: string,
  containerSkillsRoot = DEFAULT_CONTAINER_SKILLS_ROOT,
): BuiltinSkillDescriptor[] {
  if (!repoRoot && containerSkillsRoot === DEFAULT_CONTAINER_SKILLS_ROOT && cachedDefaultBuiltinSkills !== undefined) {
    return cachedDefaultBuiltinSkills;
  }

  const candidateRoots: string[] = [];
  if (repoRoot) {
    const repoSkillsRoot = join(repoRoot, "skills");
    candidateRoots.push(repoSkillsRoot);
    // Inside the runtime container `detectRepoRoot()` resolves `/app` (from package.json),
    // while Dockerfile installs built-in skills to `/opt/suisei-skills` rather than `/app/skills`.
    if (!existsSync(repoSkillsRoot)) {
      candidateRoots.push(containerSkillsRoot);
    }
  } else {
    candidateRoots.push(containerSkillsRoot);
    const detectedRoot = detectRepoRoot();
    if (detectedRoot) {
      candidateRoots.push(join(detectedRoot, "skills"));
    }
  }

  const resolved: BuiltinSkillDescriptor[] = [];
  const seenNames = new Set<string>();
  for (const skillsRoot of candidateRoots) {
    if (!existsSync(skillsRoot)) continue;
    const entries = readdirSync(skillsRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (seenNames.has(entry.name)) continue;
      const dir = join(skillsRoot, entry.name);
      const skillMdPath = join(dir, "SKILL.md");
      if (!existsSync(skillMdPath)) continue;
      seenNames.add(entry.name);
      resolved.push({ name: entry.name, dir, skillMdPath });
    }
  }

  if (!repoRoot && containerSkillsRoot === DEFAULT_CONTAINER_SKILLS_ROOT) {
    cachedDefaultBuiltinSkills = resolved;
  }
  return resolved;
}

function buildBinarySignalCorpus(input: SelectOnDemandSkillsInput): string {
  const chunks: string[] = [input.possibility.description, input.possibility.path];
  if (input.taskOrigin) chunks.push(input.taskOrigin);
  for (const fact of input.facts) {
    chunks.push(fact.path, fact.content);
  }
  return chunks.join("\n");
}

/**
 * Resolve category-appropriate built-in and plugin Skills for Pi's native
 * `<available_skills>` loader (`additionalSkillPaths` + `read`), avoiding any
 * separate `load_skill` tool split.
 *
 * Non-binary tasks mount all built-in skills so the stable `<available_skills>`
 * manifest stays cacheable and any mid-run surface discovery can `read` its
 * `SKILL.md` directly. Binary tasks suppress Web-oriented skills to stay focused.
 */
export function selectOnDemandSkills(input: SelectOnDemandSkillsInput): OnDemandSkillSelection {
  const binaryTask = isBinaryCategory(input.category);
  const pathLower = input.possibility.path.trim().toLowerCase();
  const binaryCorpus = binaryTask ? buildBinarySignalCorpus(input) : "";

  const resolved = discoverBuiltinSkills(input.repoRoot, input.containerSkillsRoot);

  const additionalSkillPaths: string[] = [];
  const mountedBuiltinNames: BuiltinSkillName[] = [];

  const intelPlugins = (input.intelPlugins ?? []).filter(
    (plugin) => plugin.supportsCategory?.(input.category) ?? !binaryTask,
  );
  for (const plugin of intelPlugins) {
    for (const skillPath of plugin.getSkillPaths?.() ?? []) {
      if (skillPath && !additionalSkillPaths.includes(skillPath)) {
        additionalSkillPaths.push(skillPath);
      }
    }
  }

  for (const skill of resolved) {
    const mountForBinary =
      (skill.name === "linux-exploit-suggester" || skill.name === "solve-kb") &&
      (pathLower.startsWith("privesc") ||
        pathLower.startsWith("lateral") ||
        pathLower.startsWith("post-exploit") ||
        LINUX_PRIVESC_SIGNAL_RE.test(binaryCorpus));
    if (!binaryTask || mountForBinary) {
      additionalSkillPaths.push(skill.dir);
      mountedBuiltinNames.push(skill.name);
    }
  }

  const extraReadOnlyPaths = Array.from(
    new Set([
      ...intelPlugins.flatMap((plugin) => plugin.getReadOnlyPaths?.() ?? []),
      ...resolved.map((skill) => skill.dir),
    ]),
  );

  return {
    additionalSkillPaths,
    extraReadOnlyPaths,
    mountedBuiltinNames,
  };
}
