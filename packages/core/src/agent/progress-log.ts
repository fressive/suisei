import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Progress log (spec §3.4, `intent.md`).
 *
 * A real-time, append-only record of what a discovery-agent is doing. It is a
 * *process* record, not a fact: it never enters the Fact graph. It exists so
 * that (a) a crashed agent leaves a usable scene, (b) the supervisor can read
 * it to judge whether work is stalled, and (c) a successor agent does not
 * start from zero.
 */

export interface ProgressEntry {
  /** Which exploration line is being pushed. */
  phase: string;
  /** What the agent is trying right now. */
  goal: string;
  /** Directions already ruled out. */
  excluded?: string[];
  /** Where the raw evidence lives. */
  evidence?: string[];
  /** What the agent plans to do next. */
  next?: string;
}

export class ProgressLog {
  private readonly logDir: string;
  private readonly clock: () => string;
  private readonly file: string;

  /**
   * @param dir Directory that holds `progress.log`. Per spec §3.4 this is
   *   the Task root, a sibling of `workspace/` and `artifacts/` — not the
   *   workspace itself, so the agent's cwd contains only its own working
   *   files.
   */
  constructor(
    dir: string,
    clock: () => string = () => new Date().toISOString().replace("T", " ").slice(0, 19),
  ) {
    this.logDir = dir;
    this.clock = clock;
    mkdirSync(dir, { recursive: true });
    this.file = join(dir, "progress.log");
  }

  /** Append one round's block. */
  append(entry: ProgressEntry): void {
    const lines = [`## ${this.clock()} | ${entry.phase}`, `目标: ${entry.goal}`];
    if (entry.excluded?.length) {
      lines.push(`已排除: ${entry.excluded.join(", ")}`);
    }
    if (entry.evidence?.length) {
      lines.push(`证据: ${entry.evidence.join(", ")}`);
    }
    if (entry.next) {
      lines.push(`下一步: ${entry.next}`);
    }
    appendFileSync(this.file, `${lines.join("\n")}\n\n`, "utf8");
  }

  get path(): string {
    return this.file;
  }

  /** The directory this log lives in. */
  get dir(): string {
    return this.logDir;
  }

  /** Read back the log, most recent block last. */
  read(): string {
    try {
      return readFileSync(this.file, "utf8");
    } catch {
      return "";
    }
  }
}
