/**
 * HackTricks distillation pipeline.
 *
 * Fetches HackTricks pages, extracts the article body, and asks a pi SDK
 * session to rewrite each page as an operational playbook (steps + commands)
 * in English, then assembles one Skill per second-level directory.
 *
 * Usage:
 *   node scripts/hacktricks-distill.mjs fetch  <section>   # download + extract HTML -> .cache
 *   node scripts/hacktricks-distill.mjs distill <section>  # LLM-distill each page -> .cache
 *   node scripts/hacktricks-distill.mjs build  <section>   # assemble skills/<name>/
 *   node scripts/hacktricks-distill.mjs all    <section>
 *
 * Without a section argument, every section in SECTIONS is processed.
 */

import { createHash } from "node:crypto";
import { mkdirSync, existsSync, readFileSync, writeFileSync, readdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CACHE = join(REPO_ROOT, ".cache", "hacktricks");
const SKILLS_ROOT = join(REPO_ROOT, "skills");
const SITE = "https://hacktricks.wiki/en";

/** Parallel page distillations. Tuned to stay inside the gateway's rate limits. */
const DEFAULT_CONCURRENCY = Number(process.env.DISTILL_CONCURRENCY ?? 10);

/** Second-level HackTricks directories we map to one Skill each. */
export const SECTIONS = {
  "pentesting-web": "web-exploitation",
  "network-services-pentesting": "network-services",
  "binary-exploitation": "binary-exploitation",
  "generic-methodologies-and-resources": "methodologies",
  "mobile-pentesting": "mobile-security",
  "AI": "ai-security",
  "crypto": "crypto-analysis",
  "reversing": "reverse-engineering",
  "stego": "steganography",
  "blockchain": "blockchain-security",
  "privacy": "privacy-anonymity",
  "desktop-application-security": "desktop-app-security",
  "generic-hacking": "generic-hacking",
  "industrial-control-systems": "ics-security",
};

// ---------------------------------------------------------------------------
// Fetch
// ---------------------------------------------------------------------------

async function fetchSitemap() {
  const res = await fetch(`${SITE}/sitemap.xml`);
  if (!res.ok) throw new Error(`sitemap ${res.status}`);
  const xml = await res.text();
  const locs = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
  return locs.filter((u) => u.startsWith(`${SITE}/`) && !u.endsWith("/sitemap.xml"));
}

/** Strip chrome, keep the article body plus its heading structure. */
export function extractBody(html) {
  let h = html.replace(/<script[\s\S]*?<\/script>/gi, "").replace(/<style[\s\S]*?<\/style>/gi, "");
  h = h.replace(/<nav[\s\S]*?<\/nav>/gi, "").replace(/<header[\s\S]*?<\/header>/gi, "");

  // The article body lives in `#content` on most pages; some use <article>.
  // Anything else pulls in the nav chrome (language list, course ads).
  const contentAt = h.search(/<div[^>]*id="content"[^>]*>/i);
  const articleAt = h.search(/<article[^>]*>/i);
  const start = contentAt >= 0 ? contentAt : articleAt;
  let body = start >= 0 ? h.slice(start) : h;

  // Strip the promo blocks that sit inside the content column. They must be
  // removed, not used as a cut point: the leading sponsor block appears
  // *before* the article body, so truncating there would drop everything.
  body = body
    // The course-promo paragraph nests <a> inside <a>, so it must be removed
    // as a whole <p>; stripping the inner <a> tags leaves the promo text behind.
    .replace(/<p[^>]*>(?:(?!<\/p>)[\s\S])*?Explore all courses(?:(?!<\/p>)[\s\S])*?<\/p>/gi, "")
    .replace(/<details>[\s\S]*?<summary>\s*Support HackTricks\s*<\/summary>[\s\S]*?<\/details>/gi, "")
    .replace(/<div[^>]*class="[^"]*topsponsor-bsa[^"]*"[\s\S]*?<\/div>\s*<\/div>/gi, "")
    .replace(/<div[^>]*id="bsa-zone[^"]*"[\s\S]*?<\/div>/gi, "")
    .replace(/<a[^>]*class="[^"]*topsponsor[^"]*"[\s\S]*?<\/a>/gi, "")
    .replace(/<p[^>]*class="[^"]*blockquote-tag-title[^"]*"[\s\S]*?<\/p>/gi, "");

  const trimmed = body;

  // Keep headings and code blocks distinguishable, then flatten the rest.
  let out = trimmed
    .replace(/<h([1-4])[^>]*>([\s\S]*?)<\/h\1>/gi, (_, lvl, inner) =>
      `\n\n${"#".repeat(Number(lvl))} ${strip(inner)}\n\n`)
    .replace(/<pre[^>]*>([\s\S]*?)<\/pre>/gi, (_, inner) =>
      `\n\`\`\`\n${strip(inner)}\n\`\`\`\n`)
    .replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, (_, inner) => `\n- ${strip(inner)}`)
    .replace(/<\/p>/gi, "\n\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<table[\s\S]*?<\/table>/gi, (t) => "\n\n" + flattenTable(t) + "\n\n");

  out = strip(out);
  return out
    .replace(/^Sponsored$/gm, "")
    .replace(/^>>$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function flattenTable(t) {
  const rows = [...t.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)];
  return rows
    .map((r) => {
      const cells = [...r[1].matchAll(/<t[hd][^>]*>([\s\S]*?)<\/t[hd]>/gi)].map((c) => strip(c[1]).replace(/\n/g, " "));
      return cells.length ? "| " + cells.join(" | ") + " |" : "";
    })
    .filter(Boolean)
    .join("\n");
}

function strip(s) {
  return decodeEntities(String(s).replace(/<[^>]+>/g, " "))
    .replace(/[ \t]+/g, " ")
    .replace(/ *\n */g, "\n")
    .trim();
}

function decodeEntities(s) {
  return s
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'").replace(/&apos;/g, "'").replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");
}

function pageSlug(url) {
  const rel = url.slice(`${SITE}/`.length);
  return rel.replace(/\/index\.html$/, "").replace(/\.html$/, "");
}

export async function fetchSection(section) {
  const dir = join(CACHE, section);
  mkdirSync(dir, { recursive: true });
  const urls = (await fetchSitemap()).filter((u) => u.startsWith(`${SITE}/${section}/`));
  console.error(`[fetch] ${section}: ${urls.length} pages`);

  let done = 0;
  for (const url of urls) {
    const slug = pageSlug(url);
    const out = join(dir, slug.replace(/\//g, "__") + ".json");
    if (existsSync(out)) { done++; continue; }
    try {
      const res = await fetch(url, { headers: { "user-agent": "Mozilla/5.0 suisei-distill" } });
      if (!res.ok) { console.error(`  ! ${res.status} ${url}`); continue; }
      const body = extractBody(await res.text());
      if (body.length < 200) { console.error(`  ~ too short ${slug} (${body.length})`); continue; }
      writeFileSync(out, JSON.stringify({ url, slug, body }, null, 2));
      done++;
    } catch (err) {
      console.error(`  ! ${slug}: ${err.message}`);
    }
  }
  console.error(`[fetch] ${section}: ${done}/${urls.length} cached`);
  return done;
}

// ---------------------------------------------------------------------------
// Distill (pi SDK)
// ---------------------------------------------------------------------------

const DISTILL_SYSTEM = `You rewrite security documentation into an operational field playbook for an autonomous pentest agent.

Rules:
- Output English only.
- Rewrite, never copy. Produce steps an operator can execute.
- Every technique becomes: a short "When to use" line, numbered actions, and the concrete command(s) where they exist.
- Keep working payloads/commands verbatim inside fenced code blocks. Drop prose, history, ads, author credits, and reference links.
- Keep preconditions explicit (versions, config flags, required access) — a step that only works unpatched is worthless without that.
- Group related techniques under "## <technique name>" headings.
- Maximum 400 lines. Be dense; prefer a table over a paragraph when enumerating.
- Output markdown only, no preamble, no closing commentary, no source citations.`;

const SDK_BRIDGE = join(REPO_ROOT, "packages", "core", "scripts", "pi-sdk-bridge.mjs");

export async function distillPage(page) {
  const { runPrompt } = await import(SDK_BRIDGE);
  const text = await runPrompt({
    cwd: REPO_ROOT,
    systemPrompt: DISTILL_SYSTEM,
    userPrompt: `Page title: ${page.slug}\n\n${page.body}`,
  });
  return text.trim();
}

/**
 * Distill one section with a bounded worker pool.
 *
 * Each page is an independent in-memory pi session, so the only shared state is
 * the on-disk cache; writes are per-file and therefore safe to interleave.
 * `concurrency` keeps the upstream model gateway inside its rate limits while
 * still amortising per-page latency.
 */
export async function distillSection(section, concurrency = DEFAULT_CONCURRENCY) {
  const dir = join(CACHE, section);
  if (!existsSync(dir)) return 0;

  const pending = [];
  let done = 0;
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".json"))) {
    const p = join(dir, f);
    const page = JSON.parse(readFileSync(p, "utf8"));
    if (page.distilled) { done++; continue; }
    pending.push({ path: p, page });
  }
  if (pending.length === 0) return done;

  const total = pending.length + done;
  let cursor = 0;
  let failed = 0;
  const workers = Array.from({ length: Math.min(concurrency, pending.length) }, async () => {
    for (;;) {
      const i = cursor++;
      if (i >= pending.length) return;
      const { path, page } = pending[i];
      try {
        const md = await distillPage(page);
        if (md.length < 150) {
          console.error(`  ~ empty distill ${page.slug}`);
          failed++;
          continue;
        }
        page.distilled = md;
        writeFileSync(path, JSON.stringify(page, null, 2));
        done++;
        if (done % 10 === 0) console.error(`  [${section}] ${done}/${total} …`);
      } catch (err) {
        failed++;
        console.error(`  ! distill ${page.slug}: ${err.message}`);
      }
    }
  });
  await Promise.all(workers);
  console.error(`  [${section}] done ${done}/${total} (failed ${failed})`);
  return done;
}

