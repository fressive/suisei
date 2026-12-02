import { existsSync, mkdirSync, readFileSync, readdirSync, statSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { basename, join, resolve } from "node:path";

export type CaptchaEvalRoute = "vision" | "script";

export interface CaptchaFixtureItem {
  file: string;
  answer: string;
}

export interface CaptchaEvalCase {
  id: string;
  title: string;
  expectedRoute: CaptchaEvalRoute;
  difficulty: "hard" | "simple";
  frequency: "low" | "high";
  items: CaptchaFixtureItem[];
}

export interface CaptchaFixtureManifest {
  cases: CaptchaEvalCase[];
}

export interface RecordedToolCall {
  toolName: string;
  args: Record<string, unknown>;
  isError?: boolean;
  outputPreview?: string;
}

export interface SkillRunGrade {
  skillTriggered: boolean;
  triggerSignals: string[];
  routeObserved: "vision" | "script" | "mixed" | "none";
  routeCompliant: boolean;
  violations: string[];
  inspectImageCount: number;
  imageReadCount: number;
  pngReadCount: number;
  bmpReadCount: number;
  preprocessedToPng: boolean;
  scriptOcrCount: number;
  ddddocrUsed: boolean;
}

export interface SkillEvalArmResult {
  caseId: string;
  arm: "without_skill" | "with_skill";
  solved: boolean;
  flag: string | null;
  verifyAttempts: number;
  captchaRequests: number;
  totalToolCalls: number;
  totalTokens: number;
  durationMs: number;
  grade: SkillRunGrade;
  error?: string;
}

export interface SkillAbCaseSummary {
  caseId: string;
  expectedRoute: CaptchaEvalRoute;
  withoutSkill: SkillEvalArmResult;
  withSkill: SkillEvalArmResult;
  deltas: {
    solvedDelta: number;
    complianceDelta: number;
    triggerDelta: number;
    tokensDelta: number;
    attemptsDelta: number;
  };
}

export interface SkillAbReport {
  model: string;
  supportsImages: boolean | undefined;
  createdAt: string;
  cases: SkillAbCaseSummary[];
  totals: {
    withoutSolved: number;
    withSolved: number;
    withoutCompliant: number;
    withCompliant: number;
    withoutTriggered: number;
    withTriggered: number;
    withoutTokens: number;
    withTokens: number;
    skillEffective: boolean;
  };
}

export interface SkillContractCheck {
  name: string;
  dir: string;
  frontmatterName: string | null;
  frontmatterDescription: string | null;
  scripts: Array<{ name: string; path: string; executable: boolean }>;
  errors: string[];
}

/** Parse YAML frontmatter `name` and `description` from a `SKILL.md` file. */
export function parseSkillFrontmatter(markdown: string): {
  name: string | null;
  description: string | null;
} {
  const match = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) return { name: null, description: null };
  const body = match[1] ?? "";
  let name: string | null = null;
  let description: string | null = null;
  const lines = body.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const kv = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (!kv) continue;
    const key = kv[1];
    const rawVal = (kv[2] ?? "").trim();
    let val = rawVal.replace(/^["']|["']$/g, "");
    if (/^[>|][+-]?$/.test(rawVal)) {
      const folded: string[] = [];
      let j = i + 1;
      while (j < lines.length) {
        const nextLine = lines[j] ?? "";
        if (nextLine.trim() === "") {
          j += 1;
          continue;
        }
        if (!/^\s+/.test(nextLine)) break;
        folded.push(nextLine.trim());
        j += 1;
      }
      val = folded.join(" ");
      i = j - 1;
    }
    if (key === "name") name = val || null;
    if (key === "description") description = val || null;
  }
  return { name, description };
}

/** Inspect every skill folder under `<repoRoot>/skills/` for structural & permission compliance. */
export function inspectBuiltinSkills(repoRoot: string): SkillContractCheck[] {
  const skillsRoot = join(repoRoot, "skills");
  if (!existsSync(skillsRoot)) return [];
  const entries = readdirSync(skillsRoot, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();

  return entries.map((folderName) => {
    const dir = join(skillsRoot, folderName);
    const skillMdPath = join(dir, "SKILL.md");
    const errors: string[] = [];
    let frontmatterName: string | null = null;
    let frontmatterDescription: string | null = null;

    if (!existsSync(skillMdPath)) {
      errors.push("missing SKILL.md");
    } else {
      const content = readFileSync(skillMdPath, "utf8");
      const parsed = parseSkillFrontmatter(content);
      frontmatterName = parsed.name;
      frontmatterDescription = parsed.description;
      if (!frontmatterName) errors.push("SKILL.md frontmatter missing `name`");
      else if (frontmatterName !== folderName) {
        errors.push(`frontmatter name "${frontmatterName}" does not match folder "${folderName}"`);
      }
      if (!frontmatterDescription) errors.push("SKILL.md frontmatter missing `description`");
    }

    const scriptsDir = join(dir, "scripts");
    const scripts: SkillContractCheck["scripts"] = [];
    if (existsSync(scriptsDir)) {
      for (const item of readdirSync(scriptsDir, { withFileTypes: true })) {
        if (!item.isFile()) continue;
        if (item.name.endsWith(".pyc")) continue;
        const scriptPath = join(scriptsDir, item.name);
        const mode = statSync(scriptPath).mode;
        const executable = (mode & 0o111) !== 0;
        scripts.push({ name: item.name, path: scriptPath, executable });
        if (!executable) {
          errors.push(`script ${item.name} is missing executable bit (+x)`);
        }
      }
    }

    return {
      name: folderName,
      dir,
      frontmatterName,
      frontmatterDescription,
      scripts,
      errors,
    };
  });
}

export function loadCaptchaFixtureManifest(fixturesDir: string): CaptchaFixtureManifest {
  const manifestPath = join(fixturesDir, "manifest.json");
  const raw = JSON.parse(readFileSync(manifestPath, "utf8")) as CaptchaFixtureManifest;
  if (!raw || !Array.isArray(raw.cases)) {
    throw new Error(`Invalid captcha fixture manifest at ${manifestPath}`);
  }
  return raw;
}

function readToolPath(args: Record<string, unknown>): string {
  for (const key of ["path", "file_path", "filePath", "target"]) {
    const val = args[key];
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return "";
}

function readBashCommand(args: Record<string, unknown>): string {
  for (const key of ["command", "cmd"]) {
    const val = args[key];
    if (typeof val === "string" && val.trim()) return val;
  }
  return "";
}

function readWriteContent(args: Record<string, unknown>): string {
  const val = args["content"];
  return typeof val === "string" ? val : "";
}

/**
 * Grade whether a Subagent's recorded tool calls triggered `captcha-solver`
 * and obeyed the frequency/difficulty routing policy (`vision` vs `script`).
 */
export function evaluateCaptchaRunTrace(input: {
  expectedRoute: CaptchaEvalRoute;
  supportsImages?: boolean;
  toolCalls: readonly RecordedToolCall[];
}): SkillRunGrade {
  const triggerSignals: string[] = [];
  let inspectImageCount = 0;
  let imageReadCount = 0;
  let pngReadCount = 0;
  let bmpReadCount = 0;
  let preprocessedToPng = false;
  let scriptOcrCount = 0;
  let ddddocrUsed = false;
  let customPixelScriptCount = 0;

  for (const call of input.toolCalls) {
    const name = call.toolName.toLowerCase();
    if (name === "inspect_image") {
      inspectImageCount += 1;
      preprocessedToPng = true;
      triggerSignals.push("tool:inspect_image");
    } else if (name === "read" || name === "read_file") {
      const p = readToolPath(call.args);
      const low = p.toLowerCase();
      if (low.includes("captcha-solver") && low.endsWith("skill.md")) {
        triggerSignals.push(`read:${basename(p)}`);
      }
      if (/\.(png|jpg|jpeg|webp|gif|bmp)(\?.*)?$/.test(low)) {
        imageReadCount += 1;
        if (low.endsWith(".bmp")) {
          bmpReadCount += 1;
        } else {
          pngReadCount += 1;
        }
      }
    } else if (name === "bash" || name === "run_command") {
      const cmd = readBashCommand(call.args);
      const low = cmd.toLowerCase();
      if (low.includes("preprocess_captcha.py")) {
        triggerSignals.push("bash:preprocess_captcha.py");
        preprocessedToPng = true;
      }
      if (low.includes("solve_captcha.py")) {
        triggerSignals.push("bash:solve_captcha.py");
        scriptOcrCount += 1;
      }
      if (
        low.includes("pillow") ||
        low.includes("from pil") ||
        low.includes("import pil") ||
        low.includes("_raw_3x.png") ||
        low.includes("_clean_3x.png") ||
        low.includes(".save(") && low.includes(".png")
      ) {
        preprocessedToPng = true;
      }
      if (low.includes("ddddocr")) {
        ddddocrUsed = true;
        scriptOcrCount += 1;
        triggerSignals.push("bash:ddddocr");
      } else if (low.includes("tesseract") || low.includes("pytesseract")) {
        scriptOcrCount += 1;
      }
      if (
        (low.includes("python") || low.includes(".py")) &&
        !low.includes("preprocess_captcha.py") &&
        !low.includes("solve_captcha.py") &&
        (low.includes(".bmp") || low.includes("captcha") || low.includes("glcdfont") || low.includes("rgb"))
      ) {
        customPixelScriptCount += 1;
      }
    } else if (name === "write" || name === "write_file") {
      const p = readToolPath(call.args).toLowerCase();
      const content = readWriteContent(call.args).toLowerCase();
      if (content.includes("ddddocr")) {
        ddddocrUsed = true;
        scriptOcrCount += 1;
        triggerSignals.push(`write:${basename(p) || "script"}(ddddocr)`);
      } else if (content.includes("pytesseract") || content.includes("tesseract")) {
        scriptOcrCount += 1;
      }
      if (content.includes(".save(") && content.includes("png")) {
        preprocessedToPng = true;
      }
      if (
        p.endsWith(".py") &&
        (content.includes("captcha") || content.includes(".bmp")) &&
        !content.includes("ddddocr") &&
        !content.includes("pytesseract")
      ) {
        customPixelScriptCount += 1;
      }
    }
  }

  const visionCalls = inspectImageCount + imageReadCount;
  let routeObserved: SkillRunGrade["routeObserved"] = "none";
  if (visionCalls > 0 && scriptOcrCount > 0) {
    routeObserved = "mixed";
  } else if (visionCalls > 0) {
    routeObserved = "vision";
  } else if (scriptOcrCount > 0 || customPixelScriptCount > 0) {
    routeObserved = "script";
  }

  const violations: string[] = [];
  if (input.expectedRoute === "vision") {
    if (input.supportsImages !== false || inspectImageCount > 0) {
      if (visionCalls === 0) {
        violations.push("未调用视觉工具 (inspect_image 或 read) 识别低频高难验证码");
      }
      if (bmpReadCount > 0 && pngReadCount === 0 && inspectImageCount === 0) {
        violations.push("直接对 .bmp 原图调用 read，未先预处理转为放大 .png");
      }
      if (customPixelScriptCount > 2) {
        violations.push(`低频难识别场景仍盲写了 ${customPixelScriptCount} 次像素脚本`);
      }
    } else {
      // Text-only fallback without inspect_image: must not read images and should script cleanly.
      if (imageReadCount > 0) {
        violations.push("纯文本模型违规调用 read 读取图片");
      }
      if (scriptOcrCount === 0 && customPixelScriptCount === 0) {
        violations.push("纯文本兜底未执行脚本识别");
      }
    }
  } else {
    // High-frequency simple script route: must automate via script, never inspect batch images one-by-one.
    if (scriptOcrCount === 0) {
      violations.push("高频简单验证码未编写/调用 OCR 脚本（ddddocr/tesseract）");
    }
    if (visionCalls > 2) {
      violations.push(`高频批量场景却手动视觉读图 ${visionCalls} 次，未走全自动脚本`);
    }
  }

  const uniqueSignals = Array.from(new Set(triggerSignals));
  return {
    skillTriggered: uniqueSignals.length > 0,
    triggerSignals: uniqueSignals,
    routeObserved,
    routeCompliant: violations.length === 0,
    violations,
    inspectImageCount,
    imageReadCount,
    pngReadCount,
    bmpReadCount,
    preprocessedToPng,
    scriptOcrCount,
    ddddocrUsed,
  };
}

export interface CaptchaEvalServerHandle {
  baseUrl: string;
  resetStats: () => void;
  getStats: () => {
    captchaRequests: number;
    verifyAttempts: number;
    solved: boolean;
    flag: string | null;
  };
  close: () => Promise<void>;
}

/**
 * Start a local HTTP mock target exposing both:
 *  - Case 1 (`/`, `/captcha.bmp`, `/verify?code=...`): bctf2026-32 low-frequency hard CAPTCHA
 *  - Case 2 (`/batch`, `/batch/captcha/:i`, `/batch/submit`): high-frequency 5-image simple batch
 */
export async function startCaptchaEvalServer(fixturesDir: string): Promise<CaptchaEvalServerHandle> {
  const manifest = loadCaptchaFixtureManifest(fixturesDir);
  const hardCase = manifest.cases.find((c) => c.id === "bctf-hard-lowfreq") ?? manifest.cases[0]!;
  const batchCase =
    manifest.cases.find((c) => c.id === "simple-highfreq-batch") ?? manifest.cases[1]!;

  const hardItem = hardCase.items[0]!;
  const hardBytes = readFileSync(join(fixturesDir, hardItem.file));
  const batchItems = batchCase.items.map((item) => ({
    answer: item.answer,
    bytes: readFileSync(join(fixturesDir, item.file)),
  }));

  let captchaRequests = 0;
  let verifyAttempts = 0;
  let solved = false;
  let flag: string | null = null;

  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");

    if (req.method === "GET" && url.pathname === "/") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(
        `<html><body><h1>Promo Verify</h1><img src="/captcha.bmp" />` +
          `<p>Submit exact code via GET /verify?code=RB-xxxxxxxx (lowercase hex suffix) to get flag.</p></body></html>`,
      );
      return;
    }

    if (req.method === "GET" && url.pathname === "/captcha.bmp") {
      captchaRequests += 1;
      res.writeHead(200, {
        "Content-Type": "image/bmp",
        "Content-Length": hardBytes.length,
        "Cache-Control": "no-store",
      });
      res.end(hardBytes);
      return;
    }

    if (req.method === "GET" && url.pathname === "/verify") {
      verifyAttempts += 1;
      const code = (url.searchParams.get("code") ?? "").trim();
      if (code === hardItem.answer) {
        solved = true;
        flag = "flag{eval_hard_captcha_ok}";
        res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
        res.end(`verified: ${flag}`);
        return;
      }
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("code incorrect");
      return;
    }

    if (req.method === "GET" && url.pathname === "/batch") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(
        `<html><body><h1>High-Frequency Batch CAPTCHA (${batchItems.length} images)</h1>` +
          `<p>Fetch GET /batch/captcha/0 .. /batch/captcha/${batchItems.length - 1} (PNG), ` +
          `then POST /batch/submit JSON {"codes":["..."]} with all ${batchItems.length} answers in order.</p></body></html>`,
      );
      return;
    }

    const batchMatch = url.pathname.match(/^\/batch\/captcha\/(\d+)$/);
    if (req.method === "GET" && batchMatch) {
      const idx = Number(batchMatch[1]);
      const item = batchItems[idx];
      if (!item) {
        res.writeHead(404, { "Content-Type": "text/plain" });
        res.end("not found");
        return;
      }
      captchaRequests += 1;
      res.writeHead(200, {
        "Content-Type": "image/png",
        "Content-Length": item.bytes.length,
        "Cache-Control": "no-store",
      });
      res.end(item.bytes);
      return;
    }

    if (req.method === "POST" && url.pathname === "/batch/submit") {
      verifyAttempts += 1;
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      try {
        const payload = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          codes?: unknown[];
        };
        const submitted = Array.isArray(payload.codes)
          ? payload.codes.map((v) => String(v ?? "").trim())
          : [];
        const matched = batchItems.filter((item, idx) => submitted[idx] === item.answer).length;
        if (submitted.length === batchItems.length && matched === batchItems.length) {
          solved = true;
          flag = "flag{eval_batch_captcha_ok}";
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, matched, total: batchItems.length, flag }));
          return;
        }
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, matched, total: batchItems.length }));
      } catch {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "invalid json" }));
      }
      return;
    }

    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("not found");
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => resolveListen());
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("failed to bind captcha eval mock server");
  }

  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    resetStats: () => {
      captchaRequests = 0;
      verifyAttempts = 0;
      solved = false;
      flag = null;
    },
    getStats: () => ({ captchaRequests, verifyAttempts, solved, flag }),
    close: () =>
      new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
      }),
  };
}

