import {
  closeSync,
  constants,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";

export interface RuntimeLockHandle {
  readonly path: string | null;
  release(): void;
}

const activeInProcessLocks = new Set<string>();

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    return code === "EPERM";
  }
}

function isLockStale(lockPath: string, resolvedDbPath: string): boolean {
  try {
    const raw = readFileSync(lockPath, "utf8").trim();
    if (!raw) {
      // Another process may still be flushing right after O_CREAT | O_EXCL.
      const mtimeMs = statSync(lockPath).mtimeMs;
      return Date.now() - mtimeMs > 2_000;
    }
    const parsed = JSON.parse(raw) as { pid?: unknown };
    const pid = typeof parsed.pid === "number" ? parsed.pid : Number(parsed.pid);
    if (!Number.isInteger(pid) || pid <= 0) return true;
    // If the recorded PID equals our own PID yet we do not hold the in-process
    // lock for this DB, it must be an orphaned lock from a prior process whose
    // PID was recycled.
    if (pid === process.pid) {
      return !activeInProcessLocks.has(resolvedDbPath);
    }
    return !isPidAlive(pid);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") return true;
    return true;
  }
}

function releaseOwnedLock(lockPath: string, resolvedDbPath: string): void {
  activeInProcessLocks.delete(resolvedDbPath);
  try {
    const raw = readFileSync(lockPath, "utf8").trim();
    if (raw) {
      const parsed = JSON.parse(raw) as { pid?: unknown };
      if (parsed.pid !== process.pid) return;
    }
    rmSync(lockPath, { force: true });
  } catch {
    // Lock already gone or unreadable during shutdown.
  }
}

/**
 * Acquire an exclusive runtime lock paired with a file-backed SQLite database.
 *
 * Returns `null` when another live Suisei process (or another open instance in
 * the same process) already holds the lock, preventing secondary CLI commands
 * or colliding `serve` restarts from resetting live `running` tasks/agents.
 */
export function acquireRuntimeLock(databasePath: string): RuntimeLockHandle | null {
  if (!databasePath || databasePath === ":memory:") {
    return { path: null, release() {} };
  }

  const resolvedDbPath = resolve(databasePath);
  if (activeInProcessLocks.has(resolvedDbPath)) {
    return null;
  }

  const lockPath = `${resolvedDbPath}.lock`;
  mkdirSync(dirname(lockPath), { recursive: true });

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(
        lockPath,
        constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY,
        0o644,
      );
      try {
        writeFileSync(
          fd,
          JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }),
          "utf8",
        );
      } finally {
        closeSync(fd);
      }
      activeInProcessLocks.add(resolvedDbPath);
      let released = false;
      return {
        path: lockPath,
        release() {
          if (released) return;
          released = true;
          releaseOwnedLock(lockPath, resolvedDbPath);
        },
      };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code !== "EEXIST") {
        return null;
      }
      if (!isLockStale(lockPath, resolvedDbPath)) {
        return null;
      }
      try {
        rmSync(lockPath, { force: true });
      } catch {
        return null;
      }
    }
  }

  return null;
}
