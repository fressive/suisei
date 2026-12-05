import { afterEach, describe, expect, it, vi } from "vitest";
import { copyTextToClipboard } from "../clipboard.ts";

describe("copyTextToClipboard", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("uses navigator.clipboard.writeText when available", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });

    await copyTextToClipboard("hello-base64");
    expect(writeText).toHaveBeenCalledWith("hello-base64");
  });

  it("falls back to textarea + execCommand('copy') when navigator.clipboard is undefined (HTTP origin)", async () => {
    vi.stubGlobal("navigator", {});

    let appendedNode: Record<string, unknown> | null = null;
    const focus = vi.fn();
    const select = vi.fn();
    const setSelectionRange = vi.fn();
    const textareaMock = {
      value: "",
      style: {} as Record<string, string>,
      parentNode: null as unknown,
      setAttribute: vi.fn(),
      focus,
      select,
      setSelectionRange,
    };

    const bodyMock = {
      appendChild: vi.fn((node: typeof textareaMock) => {
        node.parentNode = bodyMock;
        appendedNode = node;
      }),
      removeChild: vi.fn((node: typeof textareaMock) => {
        node.parentNode = null;
      }),
    };

    const execCommand = vi.fn().mockReturnValue(true);
    vi.stubGlobal("document", {
      activeElement: null,
      body: bodyMock,
      createElement: vi.fn(() => textareaMock),
      execCommand,
    });

    await copyTextToClipboard("http-fallback-secret");
    expect(appendedNode).toBe(textareaMock);
    expect(textareaMock.value).toBe("http-fallback-secret");
    expect(select).toHaveBeenCalledOnce();
    expect(setSelectionRange).toHaveBeenCalledWith(0, "http-fallback-secret".length);
    expect(execCommand).toHaveBeenCalledWith("copy");
    expect(bodyMock.removeChild).toHaveBeenCalledWith(textareaMock);
  });

  it("throws a helpful error when both navigator.clipboard and execCommand('copy') fail", async () => {
    vi.stubGlobal("navigator", {
      clipboard: { writeText: vi.fn().mockRejectedValue(new Error("denied")) },
    });

    const textareaMock = {
      value: "",
      style: {} as Record<string, string>,
      parentNode: null as unknown,
      setAttribute: vi.fn(),
      focus: vi.fn(),
      select: vi.fn(),
      setSelectionRange: vi.fn(),
    };
    const bodyMock = {
      appendChild: vi.fn((node: typeof textareaMock) => {
        node.parentNode = bodyMock;
      }),
      removeChild: vi.fn((node: typeof textareaMock) => {
        node.parentNode = null;
      }),
    };
    vi.stubGlobal("document", {
      activeElement: null,
      body: bodyMock,
      createElement: vi.fn(() => textareaMock),
      execCommand: vi.fn().mockReturnValue(false),
    });

    await expect(copyTextToClipboard("blocked")).rejects.toThrow(/手动 Ctrl\+C/);
    expect(bodyMock.removeChild).toHaveBeenCalledWith(textareaMock);
  });
});
