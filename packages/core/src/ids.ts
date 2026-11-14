import { createHash, randomUUID } from "node:crypto";

/**
 * Fact identity is content-addressed (spec §3.2):
 *
 *     id = sha256(task_id + "\0" + content)
 *
 * Benefits: natural dedup (two agents reaching the same literal conclusion
 * collapse into one Fact), unforgeable identity (id *is* the content), and
 * immutability (change the content and you have a different Fact).
 *
 * `task_id` participates so that identical content in different Tasks stays
 * two independent Facts.
 */
export function computeFactId(taskId: string, content: string): string {
  return createHash("sha256").update(taskId).update("\0").update(content).digest("hex");
}

/**
 * Verify that a Fact id matches its content. Used when validating candidates
 * arriving from Subagents, where the id may have been computed elsewhere.
 */
export function verifyFactId(taskId: string, content: string, id: string): boolean {
  return computeFactId(taskId, content) === id;
}

/** Random id for entities whose identity is not content-derived. */
export function newId(prefix?: string): string {
  const id = randomUUID();
  return prefix ? `${prefix}_${id.replace(/-/g, "").slice(0, 16)}` : id;
}

/** Current time as an ISO-8601 string. */
export function now(): string {
  return new Date().toISOString();
}
