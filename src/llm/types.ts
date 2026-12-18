export interface ChatMessage {
  role: "system" | "user";
  content: string;
}

export interface LlmProvider {
  /** Human-readable id stored with every generated quiz, e.g. "groq:llama-3.3-70b-versatile". */
  readonly name: string;
  /** Returns the raw text of the model answer. Must honour the AbortSignal. */
  complete(messages: ChatMessage[], signal: AbortSignal): Promise<string>;
}

export interface LlmCallRecord {
  provider: string;
  purpose: string;
  latencyMs: number;
  ok: boolean;
  error?: string;
  promptChars: number;
  responseChars: number;
}

export type LlmCallLogger = (record: LlmCallRecord) => void;
