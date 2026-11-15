import { chmodSync, mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";

/**
 * Credential storage outside the database.
 *
 * Provider API keys used to live in the SQLite `app_settings` table as
 * plaintext JSON. Two problems with that:
 *
 *  - the database file was world-readable (`-rw-r--r--`), so any local
 *    process could read the keys
 *  - an agent with shell access could `sqlite3` the database and copy the
 *    key into its transcript — which is exactly what happened
 *
 * Credentials now live in their own file with `0600` permissions, in the
 * format Pi itself uses (`~/.pi/agent/auth.json`):
 *
 *     { "minimax": { "type": "api_key", "key": "sk-..." } }
 *
 * Using Pi's own format means the same file can be read by Pi directly, and
 * `ModelRuntime`'s `login`/`logout` persist through this store unchanged.
 */

/** A credential as Pi stores it. */
export type StoredCredential =
  | { type: "api_key"; key?: string; env?: Record<string, string> }
  | {
      type: "oauth";
      refresh: string;
      access: string;
      expires: number;
      [key: string]: unknown;
    };

export interface CredentialInfo {
  providerId: string;
  type: StoredCredential["type"];
}

export interface CredentialStore {
  read(providerId: string): Promise<StoredCredential | undefined>;
  list(): Promise<readonly CredentialInfo[]>;
  modify(
    providerId: string,
    fn: (current: StoredCredential | undefined) => Promise<StoredCredential | undefined>,
  ): Promise<StoredCredential | undefined>;
  delete(providerId: string): Promise<void>;
}

const FILE_MODE = 0o600;
const DIR_MODE = 0o700;

/**
 * A credential store backed by a single JSON file.
 *
 * The file is created with `0600` and the mode is re-applied on every write,
 * so an existing file that was world-readable does not stay that way.
 */
export class FileCredentialStore implements CredentialStore {
  private readonly path: string;
  private cache: Record<string, StoredCredential> | null = null;

  constructor(path: string) {
    this.path = path;
  }

  /** The file the credentials live in. */
  get filePath(): string {
    return this.path;
  }

  async read(providerId: string): Promise<StoredCredential | undefined> {
    return (await this.load())[providerId];
  }

  async list(): Promise<readonly CredentialInfo[]> {
    const data = await this.load();
    return Object.entries(data).map(([providerId, credential]) => ({
      providerId,
      type: credential.type,
    }));
  }

  async modify(
    providerId: string,
    fn: (current: StoredCredential | undefined) => Promise<StoredCredential | undefined>,
  ): Promise<StoredCredential | undefined> {
    const data = await this.load();
    const next = await fn(data[providerId]);
    if (next === undefined) {
      delete data[providerId];
    } else {
      data[providerId] = next;
    }
    await this.save(data);
    return next;
  }

  async delete(providerId: string): Promise<void> {
    const data = await this.load();
    if (!(providerId in data)) return;
    delete data[providerId];
    await this.save(data);
  }

  /** The API key for a provider, if one is stored. */
  async apiKey(providerId: string): Promise<string | undefined> {
    const credential = await this.read(providerId);
    if (credential?.type !== "api_key") return undefined;
    return credential.key?.trim() || undefined;
  }

  private async load(): Promise<Record<string, StoredCredential>> {
    if (this.cache) return this.cache;
    if (!existsSync(this.path)) {
      this.cache = {};
      return this.cache;
    }
    try {
      const raw = readFileSync(this.path, "utf8");
      const parsed = JSON.parse(raw);
      this.cache =
        parsed && typeof parsed === "object" && !Array.isArray(parsed)
          ? (parsed as Record<string, StoredCredential>)
          : {};
    } catch {
      // A corrupt file must not take the whole app down.
      this.cache = {};
    }
    return this.cache;
  }

  private async save(data: Record<string, StoredCredential>): Promise<void> {
    mkdirSync(dirname(this.path), { recursive: true, mode: DIR_MODE });
    writeFileSync(this.path, `${JSON.stringify(data, null, 2)}\n`, {
      encoding: "utf8",
      mode: FILE_MODE,
    });
    // `writeFileSync` only applies `mode` when it creates the file, so an
    // existing file keeps its old permissions. Re-apply it.
    try {
      chmodSync(this.path, FILE_MODE);
    } catch {
      // A filesystem that does not support chmod is not worth failing over.
    }
    this.cache = data;
  }
}

/**
 * The default credential file for a Suisei installation.
 *
 * It lives beside the database, under the data root, so `SUISEI_HOME` still
 * relocates everything together — but in its own `0600` file rather than in
 * the world-readable database.
 */
export function defaultCredentialPath(dataRoot: string): string {
  return join(dataRoot, "credentials.json");
}

/**
 * Migrate keys that were previously stored in the database.
 *
 * Returns the number of credentials moved. The database entries are removed
 * so the plaintext does not linger there.
 */
export async function migrateDatabaseCredentials(
  store: FileCredentialStore,
  entries: Array<{ providerId: string; apiKey: string }>,
  removeFromDatabase: (providerId: string) => void,
): Promise<number> {
  let moved = 0;
  for (const entry of entries) {
    const key = entry.apiKey.trim();
    if (!key) continue;
    const existing = await store.apiKey(entry.providerId);
    if (!existing) {
      await store.modify(entry.providerId, async () => ({
        type: "api_key",
        key,
      }));
    }
    removeFromDatabase(entry.providerId);
    moved += 1;
  }
  return moved;
}
