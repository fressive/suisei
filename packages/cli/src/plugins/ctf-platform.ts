import {
  checkerFromSubmit,
  type FactSpec,
  type InputPlugin,
  type OutputPlugin,
  type PlatformContainerPlugin,
  type PlatformProvider,
  type PluginRegistry,
  type ProgressEvent,
  type SubmitResult,
  type TaskSpec,
} from "@suisei/core";

/**
 * Example CTF platform plugin.
 *
 * A reference implementation of the plugin boundary (spec §7). It talks to a
 * generic HTTP CTF platform and shows the three plugin roles:
 *
 *   - **input side** — fetch the pending challenges, resolve each into assets
 *     and initial Facts
 *   - **output side** — submit a candidate flag
 *   - **checker** — reuse the submit API: a platform that answers "correct /
 *     wrong" *is* the checker (spec §7.3)
 *
 * Nothing here touches the core model. The core only sees TaskSpecs, Facts
 * and SubmitResults.
 */

export interface CtfPlatformOptions {
  /** Base URL of the platform API, e.g. https://ctf.example.com/api */
  baseUrl: string;
  /** Bearer token or session cookie. */
  token: string;
  /** Team id, for multi-team events. */
  teamId?: string;
  /** Filesystem directory holding challenge attachments. */
  attachmentDir?: string;
  /** Injected fetch, for testing. */
  fetch?: typeof globalThis.fetch;
}

interface PlatformChallenge {
  id: number;
  name: string;
  description?: string;
  category?: string;
  target?: string;
  port?: number;
  attachment_url?: string;
  points?: number;
  solved?: boolean;
}

export class CtfPlatformPlugin implements InputPlugin, OutputPlugin, PlatformContainerPlugin {
  readonly name = "ctf-platform";
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly teamId: string | undefined;
  private readonly attachmentDir: string | undefined;
  private readonly fetchImpl: typeof globalThis.fetch;

  constructor(options: CtfPlatformOptions) {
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
   * Fetch the challenges this team has not solved yet.
   */
  async fetchTasks(): Promise<TaskSpec[]> {
    const challenges = await this.request<PlatformChallenge[]>(`/challenges?solved=false`);
    return challenges.map((challenge) => this.toTaskSpec(challenge));
  }

  /**
   * Resolve a challenge into its target asset and the Facts that describe
   * it. A challenge with a host:port becomes a `host` asset; a URL becomes
   * a `url` asset.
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

    // Attachments are part of the challenge statement — record where they
    // live so the agent can read them.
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
   * Submit a candidate flag.
   *
   * The platform's answer is authoritative — this is the same call the
   * checker makes, so a correct submission is a passing check.
   */
  async submit(
    _task: { id: string; projectId: string; title: string },
    candidate: string,
  ): Promise<SubmitResult> {
    return this.submitFlag(candidate);
  }

  /** Submit a candidate flag to the platform. */
  async submitFlag(candidate: string): Promise<SubmitResult> {
    try {
      const result = await this.request<{ correct: boolean; message?: string }>("/submit", {
        method: "POST",
        body: JSON.stringify({ flag: candidate, team_id: this.teamId }),
      });
      return {
        submitted: true,
        correct: result.correct,
        message: result.message ?? (result.correct ? "正确" : "错误"),
      };
    } catch (error) {
      return {
        submitted: false,
        correct: false,
        message: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /** Report progress for the UI. The core handles the UI; this is a hook. */
  report(_event: ProgressEvent): void {
    // The reference implementation has no external reporting channel.
  }

  // -------------------------------------------------------------------------
  // Helpers
  // -------------------------------------------------------------------------

  /**
   * The checker for this platform.
   *
   * Reusing the submit API avoids writing the same call twice — the
   * platform's right/wrong answer *is* the verdict (spec §7.3).
   */
  asChecker(): ReturnType<typeof checkerFromSubmit> {
    return checkerFromSubmit("ctf-submit", (candidate) => this.submitFlag(candidate));
  }

  private toTaskSpec(challenge: PlatformChallenge): TaskSpec {
    const assets: TaskSpec["assets"] = [];
    if (challenge.target) {
      const isUrl = /^https?:\/\//i.test(challenge.target);
      assets.push({
        kind: isUrl ? "url" : "host",
        name: challenge.target,
        meta: {
          ...(challenge.port ? { port: challenge.port } : {}),
          ...(challenge.category ? { category: challenge.category } : {}),
        },
      });
    }

    const attachments: string[] = [];
    if (challenge.attachment_url && this.attachmentDir) {
      const filename = `${challenge.id}-${challenge.attachment_url.split("/").pop()}`;
      attachments.push(`${this.attachmentDir}/${filename}`);
    }

    const description =
      challenge.description ??
      `挑战 ${challenge.name}${challenge.category ? ` (${challenge.category})` : ""}`;

    return {
      externalId: String(challenge.id),
      title: challenge.name,
      origin: description,
      goals: [
        {
          description: `取得 ${challenge.name} 的 flag`,
          checkerKind: "programmatic",
          checkerName: "ctf-submit",
          criteria: "平台接受提交的 flag",
        },
      ],
      assets,
      attachments,
      meta: {
        ...(challenge.points !== undefined ? { score: challenge.points } : {}),
        ...(challenge.category ? { category: challenge.category } : {}),
        ...(challenge.target ? { requiresContainer: true } : {}),
      },
    };
  }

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
      throw new Error(`platform API ${response.status}: ${await response.text().catch(() => "")}`);
    }
    return (await response.json()) as T;
  }
}

/**
 * Register the platform's plugins with a registry.
 *
 * The checker is registered under `checkerKind = 'programmatic'` and looked
 * up by name at judgment time (spec §7.4).
 */
export function registerCtfPlatform(
  registry: PluginRegistry,
  options: CtfPlatformOptions,
): CtfPlatformPlugin {
  const plugin = new CtfPlatformPlugin(options);
  registry.inputs.set(plugin.name, plugin);
  registry.outputs.set(plugin.name, plugin);
  registry.checkers.set("ctf-submit", plugin.asChecker());
  return plugin;
}

export const ctfPlatformProvider: PlatformProvider = {
  kind: "ctf-platform",
  label: "通用 CTF 平台",
  description: "通过 /challenges 拉取未解题目与附件资产，并复用 /submit 进行 Flag 校验。",
  checkerName: "ctf-submit",
  supportsContainer: false,
  supportsHint: false,
  supportsTeamId: true,
  createPlugin: (config) =>
    new CtfPlatformPlugin({
      baseUrl: config.baseUrl,
      token: config.token,
      ...(config.teamId ? { teamId: config.teamId } : {}),
    }),
};

/**
 * Normalize request headers to a plain object.
 *
 * `RequestInit["headers"]` may be a record, an array of pairs, or a
 * `Headers` instance; spreading an array into an object would produce index
 * keys instead of header names. The type is spelled out locally because the
 * DOM lib is not available in a Node package.
 */
function normalizeHeaders(headers: RequestInit["headers"]): Record<string, string> {
  if (!headers) return {};
  if (Array.isArray(headers)) {
    return Object.fromEntries(headers) as Record<string, string>;
  }
  if (typeof Headers !== "undefined" && headers instanceof Headers) {
    return Object.fromEntries(headers.entries());
  }
  // A plain record; drop undefined values so the header set stays valid.
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (value !== undefined) result[key] = value;
  }
  return result;
}
