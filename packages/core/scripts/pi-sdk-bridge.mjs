/**
 * SDK bridge. Lives inside `packages/core` so that bare-specifier resolution
 * for `@earendil-works/pi-coding-agent` works (ESM resolves relative to the
 * importing file, not the process cwd).
 *
 * The distillation pipeline imports this module by absolute path.
 */

import { createAgentSession, SessionManager, ModelRuntime } from "@earendil-works/pi-coding-agent";

/**
 * Candidate models in preference order.
 *
 * The default gateway can go down (connection timeouts) mid-run, which would
 * otherwise make every distillation silently return an empty string. Each
 * candidate is probed once; the first that answers wins.
 */
const FALLBACK_MODELS = [
  ["magpie", "mistral-vibe/deepseek-v4-1-flash-1017"],
  ["magpie", "agy-cli/gemini-4-argon"],
  ["magpie", "agy-cli/gemini-4-carbon"],
  ["cc-switch-mini-max", "MiniMax-M3.1-Flash"],
  ["minimax-cn", "MiniMax-M3.1-Flash"],
];

let runtime = null;
let selected = null;

async function getRuntime() {
  if (!runtime) runtime = await ModelRuntime.create({});
  return runtime;
}

/** Resolve and probe candidates until one answers a trivial prompt. */
async function resolveModel() {
  if (selected) return selected;
  const rt = await getRuntime();
  for (const [providerId, modelId] of FALLBACK_MODELS) {
    const model = rt.getModel(providerId, modelId);
    if (!model) continue;
    try {
      const { session } = await createAgentSession({
        cwd: "/home/rina/Code/suisei",
        sessionManager: SessionManager.inMemory(),
        model,
      });
      try {
        await session.prompt("Reply with exactly: OK");
        const text = session.getLastAssistantText() ?? "";
        if (text.trim()) {
          selected = model;
          console.error(`[pi-sdk] using model ${providerId}/${modelId}`);
          return model;
        }
      } finally {
        session.dispose();
      }
    } catch {
      // Try the next candidate.
    }
  }
  throw new Error("no reachable model provider");
}

/**
 * Run one prompt through a fresh in-memory pi session and return the answer.
 * A dedicated session per page keeps long distillations from bleeding context.
 */
export async function runPrompt({ cwd, systemPrompt, userPrompt }) {
  const model = await resolveModel();
  const { session } = await createAgentSession({
    cwd,
    sessionManager: SessionManager.inMemory(),
    model,
  });
  try {
    const text = systemPrompt ? `${systemPrompt}\n\n---\n\n${userPrompt}` : userPrompt;
    await session.prompt(text);
    return session.getLastAssistantText() ?? "";
  } finally {
    session.dispose();
  }
}
