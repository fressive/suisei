/**
 * Platform plugin test template.
 *
 * Copy into `packages/cli/src/__tests__/<your-platform>.test.ts`.
 *
 * The rule: **inject the fetch, never hit the network.** A hand-written
 * fetch stand-in covers everything the plugin does, and the suite stays
 * fast and deterministic.
 */

import { describe, expect, it } from "vitest";
import { MyPlatformPlugin } from "../plugins/my-platform.ts";

/** Build a JSON response. */
function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/** A plugin whose fetch always returns the same response. */
function makePlugin(fetchImpl: typeof globalThis.fetch): MyPlatformPlugin {
  return new MyPlatformPlugin({
    baseUrl: "https://platform.example.com/api",
    token: "secret",
    fetch: fetchImpl,
  });
}

describe("my platform plugin", () => {
  // -------------------------------------------------------------------------
  // Mapping: the platform's shape → TaskSpec
  // -------------------------------------------------------------------------

  it("maps platform tasks into TaskSpecs", async () => {
    const plugin = makePlugin(async () =>
      Promise.resolve(
        jsonResponse([
          {
            id: 7,
            name: "pwn-easy",
            category: "pwn",
            target: "10.0.0.5",
            port: 1337,
          },
        ]),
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
    // The Goal must name a checker the core can resolve.
    expect(specs[0]?.goals[0]?.checkerKind).toBe("programmatic");
    expect(specs[0]?.goals[0]?.checkerName).toBe("my-submit");
  });

  it("recognizes a URL target as a url asset", async () => {
    const plugin = makePlugin(async () =>
      Promise.resolve(
        jsonResponse([{ id: 1, name: "web", target: "https://example.com" }]),
      ),
    );
    const specs = await plugin.fetchTasks();
    expect(specs[0]?.assets[0]?.kind).toBe("url");
  });

  // -------------------------------------------------------------------------
  // Submission: the platform's verdict, passed through unchanged
  // -------------------------------------------------------------------------

  it("reports the platform's verdict", async () => {
    const plugin = makePlugin(async () =>
      Promise.resolve(jsonResponse({ correct: true, message: "accepted" })),
    );
    const result = await plugin.submitResult("flag{ok}");
    expect(result.submitted).toBe(true);
    expect(result.correct).toBe(true);
  });

  it("leaves correct undefined when the platform does not say", async () => {
    // undefined ("the platform did not say") and false ("the platform said
    // wrong") are different. Do not collapse them.
    const plugin = makePlugin(async () =>
      Promise.resolve(jsonResponse({ message: "queued" })),
    );
    const result = await plugin.submitResult("flag{ok}");
    expect(result.correct).toBeUndefined();
  });

  it("does not throw when the platform fails", async () => {
    const plugin = makePlugin(async () =>
      Promise.resolve(new Response("boom", { status: 500 })),
    );
    const result = await plugin.submitResult("flag{bad}");
    expect(result.submitted).toBe(false);
    expect(result.message).toContain("500");
  });

  // -------------------------------------------------------------------------
  // Checker: the submit API doubles as the checker
  // -------------------------------------------------------------------------

  it("reuses the submit API as a checker", async () => {
    const plugin = makePlugin(async () =>
      Promise.resolve(jsonResponse({ correct: true })),
    );
    const checker = plugin.asChecker();
    expect(checker.name).toBe("my-submit");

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
        description: "拿到结果",
        checkerKind: "programmatic",
        checkerName: "my-submit",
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
    // The reason is mandatory — it becomes a Fact.
    expect(result.reason).toBeTruthy();
  });

  it("does not pass a check with no result", async () => {
    const plugin = makePlugin(async () =>
      Promise.resolve(jsonResponse({})),
    );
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
        description: "拿到结果",
        checkerKind: "programmatic",
        checkerName: "my-submit",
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

  // -------------------------------------------------------------------------
  // Boundaries
  // -------------------------------------------------------------------------

  it("returns an empty list when the platform has no tasks", async () => {
    const plugin = makePlugin(async () => Promise.resolve(jsonResponse([])));
    expect(await plugin.fetchTasks()).toHaveLength(0);
  });
});
