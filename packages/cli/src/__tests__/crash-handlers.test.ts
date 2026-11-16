import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { installCrashHandlers, isBenignRuntimeError } from "../crash-handlers.ts";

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

  it("awaits async signal shutdown before exiting and force-exits on a second signal", async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), "suisei-signal-"));
    const exitCodes: number[] = [];
    const reasons: string[] = [];
    let releaseShutdown!: () => void;
    const shutdownGate = new Promise<void>((resolve) => {
      releaseShutdown = resolve;
    });
    let onExitCalls = 0;

    const remove = installCrashHandlers({
      dataRoot,
      print: () => undefined,
      exit: (code) => exitCodes.push(code),
      onExit: async (reason) => {
        onExitCalls += 1;
        reasons.push(reason);
        await shutdownGate;
      },
    });

    try {
      process.emit("SIGTERM");
      await new Promise((resolve) => setTimeout(resolve, 25));
      // Still waiting on async onExit before exiting 0.
      expect(onExitCalls).toBe(1);
      expect(reasons).toEqual(["signal"]);
      expect(exitCodes).toEqual([]);

      // Second signal during shutdown triggers immediate forced exit without re-running onExit.
      process.emit("SIGINT");
      expect(onExitCalls).toBe(1);
      expect(exitCodes).toEqual([130]);

      releaseShutdown();
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(exitCodes).toEqual([130, 0]);
    } finally {
      remove();
    }
  });

  it("ignores non-fatal undici InformationalError socket idle timeout without crashing", async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), "suisei-benign-err-"));
    const printed: string[] = [];
    const exitCodes: number[] = [];
    let exited = false;
    const remove = installCrashHandlers({
      dataRoot,
      print: (msg) => printed.push(msg),
      exit: (code) => exitCodes.push(code),
      onExit: () => {
        exited = true;
      },
    });

    try {
      const idleErr = new Error("socket idle timeout");
      idleErr.name = "InformationalError";
      expect(isBenignRuntimeError(idleErr)).toBe(true);
      expect(isBenignRuntimeError(new Error("socket idle timeout"))).toBe(false);

      process.emit("uncaughtException", idleErr);
      process.emit("unhandledRejection", idleErr);
      await new Promise((resolve) => setTimeout(resolve, 40));

      expect(exited).toBe(false);
      expect(exitCodes).toEqual([]);
      expect(existsSync(join(dataRoot, "crash.log"))).toBe(false);
      expect(printed.join("")).toContain("InformationalError");
    } finally {
      remove();
    }
  });
});
