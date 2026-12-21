/** Workers AI calls, shared by `/api/v1/ai/complete` and the relay-side analysis. */

import type { Env } from "./env";

export type CloudTier = "cloud_fast" | "cloud_heavy";
export interface ChatTurn {
  role: "system" | "user" | "assistant";
  content: string;
}

export const MODELS: Record<CloudTier, string> = {
  cloud_heavy: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
  cloud_fast: "@cf/meta/llama-3.1-8b-instruct-fast",
};
/** Workers AI defaults to a short reply; code generation needs room for whole files. */
export const MAX_TOKENS: Record<CloudTier, number> = { cloud_heavy: 6144, cloud_fast: 1024 };

/** Runs one completion. Returns an empty string when the model returned nothing; throws on failure. */
export async function runWorkersAi(
  env: Env,
  tier: CloudTier,
  messages: ChatTurn[],
  maxTokens = MAX_TOKENS[tier],
): Promise<{ content: string; model: string; latencyMs: number }> {
  const model = MODELS[tier];
  const runner = env.AI as unknown as {
    run: (
      name: string,
      input: { messages: ChatTurn[]; max_tokens: number; temperature: number },
    ) => Promise<{ response?: unknown }>;
  };
  const started = Date.now();
  const reply = await runner.run(model, {
    messages,
    max_tokens: Math.min(maxTokens, MAX_TOKENS[tier]),
    temperature: 0.1,
  });
  const raw = reply?.response;
  // JSON-shaped answers arrive already parsed.
  const content = typeof raw === "string" ? raw.trim() : raw && typeof raw === "object" ? JSON.stringify(raw) : "";
  return { content, model, latencyMs: Date.now() - started };
}
