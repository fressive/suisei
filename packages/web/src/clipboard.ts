/**
 * Copy text to the system clipboard, falling back to a temporary `<textarea>` +
 * `document.execCommand("copy")` when `navigator.clipboard` is unavailable
 * (e.g. non-HTTPS / LAN HTTP origins where `window.isSecureContext` is false).
 */
export async function copyTextToClipboard(text: string): Promise<void> {
  const clipboard = typeof navigator !== "undefined" ? navigator.clipboard : undefined;
  if (clipboard && typeof clipboard.writeText === "function") {
    try {
      await clipboard.writeText(text);
      return;
    } catch {
      // Fall through to legacy execCommand copy.
    }
  }

  if (typeof document === "undefined") {
    throw new Error("当前运行环境不支持剪贴板写入");
  }

  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.top = "0";
  textarea.style.left = "-9999px";
  textarea.style.opacity = "0";

  const active = document.activeElement;
  const activeEl =
    typeof HTMLElement !== "undefined" && active instanceof HTMLElement ? active : null;
  const dialogContainer =
    (activeEl?.closest("dialog, [role='dialog']") as HTMLElement | null) ?? null;
  const mountTarget = dialogContainer ?? document.body;
  const previousFocus = activeEl;

  mountTarget.appendChild(textarea);
  textarea.focus();
  textarea.select();
  textarea.setSelectionRange?.(0, text.length);

  let ok = false;
  try {
    ok = typeof document.execCommand === "function" && document.execCommand("copy");
  } finally {
    if (textarea.parentNode === mountTarget) {
      mountTarget.removeChild(textarea);
    }
    previousFocus?.focus?.();
  }

  if (!ok) {
    throw new Error("浏览器阻止了剪贴板复制，请点击文本框手动 Ctrl+C 复制");
  }
}
