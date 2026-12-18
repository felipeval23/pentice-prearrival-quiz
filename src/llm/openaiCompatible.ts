import type { ChatMessage, CompleteOptions, LlmCompletion, LlmProvider, ResponseFormat } from "./types.js";

/**
 * Talks to any OpenAI-compatible /chat/completions endpoint (Groq, OpenRouter, a local Ollama, ...).
 * No SDK on purpose: one HTTP call is easier to reason about, time out and test.
 */
export class OpenAiCompatibleProvider implements LlmProvider {
  readonly name: string;

  constructor(
    private readonly cfg: { baseUrl: string; model: string; apiKey: string; responseFormat?: ResponseFormat; reasoningEffort?: "low" | "medium" | "high"; maxTokens?: number; label?: string },
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    this.name = `${cfg.label ?? new URL(cfg.baseUrl).host}:${cfg.model}`;
  }

  private responseFormat(opts?: CompleteOptions): Record<string, unknown> | undefined {
    const mode = this.cfg.responseFormat ?? "json_schema";
    if (mode === "json_schema" && opts?.jsonSchema) {
      return { type: "json_schema", json_schema: { name: opts.jsonSchema.name, strict: true, schema: opts.jsonSchema.schema } };
    }
    if (mode === "json_object" || mode === "json_schema") return { type: "json_object" };
    return undefined;
  }

  async complete(messages: ChatMessage[], signal: AbortSignal, opts?: CompleteOptions): Promise<LlmCompletion> {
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
        response_format: this.responseFormat(opts),
        max_completion_tokens: this.cfg.maxTokens ?? 8000,
        // Reasoning models (gpt-oss) can spend the whole budget thinking and return no JSON; only sent when configured.
        ...(this.cfg.reasoningEffort ? { reasoning_effort: this.cfg.reasoningEffort } : {}),
      }),
    });
    if (!res.ok) {
      const detail = (await res.text()).slice(0, 300);
      throw new Error(`LLM HTTP ${res.status}: ${detail}`);
    }
    const data = (await res.json()) as {
      choices?: { message?: { content?: string } }[];
      usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
    };
    const content = data.choices?.[0]?.message?.content;
    if (typeof content !== "string" || content.length === 0) throw new Error("LLM returned an empty message");
    const u = data.usage;
    const usage =
      u && typeof u.total_tokens === "number"
        ? { promptTokens: u.prompt_tokens ?? 0, completionTokens: u.completion_tokens ?? 0, totalTokens: u.total_tokens }
        : undefined;
    return { text: content, usage };
  }
}
