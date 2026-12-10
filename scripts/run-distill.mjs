/**
 * Runner that executes the HackTricks distillation CLI from inside
 * `packages/core`, where `@earendil-works/pi-coding-agent` resolves.
 *
 *   node scripts/run-distill.mjs <fetch|distill|build|all|clean> [section...]
 */

import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CORE = join(REPO_ROOT, "packages", "core");
const PIPELINE = join(REPO_ROOT, "scripts", "hacktricks-distill.mjs");

const r = spawnSync(process.execPath, [PIPELINE, ...process.argv.slice(2)], {
  cwd: CORE,
  stdio: "inherit",
  env: { ...process.env },
});
process.exit(r.status ?? 1);
