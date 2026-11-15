import { describe, expect, it } from "vitest";
import { CtfPlatformPlugin } from "../plugins/ctf-platform.ts";

/**
 * The platform plugin boundary (spec §7).
 *
 * Plugins expose platform differences only. The core model never learns what
 * a CTF platform is — it sees TaskSpecs, Facts and SubmitResults.
 */

function makePlugin(fetchImpl: typeof globalThis.fetch): CtfPlatformPlugin {
  return new CtfPlatformPlugin({
    baseUrl: "https://ctf.example.com/api",
    token: "secret",
    fetch: fetchImpl,
  });
}

describe("ctf platform plugin", () => {
  it("maps platform challenges into TaskSpecs", async () => {
    const plugin = makePlugin(async () =>
      Promise.resolve(
        new Response(
          JSON.stringify([
            {
              id: 7,
              name: "pwn-easy",
              category: "pwn",
              target: "10.0.0.5",
              port: 1337,
            },
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      ),
    );

    const specs = await plugin.fetchTasks();
    expect(specs).toHaveLength(1);
    expect(specs[0]?.externalId).toBe("7");
    expect(specs[0]?.title).toBe("pwn-easy");
    expect(specs[0]?.assets[0]).toMatchObject({
      kind: "host",
      name: "10.0.0.5",
    });
    // The Goal names a programmatic checker the core can resolve.
    expect(specs[0]?.goals[0]?.checkerKind).toBe("programmatic");
    expect(specs[0]?.goals[0]?.checkerName).toBe("ctf-submit");
  });

  it("recognizes a URL target as a url asset", async () => {
    const plugin = makePlugin(async () =>
      Promise.resolve(
        new Response(JSON.stringify([{ id: 1, name: "web", target: "https://example.com" }]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      ),
    );
    const specs = await plugin.fetchTasks();
    expect(specs[0]?.assets[0]?.kind).toBe("url");
  });

  it("reports the platform's verdict when submitting", async () => {
    const plugin = makePlugin(async () =>
      Promise.resolve(
        new Response(JSON.stringify({ correct: true, message: "accepted" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      ),
    );
    const result = await plugin.submitFlag("flag{ok}");
    expect(result.submitted).toBe(true);
    expect(result.correct).toBe(true);
  });

  it("reports a failed submission without throwing", async () => {
    const plugin = makePlugin(async () => Promise.resolve(new Response("boom", { status: 500 })));
    const result = await plugin.submitFlag("flag{bad}");
    expect(result.submitted).toBe(false);
    expect(result.correct).toBe(false);
    expect(result.message).toContain("500");
  });

  it("reuses the submit API as a checker", async () => {
    // The platform's right/wrong answer *is* the verdict (spec §7.3).
    const plugin = makePlugin(async () =>
      Promise.resolve(
        new Response(JSON.stringify({ correct: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      ),
    );
    const checker = plugin.asChecker();
    expect(checker.name).toBe("ctf-submit");

    const result = await checker.verify({
      task: {
        id: "t",
        projectId: "p",
        title: "t",
        status: "active",
        createdAt: "",
      },
      goal: {
        id: "g",
        taskId: "t",
        description: "拿到 flag",
        checkerKind: "programmatic",
        checkerName: "ctf-submit",
        criteria: "",
        satisfied: false,
        satisfiedAt: null,
        satisfiedByFactId: null,
        createdAt: "",
      },
      facts: [],
      assets: [],
      result: "flag{ok}",
      detail: null,
      candidate: "flag{ok}",
    });
    expect(result.passed).toBe(true);
    expect(result.reason).toBeTruthy();
  });

  it("does not pass a check with no candidate", async () => {
    const plugin = makePlugin(async () => Promise.resolve(new Response("{}", { status: 200 })));
    const checker = plugin.asChecker();
    const result = await checker.verify({
      task: {
        id: "t",
        projectId: "p",
        title: "t",
        status: "active",
        createdAt: "",
      },
      goal: {
        id: "g",
        taskId: "t",
        description: "拿到 flag",
        checkerKind: "programmatic",
        checkerName: "ctf-submit",
        criteria: "",
        satisfied: false,
        satisfiedAt: null,
        satisfiedByFactId: null,
        createdAt: "",
      },
      facts: [],
      assets: [],
      result: "",
      detail: null,
      candidate: null,
    });
    expect(result.passed).toBe(false);
  });
});
