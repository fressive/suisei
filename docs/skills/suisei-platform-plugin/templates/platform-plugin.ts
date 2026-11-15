/**
 * Platform plugin template.
 *
 * Copy this file into `packages/cli/src/plugins/<your-platform>.ts` and fill
 * in the platform-specific parts. Everything marked `TODO` is the part you
 * write; the rest is the shape Suisei expects.
 *
 * Read `../SKILL.md` first for the reasoning behind each decision here.
 */

import {
  checkerFromSubmit,
  type FactSpec,
  type GoalChecker,
  type InputPlugin,
  type OutputPlugin,
  type PluginRegistry,
  type SubmitResult,
  type TaskSpec,
} from "@suisei/core";

/** Configuration for the platform. Credentials come from the environment. */
export interface MyPlatformOptions {
  /** Base URL of the platform API, e.g. https://platform.example.com/api */
  baseUrl: string;
  /** API token. Read from the environment, never hardcoded. */
  token: string;
  /** Team or organisation id, for multi-team platforms. */
  teamId?: string;
  /** Directory holding challenge attachments. */
  attachmentDir?: string;
  /** Injected fetch, so tests do not hit the network. */
  fetch?: typeof globalThis.fetch;
}

/**
 * The platform's own shape of a task.
 *
 * This type is private to the plugin: it never leaks into the core model.
 */
interface PlatformTask {
  id: number;
  name: string;
  description?: string;
  category?: string;
  target?: string;
  port?: number;
  attachment_url?: string;
  solved?: boolean;
}

export class MyPlatformPlugin implements InputPlugin, OutputPlugin {
  readonly name = "my-platform";
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly teamId: string | undefined;
  private readonly attachmentDir: string | undefined;
  private readonly fetchImpl: typeof globalThis.fetch;

  constructor(options: MyPlatformOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.token = options.token;
    this.teamId = options.teamId;
    this.attachmentDir = options.attachmentDir;
    this.fetchImpl = options.fetch ?? globalThis.fetch;
  }

  // -------------------------------------------------------------------------
  // Input side
  // -------------------------------------------------------------------------

  /**
   * Fetch the tasks this team has not solved yet.
   *
   * TODO: adjust the path and query for your platform's API.
   */
  async fetchTasks(): Promise<TaskSpec[]> {
    const tasks = await this.request<PlatformTask[]>("/tasks?solved=false");
    return tasks.map((task) => this.toTaskSpec(task));
  }

  /**
   * Resolve a task into its target asset and the Facts describing it.
   *
   * TODO: extract whatever the platform tells us about the target — the
   * challenge description, the attachment list, any hints.
   */
  async discoverAssets(task: TaskSpec): Promise<{
    assets: TaskSpec["assets"];
    facts: FactSpec[];
  }> {
    const facts: FactSpec[] = [];

    for (const asset of task.assets) {
      facts.push({
        content: `目标 ${asset.name} (${asset.kind})`,
        path: `recon/${asset.name}`,
        origin: "external",
      });
    }

    if (task.attachments?.length) {
      facts.push({
        content: `题目附件: ${task.attachments.join(", ")}`,
        path: `attach/${task.externalId}`,
        origin: "external",
      });
    }

    return { assets: task.assets, facts };
  }

  // -------------------------------------------------------------------------
  // Output side
  // -------------------------------------------------------------------------

  /**
   * Submit a candidate result.
   *
   * TODO: adjust for your platform's submit endpoint.
   */
  async submit(
    _task: { id: string; projectId: string; title: string },
    candidate: string,
  ): Promise<SubmitResult> {
    return this.submitResult(candidate);
  }

