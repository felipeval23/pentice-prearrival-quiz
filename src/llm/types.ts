export interface ChatMessage {
  role: "system" | "user";
  content: string;
}

/** How the provider is asked to shape its answer. The answer is validated by our code either way. */
export type ResponseFormat = "json_schema" | "json_object" | "none";

export interface CompleteOptions {
  /** JSON Schema of the expected answer, used when the provider runs in "json_schema" mode. */
  jsonSchema?: { name: string; schema: Record<string, unknown> };
}

export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export interface LlmCompletion {
  text: string;
  /** As reported by the provider; absent when it does not report usage. */
  usage?: TokenUsage;
}

export interface LlmProvider {
  /** Human-readable id stored with every generated quiz, e.g. "groq:llama-3.3-70b-versatile". */
  readonly name: string;
  /** Returns the raw text of the model answer and its token usage. Must honour the AbortSignal. */
  complete(messages: ChatMessage[], signal: AbortSignal, opts?: CompleteOptions): Promise<LlmCompletion>;
}

export interface LlmCallRecord {
  provider: string;
  purpose: string;
  latencyMs: number;
  ok: boolean;
  error?: string;
  promptChars: number;
  responseChars: number;
  usage?: TokenUsage;
}

export type LlmCallLogger = (record: LlmCallRecord) => void;