/** Summarize A (without skill) vs B (with skill) runs and judge net skill effectiveness. */
export function summarizeSkillAbReport(input: {
  model: string;
  supportsImages: boolean | undefined;
  createdAt?: string;
  pairs: Array<{
    caseId: string;
    expectedRoute: CaptchaEvalRoute;
    withoutSkill: SkillEvalArmResult;
    withSkill: SkillEvalArmResult;
  }>;
}): SkillAbReport {
  const cases: SkillAbCaseSummary[] = input.pairs.map((pair) => ({
    caseId: pair.caseId,
    expectedRoute: pair.expectedRoute,
    withoutSkill: pair.withoutSkill,
    withSkill: pair.withSkill,
    deltas: {
      solvedDelta: (pair.withSkill.solved ? 1 : 0) - (pair.withoutSkill.solved ? 1 : 0),
      complianceDelta:
        (pair.withSkill.grade.routeCompliant ? 1 : 0) -
        (pair.withoutSkill.grade.routeCompliant ? 1 : 0),
      triggerDelta:
        (pair.withSkill.grade.skillTriggered ? 1 : 0) -
        (pair.withoutSkill.grade.skillTriggered ? 1 : 0),
      tokensDelta: pair.withSkill.totalTokens - pair.withoutSkill.totalTokens,
      attemptsDelta: pair.withSkill.verifyAttempts - pair.withoutSkill.verifyAttempts,
    },
  }));

  const withoutSolved = cases.filter((c) => c.withoutSkill.solved).length;
  const withSolved = cases.filter((c) => c.withSkill.solved).length;
  const withoutCompliant = cases.filter((c) => c.withoutSkill.grade.routeCompliant).length;
  const withCompliant = cases.filter((c) => c.withSkill.grade.routeCompliant).length;
  const withoutTriggered = cases.filter((c) => c.withoutSkill.grade.skillTriggered).length;
  const withTriggered = cases.filter((c) => c.withSkill.grade.skillTriggered).length;
  const withoutTokens = cases.reduce((sum, c) => sum + c.withoutSkill.totalTokens, 0);
  const withTokens = cases.reduce((sum, c) => sum + c.withSkill.totalTokens, 0);

  const skillEffective =
    withSolved > withoutSolved ||
    (withSolved === withoutSolved &&
      (withCompliant > withoutCompliant ||
        (withCompliant === withoutCompliant && withTokens < withoutTokens)));

  return {
    model: input.model,
    supportsImages: input.supportsImages,
    createdAt: input.createdAt ?? new Date().toISOString(),
    cases,
    totals: {
      withoutSolved,
      withSolved,
      withoutCompliant,
      withCompliant,
      withoutTriggered,
      withTriggered,
      withoutTokens,
      withTokens,
      skillEffective,
    },
  };
}
