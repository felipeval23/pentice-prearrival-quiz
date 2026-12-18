export type QuestionType = "single" | "multiple";
export type Risk = "high" | "normal";
export type Strategy = "by-section" | "by-risk" | "by-past-mistakes";

/** A question that passed validation. Once stored in a quiz it never changes. */
export interface QuizQuestion {
  prompt: string;
  /** Always exactly 4. */
  options: [string, string, string, string];
  /** Indices into options, sorted ascending, 1 to 3 entries. */
  correct: number[];
  type: QuestionType;
  sectionId: string;
  sectionTitle: string;
  /** Verbatim excerpt of the house rules that supports the correct answer(s). */
  sourceQuote: string;
  risk: Risk;
  /** Stable hash of the normalized prompt, used to avoid repeating questions on a retake. */
  fingerprint: string;
  origin: "llm" | "deterministic";
  /**
   * Second-opinion check (judge.ts): "passed", "unverified" (judge unavailable, question still passed
   * every deterministic check) or "skipped" (deterministic questions: grounded by construction).
   */
  judge: "passed" | "unverified" | "skipped";
}

export interface RejectedCandidate {
  reason: string;
  prompt?: string;
  /** The quote the LLM claimed, kept for auditing false rejections. */
  quote?: string;
}

export interface GenerationResult {
  questions: QuizQuestion[];
  /** Which generators produced the questions, e.g. ["groq:llama-3.3-70b-versatile", "deterministic"]. */
  generators: string[];
  rejected: RejectedCandidate[];
  strategy: Strategy;
  /** Why the judge could not run, if it could not. */
  judgeError?: string;
}
