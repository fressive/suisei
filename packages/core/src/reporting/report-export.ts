import { crc32, deflateRawSync } from "node:zlib";
import { now } from "../ids.ts";
import type { Project, Task, TaskReport } from "../types.ts";

export interface TaskReportExportItem {
  task: Pick<Task, "id" | "title" | "status" | "externalId">;
  report: TaskReport;
}

export function sanitizeReportFilenameBase(rawTitle: string, fallback = "report"): string {
  const cleaned = rawTitle
    .trim()
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, "-")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  return cleaned || fallback;
}

export function buildTaskReportDownloadNames(taskTitle: string): {
  filename: string;
  asciiFallback: string;
} {
  const base = sanitizeReportFilenameBase(taskTitle, "task-report");
  const asciiBase =
    base
      .replace(/[^\x20-\x7e]/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-|-$/g, "") || "task-report";
  return {
    filename: `${base}.md`,
    asciiFallback: `${asciiBase}.md`,
  };
}

export function buildProjectReportsDownloadNames(
  projectTitle: string,
  format: "zip" | "markdown",
  atIso: string = now(),
): { filename: string; asciiFallback: string } {
  const datePart = atIso.slice(0, 10) || "export";
  const base = sanitizeReportFilenameBase(projectTitle, "project");
  const asciiBase =
    base
      .replace(/[^\x20-\x7e]/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-|-$/g, "") || "project";
  const ext = format === "zip" ? "reports.zip" : "reports.md";
  return {
    filename: `${base}-${datePart}-${ext}`,
    asciiFallback: `${asciiBase}-${datePart}-${ext}`,
  };
}

/** Combine all ready task reports in a Project into a single Markdown document. */
export function buildProjectCombinedMarkdown(
  project: Pick<Project, "id" | "title" | "description">,
  items: readonly TaskReportExportItem[],
  generatedAt: string = now(),
): string {
  const lines: string[] = [
    `# ${project.title} — 项目渗透测试汇总报告`,
    "",
    `- **项目 ID**：\`${project.id}\``,
    `- **导出时间**：${generatedAt}`,
    `- **包含任务报告数**：${items.length}`,
  ];
  if (project.description?.trim()) {
    lines.push(`- **项目说明**：${project.description.trim()}`);
  }
  lines.push("", "## 目录", "");
  items.forEach((item, index) => {
    lines.push(`${index + 1}. ${item.task.title} (\`${item.task.id}\`)`);
  });

  for (const item of items) {
    lines.push("", "---", "", `<!-- task:${item.task.id} -->`, item.report.markdown.trim());
  }

  return `${lines.join("\n").trimEnd()}\n`;
}

function encodeDosDateTime(iso: string): { time: number; date: number } {
  const dt = new Date(iso);
  const valid = !Number.isNaN(dt.getTime()) ? dt : new Date();
  const year = Math.max(1980, Math.min(2107, valid.getUTCFullYear()));
  const month = valid.getUTCMonth() + 1;
  const day = valid.getUTCDate();
  const hours = valid.getUTCHours();
  const minutes = valid.getUTCMinutes();
  const seconds = Math.floor(valid.getUTCSeconds() / 2);
  return {
    time: (hours << 11) | (minutes << 5) | seconds,
    date: ((year - 1980) << 9) | (month << 5) | day,
  };
}

/**
 * Create a standard PKZIP archive buffer containing one `.md` file per task report,
 * deduplicating colliding filenames and setting UTF-8 bit 11 (`0x0800`).
 */
export function buildProjectReportsZip(items: readonly TaskReportExportItem[]): Buffer {
  const usedNames = new Set<string>();
  const localChunks: Buffer[] = [];
  const centralChunks: Buffer[] = [];
  let offset = 0;

  for (const item of items) {
    const base = sanitizeReportFilenameBase(item.task.title, item.task.id);
    let candidate = `${base}.md`;
    if (usedNames.has(candidate.toLowerCase())) {
      candidate = `${base}-${item.task.id.slice(-6)}.md`;
    }
    let suffix = 2;
    while (usedNames.has(candidate.toLowerCase())) {
      candidate = `${base}-${suffix}.md`;
      suffix += 1;
    }
    usedNames.add(candidate.toLowerCase());

    const nameBytes = Buffer.from(candidate, "utf8");
    const rawData = Buffer.from(`${item.report.markdown.trimEnd()}\n`, "utf8");
    const compressed = deflateRawSync(rawData);
    const checksum = crc32(rawData) >>> 0;
    const { time, date } = encodeDosDateTime(item.report.updatedAt);

    // Local file header (30 bytes + filename)
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4); // version needed: 2.0
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    localHeader.writeUInt16LE(8, 8); // compression: deflate
    localHeader.writeUInt16LE(time, 10);
    localHeader.writeUInt16LE(date, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(rawData.length, 22);
    localHeader.writeUInt16LE(nameBytes.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localChunks.push(localHeader, nameBytes, compressed);

    // Central directory header (46 bytes + filename)
    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4); // version made by
    centralHeader.writeUInt16LE(20, 6); // version needed
    centralHeader.writeUInt16LE(0x0800, 8); // UTF-8 filename flag
    centralHeader.writeUInt16LE(8, 10); // compression: deflate
    centralHeader.writeUInt16LE(time, 12);
    centralHeader.writeUInt16LE(date, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(rawData.length, 24);
    centralHeader.writeUInt16LE(nameBytes.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralChunks.push(centralHeader, nameBytes);
    offset += localHeader.length + nameBytes.length + compressed.length;
  }

  const centralDir = Buffer.concat(centralChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(items.length, 8);
  eocd.writeUInt16LE(items.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localChunks, centralDir, eocd]);
}
