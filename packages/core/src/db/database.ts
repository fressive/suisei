import { DatabaseSync } from "node:sqlite";
import { dirname } from "node:path";
import { mkdirSync } from "node:fs";
import { MIGRATIONS, SCHEMA_VERSION } from "./schema.ts";

/**
 * Thin SQLite wrapper.
 *
 * Uses the built-in `node:sqlite` module — no native compilation step, no
 * runtime dependency, which keeps the "one executable + one database file"
 * deployment story from `intent.md` intact.
 */
export class Database {
  readonly handle: DatabaseSync;

  constructor(path: string) {
    if (path !== ":memory:") {
      mkdirSync(dirname(path), { recursive: true });
    }
    this.handle = new DatabaseSync(path);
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

  /** Run `fn` inside a transaction. Rolls back on throw. */
  transaction<T>(fn: () => T): T {
    this.handle.exec("BEGIN");
    try {
      const result = fn();
      this.handle.exec("COMMIT");
      return result;
    } catch (error) {
      this.handle.exec("ROLLBACK");
      throw error;
    }
  }

  close(): void {
    this.handle.close();
  }
}
