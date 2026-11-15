import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { installCrashHandlers } from "../crash-handlers.ts";

/**
 * Crash handling.
 *
 * A server that dies silently leaves no trace: node exits with code 1 and
 * the stack trace goes to the terminal's scrollback, which is lost with the
 * window. These handlers make a crash leave a record on disk.
 */
describe("crash handlers", () => {
  it("writes an uncaught exception to the crash log", async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), "suisei-crash-"));
    const printed: string[] = [];
    const exitCodes: number[] = [];
    const remove = installCrashHandlers({
      dataRoot,
      print: (message) => printed.push(message),
      exit: (code) => exitCodes.push(code),
    });

    try {
      // Simulate what node does on an uncaught exception.
      process.emit("uncaughtException", new Error("磁盘炸了"));
      await new Promise((resolve) => setTimeout(resolve, 50));

      const log = readFileSync(join(dataRoot, "crash.log"), "utf8");
      expect(log).toContain("uncaught-exception");
      expect(log).toContain("磁盘炸了");
      expect(printed.join("")).toContain("crash.log");
    } finally {
      remove();
    }
  });

  it("writes an unhandled rejection to the crash log", async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), "suisei-crash-"));
    const exitCodes: number[] = [];
    const remove = installCrashHandlers({
      dataRoot,
      print: () => undefined,
      exit: (code) => exitCodes.push(code),
    });

    try {
      process.emit("unhandledRejection", new Error("Promise 炸了"));
      await new Promise((resolve) => setTimeout(resolve, 50));

      const log = readFileSync(join(dataRoot, "crash.log"), "utf8");
      expect(log).toContain("unhandled-rejection");
      expect(log).toContain("Promise 炸了");
    } finally {
      remove();
    }
  });

  it("calls onExit so the database can be closed", async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), "suisei-crash-"));
    let closed = false;
    const remove = installCrashHandlers({
      dataRoot,
      print: () => undefined,
      exit: () => undefined,
      onExit: () => {
        closed = true;
      },
    });

    try {
      process.emit("uncaughtException", new Error("x"));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(closed).toBe(true);
    } finally {
      remove();
    }
  });

  it("removes the handlers on cleanup", () => {
    const dataRoot = mkdtempSync(join(tmpdir(), "suisei-crash-"));
    const before = process.listenerCount("uncaughtException");
    const remove = installCrashHandlers({
      dataRoot,
      print: () => undefined,
      exit: () => undefined,
    });
    expect(process.listenerCount("uncaughtException")).toBe(before + 1);
    remove();
    expect(process.listenerCount("uncaughtException")).toBe(before);
  });
});
