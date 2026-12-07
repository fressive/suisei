import { normalizeAssetBanner, normalizeAssetComponents } from "../graph/asset-meta.ts";
import { parsePossibilityCostProfile } from "../graph/possibility-cost.ts";
import type { AssetComponent, PossibilityCostProfile } from "../types.ts";

/**
 * Structured output parsing (spec §4.3).
 *
 * LLMs rarely emit clean JSON on their own — they wrap it in prose, fence it
 * in ```json blocks, or trail an explanation. The parser tries, in order:
 *
 *   1. whole-text JSON
 *   2. ```json fenced block
 *   3. any fenced block
 *   4. scanning for `{` positions and using `JSON.raw_decode` on each
 *
 * The scan is the reliable fallback: it finds the first balanced object that
 * actually decodes, which handles prose-wrapped JSON without needing the
 * model to be well-behaved.
 */

export interface CandidateFact {
  content: string;
  path: string;
  asset?: string | null;
  dynamic?: boolean;
  milestone?: boolean;
  product?: string | null;
  version?: string | null;
  banner?: string | null;
  components?: AssetComponent[] | null;
}

export interface CandidatePossibility {
  from: string[];
  description: string;
  path?: string;
  costProfile?: PossibilityCostProfile;
}

export interface AgentSubmission {
  facts: CandidateFact[];
  possibilities: CandidatePossibility[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Extract the first JSON object (optionally matching `predicate`) from arbitrary text.
 *
 * Uses `JSON.raw_decode` at each `{` position so that a JSON object embedded
 * in prose is decoded correctly rather than being truncated at the first
 * internal `}`.
 */
export function extractJsonObject(
  text: string,
  predicate?: (obj: Record<string, unknown>) => boolean,
): unknown {
  const trimmed = text.trim();
  if (!trimmed) return undefined;

  const matches = (candidate: unknown): boolean => {
    if (!predicate) return true;
    return isPlainObject(candidate) && predicate(candidate);
  };

  // 1. Whole text.
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (matches(parsed)) return parsed;
  } catch {
    /* fall through */
  }

  // 2. ```json fenced block, then 3. any fenced block.
  const fenced = findFencedBlocks(trimmed);
  for (const block of fenced) {
    try {
      const parsed: unknown = JSON.parse(block);
      if (matches(parsed)) return parsed;
    } catch {
      /* try the next block */
    }
  }

  // 4. Scan for a decodable object.
  return scanForJsonObject(trimmed, predicate);
}

function findFencedBlocks(text: string): string[] {
  const blocks: string[] = [];
  const fence = /```(?:json|JSON)?\s*\n?([\s\S]*?)```/g;
  let match = fence.exec(text);
  while (match !== null) {
    const body = match[1];
    if (body !== undefined) blocks.push(body.trim());
    match = fence.exec(text);
  }
  return blocks;
}

function scanForJsonObject(
  text: string,
  predicate?: (obj: Record<string, unknown>) => boolean,
): unknown {
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== "{") continue;
    const slice = text.slice(i);
    const decoded = decodeFirst(slice);
    if (decoded !== undefined && (!predicate || (isPlainObject(decoded) && predicate(decoded)))) {
      return decoded;
    }
  }
  return undefined;
}

/** `JSON.parse` with a reviver is not enough — use raw_decode semantics. */
function decodeFirst(text: string): undefined {
  // Node's JSON.parse rejects trailing content. Try progressively shorter
  // prefixes by tracking brace depth and string state.
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }
    if (char === '"') {
      inString = true;
      continue;
    }
    if (char === "{") {
      depth++;
    } else if (char === "}") {
      depth--;
      if (depth === 0) {
        const candidate = text.slice(0, i + 1);
        try {
          return JSON.parse(candidate);
        } catch {
          return undefined;
        }
      }
    }
  }
  return undefined;
}

/**
 * Parse an agent's final reply into a submission.
 *
 * Returns `null` when nothing parseable is found — the caller then discards
 * the batch (spec §4.3: "any invalid entry discards the whole batch").
 */