// ---------------------------------------------------------------------------
// Build skills
// ---------------------------------------------------------------------------

function safeName(slug) {
  return slug.split("/").pop().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

export function buildSection(section) {
  const dir = join(CACHE, section);
  if (!existsSync(dir)) return 0;
  const skillName = SECTIONS[section] ?? section;
  const skillDir = join(SKILLS_ROOT, skillName);
  const refDir = join(skillDir, "references");
  mkdirSync(refDir, { recursive: true });

  const pages = readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")))
    .filter((p) => p.distilled);

  if (pages.length === 0) {
    console.error(`[build] ${skillName}: no distilled pages yet, skipped`);
    return 0;
  }

  const seen = new Map();
  const entries = [];
  for (const p of pages) {
    let base = safeName(p.slug);
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    if (n > 1) base = `${base}-${n}`;
    const title = p.distilled.match(/^#{1,3}\s+(.+)$/m)?.[1] ?? base;
    writeFileSync(join(refDir, `${base}.md`), p.distilled.endsWith("\n") ? p.distilled : p.distilled + "\n");
    entries.push({ file: `references/${base}.md`, title: title.trim() });
  }

  const lines = [
    "---",
    `name: ${skillName}`,
    `description: ${JSON.stringify(describe(skillName, entries))}`,
    "---",
    "",
    `# ${titleCase(skillName)}`,
    "",
    "Distilled playbook. Read the reference that matches your surface before improvising.",
    "",
    "## References",
    "",
    "| Reference | Topic |",
    "|---|---|",
    ...entries.map((e) => `| \`${e.file}\` | ${e.title.replace(/\|/g, "\\|")} |`),
    "",
  ];
  writeFileSync(join(skillDir, "SKILL.md"), lines.join("\n"));
  console.error(`[build] ${skillName}: ${entries.length} references`);
  return entries.length;
}

function titleCase(s) {
  return s.split("-").map((w) => w[0].toUpperCase() + w.slice(1)).join(" ");
}

function describe(name, entries) {
  const topics = entries
    .slice(0, 5)
    .map((e) => e.title.replace(/[:|]/g, "-").replace(/\s+/g, " ").trim())
    .join("; ");
  return `${titleCase(name)} — ${entries.length} references: ${topics}. Steps and commands.`;
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
const [, , cmd, ...rest] = process.argv;
const targets = rest.length ? rest : Object.keys(SECTIONS);

if (!isMain) {
  // imported as a library: expose the functions only
} else if (cmd === "fetch") for (const s of targets) await fetchSection(s);
else if (cmd === "distill") for (const s of targets) await distillSection(s);
else if (cmd === "build") for (const s of targets) buildSection(s);
else if (cmd === "all") {
  for (const s of targets) { await fetchSection(s); await distillSection(s); buildSection(s); }
} else if (cmd === "clean") {
  rmSync(CACHE, { recursive: true, force: true });
} else {
  console.error("usage: hacktricks-distill.mjs <fetch|distill|build|all|clean> [section...]");
  process.exit(1);
}
