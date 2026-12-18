import type { ChatMessage, CompleteOptions, LlmCallLogger, LlmProvider } from "./types.js";

export class LlmTimeoutError extends Error {}

/**
 * Calls one provider with a hard timeout and records the call (latency, outcome, sizes).
 * The record is our minimal observability: it lands in the llm_calls table.
 */
export async function callWithTimeout(
  provider: LlmProvider,
  messages: ChatMessage[],
  opts: { timeoutMs: number; purpose: string; log?: LlmCallLogger; complete?: CompleteOptions },
): Promise<string> {
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new LlmTimeoutError(`timed out after ${opts.timeoutMs} ms`)), opts.timeoutMs);
  const promptChars = messages.reduce((n, m) => n + m.content.length, 0);
  try {
    const out = await Promise.race([
      provider.complete(messages, controller.signal, opts.complete),
      new Promise<never>((_, reject) =>
        controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true }),
      ),
    ]);
    opts.log?.({ provider: provider.name, purpose: opts.purpose, latencyMs: Date.now() - started, ok: true, promptChars, responseChars: out.text.length, usage: out.usage });
    return out.text;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    opts.log?.({ provider: provider.name, purpose: opts.purpose, latencyMs: Date.now() - started, ok: false, error: message, promptChars, responseChars: 0 });
    throw err;
  } finally {
    clearTimeout(timer);
  }
}
