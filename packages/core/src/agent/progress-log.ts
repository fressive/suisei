import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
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

/** Check whether two progress entries carry the same substantive content. */
export function isSameProgressEntry(a: ProgressEntry | undefined, b: ProgressEntry): boolean {
  if (!a) return false;
  if (a.phase.trim() !== b.phase.trim()) return false;
  if (a.goal.trim() !== b.goal.trim()) return false;
  if ((a.next?.trim() ?? "") !== (b.next?.trim() ?? "")) return false;
  const normList = (items?: string[]) => (items ?? []).map((s) => s.trim()).join("\0");
  return (
    normList(a.excluded) === normList(b.excluded) && normList(a.evidence) === normList(b.evidence)
  );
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

  /**
   * Rotate existing `progress.log` into an archive file when a container
   * restarts so subsequent agents and the Supervisor do not mistake stale
   * container IPs/shells for the live container instance.
   */
  archiveForContainerReset(input: {
    epoch?: number;
    previousAddresses?: string[];
    newAddresses: string[];
  }): string | undefined {
    const existing = this.read().trim();
    if (!existing) return undefined;

    const stamp = this.clock().replace(/[^0-9]+/g, "");
    const baseName =
      typeof input.epoch === "number" && input.epoch > 1
        ? `progress.epoch-${input.epoch - 1}.log`
        : `progress.${stamp || Date.now()}.log`;
    let archivePath = join(this.logDir, baseName);
    if (existsSync(archivePath)) {
      archivePath = join(this.logDir, `progress.${stamp || Date.now()}-${Date.now()}.log`);
    }
    renameSync(this.file, archivePath);

    const prevText =
      input.previousAddresses && input.previousAddresses.length > 0
        ? input.previousAddresses.join(", ")
        : "（旧容器已停用）";
    const newText = input.newAddresses.length > 0 ? input.newAddresses.join(", ") : "（待分配）";
    const header = [
      `## ${this.clock()} | container-reset (epoch ${input.epoch ?? 2})`,
      `目标: 容器已重启并重新分配入口 ${newText}（旧入口: ${prevText}，历史过程已归档）`,
      "注意: 历史内部容器 IP、内存中临时 webshell 与动态生成 flag 均可能已失效，禁止直接复用旧坐标；静态路由、过滤规则与已排除向量仍然有效。",
      "热启动指引: 优先用单个回归脚本一键复验已有利用链与刷新内网坐标，勿重跑基础端口与常规字典扫描。",
      "",
    ].join("\n");
    writeFileSync(this.file, `${header}\n`, "utf8");
    return archivePath;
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
