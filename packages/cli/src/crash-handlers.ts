import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

/**
 * Crash handling.
 *
 * Without this, a node process that hits an uncaught exception exits with
 * code 1 and the stack trace goes to the terminal's scrollback — which is
 * gone the moment the window closes. A server that was started in the
 * foreground then just *disappears*, with nothing on disk and nothing in the
 * journal.
 *
 * That is exactly how the server died once: a `disk I/O error` from SQLite
 * killed it mid-agent-run, and the only trace was a truncated temp file.
 *
 * These handlers make a crash leave a record:
 *
 *  - the stack trace is written to `<data_root>/crash.log`
 *  - the exit is non-zero, so a supervisor notices
 *  - `SIGINT` / `SIGTERM` close the database cleanly instead of dropping it
 */

/** How a process ended. */
export type ExitReason = "uncaught-exception" | "unhandled-rejection" | "signal";

export interface CrashLogOptions {
  /** Where the crash log lives. */
  dataRoot: string;
  /** The crash log's file name. Defaults to "crash.log". */
  fileName?: string;
  /** Called before the process exits — used to pause tasks and flush the database. */
  onExit?: (reason: ExitReason) => void | Promise<void>;
  /** Called to print the message. Defaults to stderr. */
  print?: (message: string) => void;
  /**
   * Called to terminate the process. Defaults to `process.exit`.
   *
   * Injectable so a test can observe the exit without killing the runner.
   */
  exit?: (code: number) => void;
}

/**
 * Return true for non-fatal Node/undici lifecycle notices that should not bring
 * down the server (e.g. Node 26 `undici` HTTP/2 idle pool timeout).
 */
export function isBenignRuntimeError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const record = error as { name?: unknown; code?: unknown; message?: unknown };
  if (record.name !== "InformationalError") return false;
  const msg = typeof record.message === "string" ? record.message : "";
  return record.code === "UND_ERR_INFO" || /socket idle timeout/i.test(msg);
}

/**
 * Install the crash handlers.
 *
 * Returns a function that removes them — for tests.
 */
export function installCrashHandlers(options: CrashLogOptions): () => void {
  const logPath = join(options.dataRoot, options.fileName ?? "crash.log");
  const print = options.print ?? ((message: string) => process.stderr.write(message));
  const exit = options.exit ?? ((code: number) => process.exit(code));

  const write = (reason: ExitReason, detail: unknown): void => {
    const when = new Date().toISOString();
    const text =
      detail instanceof Error
        ? `${detail.stack ?? detail.message}\n${JSON.stringify(
            { name: detail.name, message: detail.message },
            null,
            2,
          )}`
        : String(detail);

    const entry = ["", "=".repeat(72), `${when}  ${reason}`, "=".repeat(72), text, ""].join("\n");

    try {
      mkdirSync(options.dataRoot, { recursive: true });
      appendFileSync(logPath, entry, "utf8");
    } catch {
      // If even the log cannot be written, the printed message is all we have.
    }
    print(`\n[suisei] ${reason} — 详情见 ${logPath}\n${text}\n`);
  };

  let signalClosing = false;

  const onUncaught = (error: unknown): void => {
    if (isBenignRuntimeError(error)) {
      const message = error instanceof Error ? error.message : String(error);
      print(`\n[suisei] 忽略非致命运行时通知 (InformationalError): ${message}\n`);
      return;
    }
    write("uncaught-exception", error);
    void options.onExit?.("uncaught-exception");
    exit(1);
  };

  const onUnhandled = (reason: unknown): void => {
    if (isBenignRuntimeError(reason)) {
      const message = reason instanceof Error ? reason.message : String(reason);
      print(`\n[suisei] 忽略非致命异步通知 (InformationalError): ${message}\n`);
      return;
    }
    write("unhandled-rejection", reason);
    void options.onExit?.("unhandled-rejection");
    exit(1);
  };

  const onSignal = (signal: NodeJS.Signals): void => {
    if (signalClosing) {
      print(`\n[suisei] 再次收到 ${signal}，强制退出\n`);
      exit(130);
      return;
    }
    signalClosing = true;
    print(`\n[suisei] 收到 ${signal}，正在暂停所有任务并关闭…\n`);
    void (async () => {
      try {
        await options.onExit?.("signal");
      } catch {
        // Nothing more to do on the way out.
      }
      exit(0);
    })();
  };

  process.on("uncaughtException", onUncaught);
  process.on("unhandledRejection", onUnhandled);
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  process.on("SIGHUP", onSignal);

  return () => {
    process.off("uncaughtException", onUncaught);
    process.off("unhandledRejection", onUnhandled);
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    process.off("SIGHUP", onSignal);
  };
}
