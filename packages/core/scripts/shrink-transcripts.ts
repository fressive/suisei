#!/usr/bin/env node
/**
 * Shrink oversized `agent_runs.messages` payloads.
 *
 * The transcript budget in `agent/transcript.ts` only applies to new runs.
 * Existing rows keep whatever they were written with — and they are large:
 * 67 rows totalling 11.4 MB, which was 92% of the database.
 *
 * This script trims the stored transcripts to the same budget, keeping the
 * newest messages. It is a one-off maintenance task, not part of the runtime.
 *
 *   node --experimental-strip-types scripts/shrink-transcripts.ts [--dry-run]
 */

import { Database } from "../src/db/database.ts";
import { serializeAgentMessages } from "../src/agent/transcript.ts";

const dryRun = process.argv.includes("--dry-run");

const SUISEI_HOME = process.env["SUISEI_HOME"] ?? `${process.env.HOME}/.suisei`;
const DB_PATH = process.env["SUISEI_DB"] ?? `${SUISEI_HOME}/suisei.db`;

async function main(): Promise<void> {
  if (!dryRun && DB_PATH === `${SUISEI_HOME}/suisei.db` && !process.argv.includes("--yes")) {
    console.error(
      `将修改默认数据库: ${DB_PATH}\n确认无误请加 --yes，或用 SUISEI_DB 指定其他数据库。`,
    );
    process.exit(1);
  }

  const db = new Database(DB_PATH);

  try {
    const rows = db.handle.prepare("SELECT id, task_id, messages FROM agent_runs").all() as Array<{
      id: string;
      task_id: string;
      messages: string;
    }>;

    let before = 0;
    let after = 0;
    let changed = 0;

    for (const row of rows) {
      before += row.messages.length;
      if (row.messages.length <= 200_000) {
        after += row.messages.length;
        continue;
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(row.messages);
      } catch {
        // Unparseable — leave it alone rather than destroy it.
        after += row.messages.length;
        continue;
      }
      if (!Array.isArray(parsed)) {
        after += row.messages.length;
        continue;
      }

      const trimmed = serializeAgentMessages(parsed as unknown[]);
      const next = JSON.stringify(trimmed);
      after += next.length;
      changed += 1;

      if (!dryRun) {
        db.handle.prepare("UPDATE agent_runs SET messages = ? WHERE id = ?").run(next, row.id);
      }
    }

    console.error(`${dryRun ? "[dry-run] " : ""}处理 ${changed}/${rows.length} 行`);
    console.error(
      `messages 总量: ${(before / 1024 / 1024).toFixed(1)} MB → ${(after / 1024 / 1024).toFixed(1)} MB`,
    );
    console.error(
      `预计库大小: ${(before / 1024 / 1024).toFixed(1)} MB → ${(after / 1024 / 1024).toFixed(1)} MB (仅 messages 部分)`,
    );
  } finally {
    db.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