export function parseSubmission(text: string): AgentSubmission | null {
  const raw = extractJsonObject(
    text,
    (obj) => Array.isArray(obj["facts"]) || Array.isArray(obj["possibilities"]),
  );
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;

  const facts: CandidateFact[] = [];
  const rawFacts = obj["facts"];
  if (Array.isArray(rawFacts)) {
    for (const entry of rawFacts) {
      const parsed = parseCandidateFact(entry);
      if (parsed) facts.push(parsed);
    }
  }

  const possibilities: CandidatePossibility[] = [];
  const rawPossibilities = obj["possibilities"];
  if (Array.isArray(rawPossibilities)) {
    for (const entry of rawPossibilities) {
      const parsed = parseCandidatePossibility(entry);
      if (parsed) possibilities.push(parsed);
    }
  }

  // An object with neither key is not a submission at all.
  if (!Array.isArray(rawFacts) && !Array.isArray(rawPossibilities)) {
    return null;
  }
  return { facts, possibilities };
}

function readCandidateString(obj: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "string") {
      const trimmed = val.trim();
      if (trimmed) return trimmed;
    }
  }
  return null;
}

function parseCandidateFact(entry: unknown): CandidateFact | null {
  if (!entry || typeof entry !== "object") return null;
  const obj = entry as Record<string, unknown>;
  const content = typeof obj["content"] === "string" ? obj["content"].trim() : "";
  if (!content) return null;
  const path = typeof obj["path"] === "string" ? obj["path"].trim() : "";
  const asset = readCandidateString(obj, ["asset", "assetId"]);
  const productRaw = readCandidateString(obj, ["product", "assetProduct", "asset_product"]);
  const versionRaw = readCandidateString(obj, ["version", "assetVersion", "asset_version"]);
  const bannerCandidate = readCandidateString(obj, [
    "banner",
    "assetBanner",
    "asset_banner",
    "httpTitle",
    "http_title",
  ]);
  const bannerRaw = bannerCandidate ? normalizeAssetBanner(bannerCandidate) : null;
  const componentsRaw = normalizeAssetComponents(obj["components"] ?? obj["assetComponents"]);
  const dynamicRaw = obj["dynamic"] ?? obj["stateSetup"];
  const dynamic = typeof dynamicRaw === "boolean" ? dynamicRaw : undefined;
  const milestoneRaw = obj["milestone"] ?? obj["breakthrough"];
  const milestone = typeof milestoneRaw === "boolean" ? milestoneRaw : undefined;
  return {
    content,
    path,
    asset: asset || null,
    ...(dynamic !== undefined ? { dynamic } : {}),
    ...(milestone !== undefined ? { milestone } : {}),
    ...(productRaw ? { product: productRaw } : {}),
    ...(versionRaw ? { version: versionRaw } : {}),
    ...(bannerRaw ? { banner: bannerRaw } : {}),
    ...(componentsRaw.length > 0 ? { components: componentsRaw } : {}),
  };
}

function parseCandidatePossibility(entry: unknown): CandidatePossibility | null {
  if (!entry || typeof entry !== "object") return null;
  const obj = entry as Record<string, unknown>;
  const description = typeof obj["description"] === "string" ? obj["description"].trim() : "";
  if (!description) return null;

  let from: string[] = [];
  const rawFrom = obj["from"];
  if (Array.isArray(rawFrom)) {
    from = rawFrom.filter((v): v is string => typeof v === "string" && v.length > 0);
  } else if (typeof rawFrom === "string" && rawFrom.length > 0) {
    from = [rawFrom];
  }

  const path = typeof obj["path"] === "string" ? obj["path"].trim() : "";
  const costProfile = parsePossibilityCostProfile(
    obj["cost_profile"] ?? obj["costProfile"] ?? obj,
  );
  return {
    from,
    description,
    path: path || undefined,
    ...(costProfile ? { costProfile } : {}),
  };
}
