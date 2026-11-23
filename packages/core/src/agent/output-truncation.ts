/**
 * Cap the stdout/stderr a shell command feeds back into the conversation.
 *
 * Why this exists: a tool result is not read once. Every later model call in the
 * same agent re-sends the whole conversation, so a 26KB tool result is billed
 * again on each of the remaining calls — measured at 13x amplification on a real
 * scoring run. The conversation, not the command, is what grows.
 *
 * pi already truncates at 50KB / 2000 lines, which is far above what a model
 * can usefully read in one go and far above the median result (273 chars).
 * This applies a tighter per-command cap, keeps the head of the output — where
 * the finding usually is — and points the agent at the full output on disk
 * instead of inlining it.
 */

/** Per-command character cap for the output handed back to the model. */
export const DEFAULT_MAX_OUTPUT_CHARS = 8_000;

/**
 * Truncate `content` to `maxChars`, keeping the head.
 *
 * The tail is dropped on purpose: command output that matters is usually at the
 * top (the first error, the first hit), and the truncated notice tells the
 * agent where the rest lives.
 */
export function truncateToolOutput(
  content: string,
  maxChars: number = DEFAULT_MAX_OUTPUT_CHARS,
  options?: { savedPath?: string },
): { text: string; truncated: boolean } {
  if (maxChars <= 0 || content.length <= maxChars) {
    return { text: content, truncated: false };
  }
  const kept = content.slice(0, maxChars);
  const dropped = content.length - maxChars;
  const locationHint = options?.savedPath
    ? `完整输出已自动保存至 ${options.savedPath}，可用 read 或 rg 按需检索。`
    : "完整输出请写入 artifacts/ 后用 read 读取。";
  return {
    text: `${kept}\n\n[输出已截断：仅保留前 ${maxChars} 字符，省略 ${dropped} 字符。${locationHint}]`,
    truncated: true,
  };
}
