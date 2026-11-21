import type { AssetMeta } from "../types.ts";

export const ASSET_FINGERPRINT_FIELDS = ["product", "version", "banner"] as const;
export type AssetFingerprintField = (typeof ASSET_FINGERPRINT_FIELDS)[number];

export interface AssetFingerprintInput {
  product?: string | null;
  version?: string | null;
  banner?: string | null;
}

const HTML_TITLE_RE = /<title\b[^>]*>([\s\S]*?)<\/title>/i;

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&#(\d+);/g, (raw, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : raw;
    })
    .replace(/&#x([0-9a-f]+);/gi, (raw, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : raw;
    })
    .replace(/&nbsp;/gi, " ")
    .replace(/&quot;/gi, '"')
    .replace(/&(?:apos|#39);/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&amp;/gi, "&");
}

/**
 * Extract and normalize the `<title>` text from an HTML snippet or document.
 *
 * Returns `undefined` when no `<title>` element is present, or the normalized
 * single-line title text when matched.
 */
export function extractHttpTitle(html: string): string | undefined {
  const match = HTML_TITLE_RE.exec(html);
  if (!match || match[1] === undefined) return undefined;
  return decodeHtmlEntities(match[1]).replace(/\s+/g, " ").trim();
}

/**
 * Normalize an asset's banner string into a clean single-line value.
 *
 * When given an HTML document or `<title>...</title>` fragment for an HTTP
 * service, extracts the `<title>` text automatically; otherwise collapses
 * whitespace and trims.
 */
export function normalizeAssetBanner(raw: string): string {
  const title = extractHttpTitle(raw);
  if (title !== undefined) {
    return title;
  }
  return raw.replace(/\s+/g, " ").trim();
}

function normalizeAssetField(field: AssetFingerprintField, raw: string): string {
  return field === "banner" ? normalizeAssetBanner(raw) : raw.trim();
}

/**
 * Normalize fingerprint fields (`product`, `version`, `banner`) from either
 * `meta` or explicit top-level patch parameters, marking cleared fields in `unset`.
 */
export function normalizeAssetMetaPatch(
  meta: AssetMeta | undefined,
  extra: AssetFingerprintInput,
): { values: AssetMeta; unset: AssetFingerprintField[] } {
  const values: AssetMeta = meta ? { ...meta } : {};
  const unset: AssetFingerprintField[] = [];

  for (const field of ASSET_FINGERPRINT_FIELDS) {
    const extraVal = extra[field];
    const raw = extraVal !== undefined ? extraVal : values[field];
    if (extraVal === null) {
      delete values[field];
      unset.push(field);
    } else if (typeof raw === "string") {
      const normalized = normalizeAssetField(field, raw);
      if (!normalized) {
        delete values[field];
        unset.push(field);
      } else {
        values[field] = normalized;
      }
    } else if (values[field] === null) {
      delete values[field];
      unset.push(field);
    }
  }

  return { values, unset };
}

/** Merge a normalized metadata patch onto an existing AssetMeta object. */
export function applyMergedAssetMeta(
  base: AssetMeta,
  patch: { values: AssetMeta; unset: AssetFingerprintField[] },
): AssetMeta {
  const next: AssetMeta = { ...base, ...patch.values };
  for (const field of patch.unset) {
    delete next[field];
  }
  return next;
}
