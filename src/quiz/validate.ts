import { normalize, type ParsedRules } from "../source/markdown.js";
import { fingerprint } from "./fingerprint.js";
import { LlmCandidateSchema } from "./llmSchema.js";
import { riskOf } from "./risk.js";
import type { QuizQuestion } from "./types.js";

export type ValidationOutcome = { ok: true; question: QuizQuestion } | { ok: false; reason: string; prompt?: string };

const BANNED_OPTIONS = /\b(all|none|both|neither) of (the )?(above|these|them)\b/i;
/** Money, clock times (with am/pm when present) and bare numbers. Units are ignored on purpose. */
const FACT_TOKEN = /\$\s?\d+(?:\.\d+)?|\b\d{1,2}:\d{2}(?:\s?[ap]m\b)?|\b\d+(?:\.\d+)?\b/gi;

function factTokens(text: string): string[] {
  return (normalize(text).match(FACT_TOKEN) ?? []).map((t) => t.replace(/\s+/g, ""));
}

/** Finds which section contains the (normalized) quote. The quote decides the section, not the LLM's claim. */
function sectionForQuote(rules: ParsedRules, normQuote: string) {
  return rules.sections.find((s) => normalize(s.text).includes(normQuote));
}

/**
 * Turns one untrusted LLM candidate into a QuizQuestion or a rejection reason.
 * Rules:
 *  1. Shape: question text, exactly 4 distinct non-empty options, 1 to 3 valid correct indices.
 *  2. No "all/none of the above" (they break per-option scoring).
 *  3. Grounding: source_quote must appear verbatim (after normalization) in the house rules.
 *  4. Support: every number, time or amount in a correct option must appear in the quote.
 */
export function validateCandidate(raw: unknown, rules: ParsedRules): ValidationOutcome {
  const parsed = LlmCandidateSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, reason: "malformed candidate (schema)" };
  const c = parsed.data;
  const prompt = c.question.trim();

  if (prompt.length < 10 || prompt.length > 300) return { ok: false, reason: "question text length out of bounds", prompt };
  const options = c.options.map((o) => o.trim());
  if (options.length !== 4) return { ok: false, reason: `expected 4 options, got ${options.length}`, prompt };
  if (options.some((o) => o.length === 0 || o.length > 200)) return { ok: false, reason: "empty or oversized option", prompt };
  if (new Set(options.map((o) => normalize(o))).size !== 4) return { ok: false, reason: "duplicate options", prompt };
  if (options.some((o) => BANNED_OPTIONS.test(o))) return { ok: false, reason: "uses all/none of the above", prompt };

  const correct = [...new Set(c.correct_indices)].sort((a, b) => a - b);
  if (correct.length !== c.correct_indices.length) return { ok: false, reason: "repeated correct index", prompt };
  if (correct.length < 1 || correct.length > 3) return { ok: false, reason: "needs 1 to 3 correct options", prompt };
  if (correct.some((i) => !Number.isInteger(i) || i < 0 || i > 3)) return { ok: false, reason: "correct index out of range", prompt };

  const normQuote = normalize(c.source_quote);
  if (normQuote.length < 15) return { ok: false, reason: "source quote too short to verify", prompt };
  if (!rules.normalizedText.includes(normQuote)) return { ok: false, reason: "source quote not found in house rules (unsupported)", prompt };

  const quoteTokens = new Set(factTokens(c.source_quote));
  for (const i of correct) {
    const missing = factTokens(options[i]!).filter((t) => !quoteTokens.has(t));
    if (missing.length > 0) return { ok: false, reason: `correct option has facts not in quote: ${missing.join(", ")}`, prompt };
  }

  const section = sectionForQuote(rules, normQuote) ?? rules.sections[0];
  if (!section) return { ok: false, reason: "document has no sections", prompt };

  return {
    ok: true,
    question: {
      prompt,
      options: options as [string, string, string, string],
      correct,
      type: correct.length > 1 ? "multiple" : "single",
      sectionId: section.id,
      sectionTitle: section.title,
      sourceQuote: c.source_quote.trim(),
      risk: riskOf(c.source_quote),
      fingerprint: fingerprint(prompt),
      origin: "llm",
    },
  };
}
