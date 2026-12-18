import type { Env } from "../config/env.js";
import { OpenAiCompatibleProvider } from "./openaiCompatible.js";
import type { LlmProvider } from "./types.js";

/** Builds the ordered provider chain from config. An empty chain is valid: the quiz then uses the deterministic generator only. */
export function providersFromEnv(env: Env): LlmProvider[] {
  const chain: LlmProvider[] = [];
  if (env.LLM_API_KEY) {
    chain.push(new OpenAiCompatibleProvider({ baseUrl: env.LLM_BASE_URL, model: env.LLM_MODEL, apiKey: env.LLM_API_KEY, responseFormat: env.LLM_RESPONSE_FORMAT, reasoningEffort: env.LLM_REASONING_EFFORT }));
  }
  if (env.LLM_FALLBACK_BASE_URL && env.LLM_FALLBACK_MODEL && env.LLM_FALLBACK_API_KEY) {
    chain.push(
      new OpenAiCompatibleProvider({
        baseUrl: env.LLM_FALLBACK_BASE_URL,
        model: env.LLM_FALLBACK_MODEL,
        apiKey: env.LLM_FALLBACK_API_KEY,
        responseFormat: env.LLM_FALLBACK_RESPONSE_FORMAT,
      }),
    );
  }
  return chain;
}
