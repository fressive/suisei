import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Landlock fallback isolation.
 *
 * Landlock is an LSM: it restricts the filesystem without needing a mount or
 * PID namespace, so it keeps working inside restricted containers where
 * bubblewrap cannot create namespaces. Paths no rule grants are denied by the
 * kernel, which covers globbing, relative paths and symlinks alike — unlike a
 * command-string blocklist.
 *
 * The heavy lifting is done by the `landlock-exec` helper (see
 * `landlock-exec.c`), because Node cannot issue Landlock syscalls directly.
 */

/** Locations the helper may live in, most specific first. */
const HELPER_CANDIDATES = [
  process.env.SUISEI_LANDLOCK_EXEC?.trim(),
  "/usr/local/bin/landlock-exec",
  join(dirname(fileURLToPath(import.meta.url)), "landlock-exec"),
].filter((p): p is string => Boolean(p));

let cachedPath: string | undefined;
let cachedSupport: boolean | undefined;

/** Absolute path of the `landlock-exec` helper, if it is present on this machine. */
export function landlockExecPath(): string | undefined {
  if (cachedPath !== undefined) return cachedPath || undefined;
  for (const candidate of HELPER_CANDIDATES) {
    const absolute = resolve(candidate);
    if (existsSync(absolute)) {
      cachedPath = absolute;
      return absolute;
    }
  }
  cachedPath = "";
  return undefined;
}

/**
 * Whether Landlock enforcement actually works here.
 *
 * The helper probes the running kernel itself, so this reflects the real
 * capability rather than a guess. A missing helper and an unsupported kernel
 * are both simply "no Landlock" — callers then fall back to the next layer.
 */
export function supportsLandlock(): boolean {
  if (cachedSupport !== undefined) return cachedSupport;
  const helper = landlockExecPath();
  if (!helper) {
    cachedSupport = false;
    return false;
  }
  try {
    const out = execFileSync(helper, ["--selftest"], {
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 5_000,
      encoding: "utf8",
    });
    cachedSupport = /ok \(abi=\d+\)/.test(out);
  } catch {
    cachedSupport = false;
  }
  return cachedSupport;
}

/** Forget the cached probe result. Used by tests and after a configuration change. */
export function resetLandlockProbe(): void {
  cachedPath = undefined;
  cachedSupport = undefined;
}

/**
 * Build the argument vector for `landlock-exec`.
 *
 * `readOnly` directories are granted read + list + execute; `readWrite`
 * directories additionally get write, create and remove rights. Both lists are
 * colon-separated on the helper's command line.
 *
 * Rules are additive in Landlock, so a broad parent rule would re-expose
 * everything below it — callers must pass only the directories that should be
 * reachable.
 */
export function buildLandlockArgs(
  command: string,
  readOnly: string[],
  readWrite: string[],
): string[] {
  const helper = landlockExecPath();
  if (!helper) throw new Error("landlock-exec helper is not available");
  const args = [helper];
  if (readOnly.length > 0) args.push("--ro", readOnly.join(":"));
  if (readWrite.length > 0) args.push("--rw", readWrite.join(":"));
  args.push("--", "bash", "-c", command);
  return args;
}
