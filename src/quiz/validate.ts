import { normalize, type ParsedRules } from "../source/markdown.js";
import { fingerprint } from "./fingerprint.js";
import { LlmCandidateSchema } from "./llmSchema.js";
import { riskOf } from "./risk.js";
import type { QuizQuestion } from "./types.js";

export type ValidationOutcome = { ok: true; question: QuizQuestion } | { ok: false; reason: string; prompt?: string; quote?: string };

const BANNED_OPTIONS = /\b(all|none|both|neither) of (the )?(above|these|them)\b/i;
/** Money, clock times (with am/pm when present) and bare numbers. Units are ignored on purpose. */
const FACT_TOKEN = /\$\s?\d+(?:\.\d+)?|\b\d{1,2}:\d{2}(?:\s?[ap]m\b)?|\b\d+(?:\.\d+)?\b/gi;

const NUMBER_WORDS: Record<string, string> = { one: "1", two: "2", three: "3", four: "4", five: "5", six: "6", seven: "7", eight: "8", nine: "9", ten: "10", twelve: "12" };

/** "two hours" = "2 hours", and "10 PM" = "10 p.m." = "10:00 PM". */
function digits(text: string): string {
  return text
    .replace(/\b(one|two|three|four|five|six|seven|eight|nine|ten|twelve)\b/g, (w) => NUMBER_WORDS[w]!)
    .replace(/\b([ap])\.m\.?/g, "$1m")
    .replace(/\b(\d{1,2})(?::(\d{2}))?\s?([ap]m)\b/g, (_m, h: string, min: string | undefined, ap: string) => `${h}:${min ?? "00"} ${ap}`);
}

function factTokens(text: string): string[] {
  return (digits(normalize(text)).match(FACT_TOKEN) ?? []).map((t) => t.replace(/\s+/g, ""));
}

const STOPWORDS = new Set("the a an and or of to in on at for is are be by with your you it its no not per from this that if any all can may must only after before".split(" "));

function contentWords(text: string): string[] {
  return normalize(text).replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter((w) => w.length > 2 && !STOPWORDS.has(w) && !/^\d/.test(w));
}

/**
 * A quote is grounded when it appears verbatim, or when it is several sentences that EACH appear
 * verbatim (the LLM sometimes joins two true sentences from different paragraphs).
 */
function quoteIsGrounded(rules: ParsedRules, quote: string): boolean {
  const norm = normalize(quote);
  if (rules.normalizedText.includes(norm)) return true;
  const parts = norm.split(/(?<=[.!?;])\s+/).map((p) => p.trim()).filter(Boolean);
  return parts.length > 1 && parts.every((p) => p.length >= 15 && rules.normalizedText.includes(p));
}

/**
 * Heuristic for a wrong option that is actually TRUE somewhere in the rules: it carries a fact
 * (amount, time, number) found in a sentence that also shares most of its words. Such a question
 * would penalize a guest who knows the rules, so it is dropped. Conservative on purpose: it may drop
 * a fine question, never the reverse. Options without facts cannot be checked this way (see README).
 */
function wrongOptionLooksTrue(rules: ParsedRules, option: string): boolean {
  const facts = factTokens(option);
  if (facts.length === 0) return false;
  const words = contentWords(option);
  if (words.length === 0) return false;
  return rules.sections.some((s) =>
    s.sentences.some((sentence) => {
      const sentenceFacts = new Set(factTokens(sentence));
      if (!facts.every((f) => sentenceFacts.has(f))) return false;
      const sentenceWords = new Set(contentWords(sentence));
      const shared = words.filter((w) => sentenceWords.has(w) || sentenceWords.has(w.replace(/s$/, ""))).length;
      return shared / words.length >= 0.5;
    }),
  );
}

/** Finds which section contains the (normalized) quote. The quote decides the section, not the LLM's claim. */
function sectionForQuote(rules: ParsedRules, normQuote: string) {
  const first = normQuote.split(/(?<=[.!?;])\s+/)[0] ?? normQuote;
  return rules.sections.find((s) => normalize(s.text).includes(normQuote)) ?? rules.sections.find((s) => normalize(s.text).includes(first));
}

/**
 * Turns one untrusted LLM candidate into a QuizQuestion or a rejection reason.
 * Rules:
 *  1. Shape: question text, exactly 4 distinct non-empty options, 1 to 3 valid correct indices.
 *  2. No "all/none of the above" (they break per-option scoring).
 *  3. Grounding: source_quote must appear verbatim (after normalization) in the house rules.
 *  4. Support: every number, time or amount in a correct option must appear in the quote.
 *  5. No true distractors: a wrong option must not be a fact stated in the rules (heuristic).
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
  if (!quoteIsGrounded(rules, c.source_quote)) return { ok: false, reason: "source quote not found in house rules (unsupported)", prompt, quote: c.source_quote };

  const quoteTokens = new Set(factTokens(c.source_quote));
  for (const i of correct) {
    const missing = factTokens(options[i]!).filter((t) => !quoteTokens.has(t));
    if (missing.length > 0) return { ok: false, reason: `correct option has facts not in quote: ${missing.join(", ")}`, prompt, quote: c.source_quote };
  }

  for (let i = 0; i < 4; i++) {
    if (!correct.includes(i) && wrongOptionLooksTrue(rules, options[i]!)) {
      return { ok: false, reason: `wrong option "${options[i]}" is stated as true in the rules`, prompt, quote: c.source_quote };
    }
  }

  const section = sectionForQuote(rules, normQuote) ?? rules.sections[0];
  if (!section) return { ok: false, reason: "document has no sections", prompt };

  // The model sometimes writes "(select all that apply)" on a question with one correct option;
  // the UI already says "Choose one" or "Choose all that apply", so a contradicting hint is removed.
  const shownPrompt = correct.length > 1 ? prompt : prompt.replace(/\s*\(?\b(?:select|choose|check|pick) all that apply\b\)?\.?/i, "").trim();

  return {
    ok: true,
    question: {
      prompt: shownPrompt,
      options: options as [string, string, string, string],
      correct,
      type: correct.length > 1 ? "multiple" : "single",
      sectionId: section.id,
      sectionTitle: section.title,
      // Stored as plain text (the LLM sometimes copies the ** markers); grounding was checked on the normalized form.
      sourceQuote: c.source_quote.replace(/\*\*|__/g, "").replace(/\s+/g, " ").trim(),
      risk: riskOf(c.source_quote),
      fingerprint: fingerprint(prompt),
      origin: "llm",
      judge: "unverified",
    },
  };
}