  /** Submit a candidate to the platform and report its verdict. */
  async submitResult(candidate: string): Promise<SubmitResult> {
    try {
      const result = await this.request<{ correct: boolean; message?: string }>(
        "/submit",
        {
          method: "POST",
          body: JSON.stringify({
            result: candidate,
            team_id: this.teamId,
          }),
        },
      );
      return {
        submitted: true,
        // `correct` is what the platform said. If it did not say, leave it
        // undefined — undefined and false mean different things.
        correct: result.correct,
        message: result.message,
      };
    } catch (error) {
      // A platform outage is not a wrong answer. Report, do not throw.
      return {
        submitted: false,
        correct: false,
        message: error instanceof Error ? error.message : String(error),
      };
    }
  }

  // -------------------------------------------------------------------------
  // Checker
  // -------------------------------------------------------------------------

  /**
   * The checker for this platform.
   *
   * A platform whose submit API answers "correct / wrong" *is* the checker
   * (spec §7.3) — writing the same call twice is how they drift apart.
   */
  asChecker(): GoalChecker {
    return checkerFromSubmit("my-submit", (candidate) =>
      this.submitResult(candidate),
    );
  }

  // -------------------------------------------------------------------------
  // Helpers
  // -------------------------------------------------------------------------

  /** Map a platform task onto Suisei's TaskSpec. */
  private toTaskSpec(task: PlatformTask): TaskSpec {
    const assets: TaskSpec["assets"] = [];
    if (task.target) {
      const isUrl = /^https?:\/\//i.test(task.target);
      assets.push({
        kind: isUrl ? "url" : "host",
        name: task.target,
        meta: {
          ...(task.port ? { port: task.port } : {}),
          ...(task.category ? { category: task.category } : {}),
        },
      });
    }

    const attachments: string[] = [];
    if (task.attachment_url && this.attachmentDir) {
      const filename = `${task.id}-${task.attachment_url.split("/").pop()}`;
      attachments.push(`${this.attachmentDir}/${filename}`);
    }

    return {
      externalId: String(task.id),
      title: task.name,
      origin:
        task.description ??
        `挑战 ${task.name}${task.category ? ` (${task.category})` : ""}`,
      goals: [
        {
          description: `取得 ${task.name} 的结果`,
          // The platform judges the submission, so the checker is
          // programmatic. Use "llm" for semantic goals — and then give
          // `criteria`, or the judge will merely agree.
          checkerKind: "programmatic",
          checkerName: "my-submit",
          criteria: "平台接受提交的结果",
        },
      ],
      assets,
      attachments,
    };
  }

  /** One place for auth, headers, and HTTP errors. */
  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
      ...init,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.token}`,
        ...normalizeHeaders(init.headers),
      },
    });
    if (!response.ok) {
      throw new Error(
        `platform API ${response.status}: ${await response.text().catch(() => "")}`,
      );
    }
    return (await response.json()) as T;
  }
}

/**
 * Normalize request headers to a plain object.
 *
 * `RequestInit["headers"]` may be a record, an array of pairs, or a `Headers`
 * instance; spreading an array into an object would produce index keys
 * instead of header names.
 */
function normalizeHeaders(
  headers: RequestInit["headers"],
): Record<string, string> {
  if (!headers) return {};
  if (Array.isArray(headers)) {
    return Object.fromEntries(headers) as Record<string, string>;
  }
  if (typeof Headers !== "undefined" && headers instanceof Headers) {
    return Object.fromEntries(headers.entries());
  }
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (value !== undefined) result[key] = value;
  }
  return result;
}

/**
 * Register the platform's plugins.
 *
 * Both registries need the plugin: `registry` holds the input and output
 * sides, `checkerRegistry` is what the checker lookup consults at judgment
 * time.
 */
export function registerMyPlatform(
  registry: PluginRegistry,
  options: MyPlatformOptions,
): MyPlatformPlugin {
  const plugin = new MyPlatformPlugin(options);
  registry.inputs.set(plugin.name, plugin);
  registry.outputs.set(plugin.name, plugin);
  registry.checkers.set("my-submit", plugin.asChecker());
  return plugin;
}
