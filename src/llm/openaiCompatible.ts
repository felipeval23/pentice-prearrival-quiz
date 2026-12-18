import type { ChatMessage, LlmProvider } from "./types.js";

/**
 * Talks to any OpenAI-compatible /chat/completions endpoint (Groq, OpenRouter, a local Ollama, ...).
 * No SDK on purpose: one HTTP call is easier to reason about, time out and test.
 */
export class OpenAiCompatibleProvider implements LlmProvider {
  readonly name: string;

  constructor(
    private readonly cfg: { baseUrl: string; model: string; apiKey: string; label?: string },
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    this.name = `${cfg.label ?? new URL(cfg.baseUrl).host}:${cfg.model}`;
  }

  async complete(messages: ChatMessage[], signal: AbortSignal): Promise<string> {
    const res = await this.fetchImpl(`${this.cfg.baseUrl.replace(/\/$/, "")}/chat/completions`, {
      method: "POST",
      signal,
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${this.cfg.apiKey}`,
      },
      body: JSON.stringify({
        model: this.cfg.model,
        messages,
        temperature: 0.4,
        response_format: { type: "json_object" },
      }),
    });
    if (!res.ok) {
      const detail = (await res.text()).slice(0, 300);
      throw new Error(`LLM HTTP ${res.status}: ${detail}`);
    }
    const data = (await res.json()) as { choices?: { message?: { content?: string } }[] };
    const content = data.choices?.[0]?.message?.content;
    if (typeof content !== "string" || content.length === 0) throw new Error("LLM returned an empty message");
    return content;
  }
}
