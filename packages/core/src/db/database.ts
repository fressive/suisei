import { DatabaseSync } from "node:sqlite";
import { dirname } from "node:path";
import { chmodSync, mkdirSync } from "node:fs";
import { MIGRATIONS, SCHEMA_VERSION } from "./schema.ts";

/**
 * Thin SQLite wrapper.
 *
 * Uses the built-in `node:sqlite` module — no native compilation step, no
 * runtime dependency, which keeps the "one executable + one database file"
 * deployment story from `intent.md` intact.
 */

/**
 * The database holds the whole Fact graph: targets, credentials, and the
 * agent transcripts. It must not be world-readable.
 *
 * The file is created with the process umask, which on a typical host is
 * `022` — that produced a `0644` database that any local process could read,
 * and that an agent could `sqlite3` and copy a provider API key out of. So
 * the mode is set explicitly, every time, rather than left to the umask.
 */
const DB_FILE_MODE = 0o600;
const DB_DIR_MODE = 0o700;

export class Database {
  readonly handle: DatabaseSync;
  private transactionDepth = 0;

  constructor(path: string) {
    if (path !== ":memory:") {
      mkdirSync(dirname(path), { recursive: true, mode: DB_DIR_MODE });
    }
    this.handle = new DatabaseSync(path);
    if (path !== ":memory:") {
      this.lockDown(path);
    }
    // WAL keeps readers from blocking the single writer. Fall back silently:
    // an in-memory DB (and some filesystems) cannot switch journal modes.
    try {
      this.handle.exec("PRAGMA journal_mode = WAL");
    } catch {
      /* keep the default journal mode */
    }
    this.handle.exec("PRAGMA foreign_keys = ON");
    this.handle.exec("PRAGMA busy_timeout = 5000");
    // Sorters and large scans spill to a temp file, which fails with
    // `disk I/O error` when the temp directory is not writable — and the
    // failure surfaces as a fatal error at startup, not as a degraded
    // query. Keeping the sorter in memory avoids the temp file entirely;
    // the database is small enough for that to be the right trade.
    this.handle.exec("PRAGMA temp_store = MEMORY");
    // Cap the page cache. The default is fine, but being explicit keeps the
    // memory footprint predictable on a shared host.
    this.handle.exec("PRAGMA cache_size = -8000"); // ~8 MB
    this.migrate();
  }

  /**
   * Restrict the database and its WAL sidecars to the owner.
   *
   * The WAL and shm files are created by SQLite with the database's
   * permissions, but an existing pair may predate this. `chmod` on a
   * filesystem that does not support it is not worth failing over.
   */
  private lockDown(path: string): void {
    for (const suffix of ["", "-wal", "-shm", "-journal"]) {
      try {
        chmodSync(`${path}${suffix}`, DB_FILE_MODE);
      } catch {
        // The sidecar may not exist yet.
      }
    }
  }

  /** Apply any migrations this database has not seen yet. */
  private migrate(): void {
    this.handle.exec(
      "CREATE TABLE IF NOT EXISTS _meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
    );
    const row = this.handle
      .prepare("SELECT value FROM _meta WHERE key = 'schema_version'")
      .get() as { value?: string } | undefined;
    const current = row?.value ? Number(row.value) : 0;

    for (let version = current; version < MIGRATIONS.length; version++) {
      const sql = MIGRATIONS[version];
      if (!sql) continue;
      this.handle.exec("BEGIN");
      try {
        this.handle.exec(sql);
        this.handle
          .prepare(
            "INSERT INTO _meta (key, value) VALUES ('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
          )
          .run(String(version + 1));
        this.handle.exec("COMMIT");
      } catch (error) {
        this.handle.exec("ROLLBACK");
        throw new Error(`migration to version ${version + 1} failed: ${String(error)}`, {
          cause: error,
        });
      }
    }
    // Keep the stored version in sync with the compiled-in constant, so a
    // database created by a newer build is not silently downgraded.
    this.handle
      .prepare(
        "INSERT INTO _meta (key, value) VALUES ('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
      .run(String(SCHEMA_VERSION));
  }

  exec(sql: string): void {
    this.handle.exec(sql);
  }

  /** Execute a statement. Returns the number of affected rows. */
  run(sql: string, ...params: unknown[]): number {
    const result = this.handle.prepare(sql).run(...(params as never[]));
    return Number(result.changes);
  }

  get<T = Record<string, unknown>>(sql: string, ...params: unknown[]): T | undefined {
    return this.handle.prepare(sql).get(...(params as never[])) as T | undefined;
  }

  all<T = Record<string, unknown>>(sql: string, ...params: unknown[]): T[] {
    return this.handle.prepare(sql).all(...(params as never[])) as T[];
  }

  /** Run `fn` inside a transaction (using SQLite savepoints when nested). Rolls back on throw. */
  transaction<T>(fn: () => T): T {
    const depth = this.transactionDepth;
    const savepoint = `sp_${depth}`;
    if (depth === 0) {
      this.handle.exec("BEGIN");
    } else {
      this.handle.exec(`SAVEPOINT ${savepoint}`);
    }
    this.transactionDepth = depth + 1;
    try {
      const result = fn();
      if (depth === 0) {
        this.handle.exec("COMMIT");
      } else {
        this.handle.exec(`RELEASE SAVEPOINT ${savepoint}`);
      }
      return result;
    } catch (error) {
      try {
        if (depth === 0) {
          this.handle.exec("ROLLBACK");
        } else {
          this.handle.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
          this.handle.exec(`RELEASE SAVEPOINT ${savepoint}`);
        }
      } catch {
        // Ignore rollback failure so the original error propagates cleanly.
      }
      throw error;
    } finally {
      this.transactionDepth = depth;
    }
  }

  close(): void {
    this.handle.close();
  }
}
