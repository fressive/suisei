import { describe, expect, it } from "vitest";
import { extractJsonObject, parseSubmission } from "../agent/parse-submission.ts";
import { parsePlan } from "../orchestrator/planner.ts";

/**
 * Robustness of structured-output parsing is a real risk point (spec §4.3):
 * LLMs wrap JSON in prose, fence it, or trail an explanation. A parser that
 * only handles clean JSON loses whole agent runs.
 */
describe("extractJsonObject", () => {
  it("parses clean JSON", () => {
    expect(extractJsonObject('{"a":1}')).toEqual({ a: 1 });
  });

  it("parses JSON wrapped in a ```json fence", () => {
    const text = '```json\n{"facts":[]}\n```';
    expect(extractJsonObject(text)).toEqual({ facts: [] });
  });

  it("parses JSON wrapped in a bare fence", () => {
    expect(extractJsonObject('```\n{"facts":[]}\n```')).toEqual({ facts: [] });
  });

  it("parses JSON preceded by prose", () => {
    const text = 'Here is my result:\n{"facts":[{"content":"x"}]}\nHope this helps!';
    expect(extractJsonObject(text)).toEqual({ facts: [{ content: "x" }] });
  });

  it("parses JSON that contains nested braces", () => {
    const text = 'result: {"a":{"b":{"c":1}}}';
    expect(extractJsonObject(text)).toEqual({ a: { b: { c: 1 } } });
  });

  it("is not fooled by braces inside strings", () => {
    const text = '{"content":"a } b { c","facts":[]}';
    expect(extractJsonObject(text)).toEqual({ content: "a } b { c", facts: [] });
  });

  it("is not fooled by escaped quotes", () => {
    const text = '{"content":"say \\"hi\\" }","facts":[]}';
    expect(extractJsonObject(text)).toEqual({
      content: 'say "hi" }',
      facts: [],
    });
  });

  it("returns undefined for text with no JSON", () => {
    expect(extractJsonObject("I could not find anything.")).toBeUndefined();
  });
});

describe("parseSubmission", () => {
  it("parses facts and possibilities", () => {
    const text = JSON.stringify({
      facts: [{ content: "host-A 有 root", path: "recon/host-a", asset: "a1" }],
      possibilities: [{ from: ["f1"], description: "横向移动到 host-B", path: "lateral" }],
    });
    const submission = parseSubmission(text);
    expect(submission).not.toBeNull();
    expect(submission?.facts).toHaveLength(1);
    expect(submission?.facts[0]?.content).toBe("host-A 有 root");
    expect(submission?.possibilities[0]?.from).toEqual(["f1"]);
  });

  it("drops entries with empty content rather than accepting them", () => {
    const text = JSON.stringify({
      facts: [
        { content: "  ", path: "x" },
        { content: "ok", path: "y" },
      ],
    });
    const submission = parseSubmission(text);
    expect(submission?.facts).toHaveLength(1);
    expect(submission?.facts[0]?.content).toBe("ok");
  });

  it("accepts an empty but well-formed submission", () => {
    const submission = parseSubmission('{"facts":[],"possibilities":[]}');
    expect(submission).toEqual({ facts: [], possibilities: [] });
  });

  it("returns null when neither key is present", () => {
    expect(parseSubmission('{"result":"ok"}')).toBeNull();
  });

  it("returns null for unparseable text", () => {
    expect(parseSubmission("no json here")).toBeNull();
  });

  it("tolerates a single from value given as a string", () => {
    const submission = parseSubmission('{"possibilities":[{"from":"f1","description":"d"}]}');
    expect(submission?.possibilities[0]?.from).toEqual(["f1"]);
  });

  it("extracts product, version, and normalized banner/httpTitle fields on candidate facts", () => {
    const submission = parseSubmission(
      JSON.stringify({
        facts: [
          {
            content: "HTTP 服务首页为登录框",
            path: "recon/http",
            asset: "http://10.0.0.5:8080",
            asset_product: "Werkzeug",
            asset_version: "3.0.1",
            banner: "<title>  Admin &amp; Console  </title>",
          },
          {
            content: "SSH 端口开放",
            path: "recon/ssh",
            asset: "10.0.0.5:22",
            http_title: "SSH-2.0-OpenSSH_8.9p1",
          },
        ],
      }),
    );
    expect(submission?.facts[0]).toMatchObject({
      product: "Werkzeug",
      version: "3.0.1",
      banner: "Admin & Console",
    });
    expect(submission?.facts[1]?.banner).toBe("SSH-2.0-OpenSSH_8.9p1");
  });

  it("skips leading unrelated JSON objects when matching submission fields", () => {
    const text =
      '{"type":"thinking","text":"analyze"}\n{"facts":[{"content":"port 80 open","path":"recon/web"}],"possibilities":[]}';
    const submission = parseSubmission(text);
    expect(submission?.facts).toHaveLength(1);
    expect(submission?.facts[0]?.content).toBe("port 80 open");
  });
});

describe("parsePlan", () => {
  it("rejects objects missing declare/dispatch instead of returning an empty plan", () => {
    expect(
      parsePlan('{"description":"orphan item","from":["f1"],"path":"recon/web"}'),
    ).toBeUndefined();
    expect(parsePlan('{"type":"thinking","closed":true}')).toBeUndefined();
  });

  it("skips leading unrelated JSON objects before the plan payload", () => {
    const text =
      '[{"type":"thinking","closed":true}]\n{"declare":[{"description":"probe 80","from":["f1"],"path":"recon/web"}],"dispatch":["@new:0"],"reasoning":"ok"}';
    const plan = parsePlan(text);
    expect(plan).toEqual({
      declare: [{ description: "probe 80", from: ["f1"], path: "recon/web" }],
      dispatch: ["@new:0"],
      reasoning: "ok",
    });
  });

  it('recovers plan JSON when streaming proxy clips leading `{` or `{"declare`', () => {
    const clippedOpenBrace =
      ' "declare": [{"description":"scan web","from":["f1"],"path":"recon/web"}],"dispatch":["@new:0"],"reasoning":"clipped brace"}';
    expect(parsePlan(clippedOpenBrace)).toEqual({
      declare: [{ description: "scan web", from: ["f1"], path: "recon/web" }],
      dispatch: ["@new:0"],
      reasoning: "clipped brace",
    });

    const clippedDeclareKey =
      '": [\n  {"description":"scan web","from":["f1"],"path":"recon/web"}\n],\n"dispatch": ["@new:0"],\n"reasoning": "clipped key"\n}';
    expect(parsePlan(clippedDeclareKey)).toEqual({
      declare: [{ description: "scan web", from: ["f1"], path: "recon/web" }],
      dispatch: ["@new:0"],
      reasoning: "clipped key",
    });

    const chunkLeak =
      '[{"type":"thinking","thinking":[{"type":"text","text":"plan"}],"closed":true}][{"type":"text","text":"{\\n  \\"declare"}]": [{"description":"scan web","from":["f1"],"path":"recon/web"}],"dispatch":["@new:0"],"reasoning":"chunk leak"}';
    expect(parsePlan(chunkLeak)).toEqual({
      declare: [{ description: "scan web", from: ["f1"], path: "recon/web" }],
      dispatch: ["@new:0"],
      reasoning: "chunk leak",
    });
  });
});
