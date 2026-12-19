import { callWithTimeout } from "../llm/withTimeout.js";
import type { LlmCallLogger, LlmProvider } from "../llm/types.js";
import { normalize, splitSentences, type ParsedRules } from "../source/markdown.js";
import { deterministicQuestions } from "./deterministic.js";
import { extractJson, LlmEnvelopeSchema, QUIZ_JSON_SCHEMA } from "./llmSchema.js";
import { judgeQuestions } from "./judge.js";
import { buildGenerationPrompt } from "./prompt.js";
import { targetSections, type SectionMissRates } from "./strategies.js";
import type { GenerationResult, QuizQuestion, RejectedCandidate, Strategy } from "./types.js";
import { validateCandidate } from "./validate.js";

export const MIN_QUESTIONS = 5;
export const MAX_QUESTIONS = 8;
/** Extra validated LLM questions kept so the judge can drop some without falling back to the deterministic generator. */
export const JUDGE_SPARES = 3;
/** Multiple-answer questions are harder and noisier to score; cap them whatever the LLM returns. */
export const MAX_MULTIPLE = 2;

export interface GenerateArgs {
  markdown: string;
  rules: ParsedRules;
  strategy: Strategy;
  count: number;
  providers: LlmProvider[];
  timeoutMs: number;
  missRates?: SectionMissRates;
  /** Questions the guest already answered correctly: never ask them again. */
  exclude?: { fingerprints: Set<string>; quotes: Set<string>; prompts: string[] };
  log?: LlmCallLogger;
  /** Run the LLM judge on LLM questions (default true). */
  judge?: boolean;
}

/**
 * The quiz agent:
 *   1. a strategy picks target sections (deterministic),
 *   2. each LLM provider in the chain is asked for candidates, with a hard timeout,
 *   3. every candidate is validated and grounded on its own (bad ones are dropped, not fatal),
 *   4. an LLM judge, blind to the answer key, re-checks every option of the LLM questions (one call),
 *   5. if the quiz is short, the deterministic generator fills the gap.
 * The function never throws because of the LLM; it only throws if the document itself
 * cannot produce MIN_QUESTIONS questions at all.
 */
export async function generateQuiz(args: GenerateArgs): Promise<GenerationResult> {
  const count = Math.min(MAX_QUESTIONS, Math.max(MIN_QUESTIONS, args.count));
  const targets = targetSections(args.rules, args.strategy, count, args.missRates);
  const exclude = args.exclude ?? { fingerprints: new Set<string>(), quotes: new Set<string>(), prompts: [] };
  const useJudge = (args.judge ?? true) && args.providers.length > 0;
  // Always accept a few spares: the judge may drop some, and trimming keeps the multiple-answer ones.
  const llmTarget = count + JUDGE_SPARES;

  const accepted: QuizQuestion[] = [];
  const rejected: RejectedCandidate[] = [];
  const generators: string[] = [];
  const seen = new Set<string>();

  const usedQuotes = new Set<string>();
  const usedSentences = new Set<string>();
  // The rule sentences of the document. A quote is mapped to the sentences it overlaps, so a fragment
  // ("Late check-out costs $40 per hour") and the whole sentence count as the same rule.
  const bare = (x: string) => normalize(x).replace(/[.!?;:,\s]+$/, "");
  const ruleSentences = args.rules.sections.flatMap((s) => s.sentences.map(bare)).filter((x) => x.length > 0);
  const rulesOf = (quote: string): string[] => {
    const parts = splitSentences(quote).map(bare).filter((x) => x.length > 0);
    const hits = ruleSentences.filter((r) => parts.some((p) => r.includes(p) || p.includes(r)));
    return hits.length > 0 ? hits : parts;
  };
  /** Returns null when accepted, or the reason it was skipped. */
  const accept = (q: QuizQuestion): string | null => {
    const quote = normalize(q.sourceQuote);
    if (seen.has(q.fingerprint)) return "duplicate question";
    if (exclude.fingerprints.has(q.fingerprint) || exclude.quotes.has(quote)) return "guest already answered this rule correctly";
    if (usedQuotes.has(quote)) return "same source quote as another question";
    // Overlapping quotes test the same rule twice (seen: a two-sentence quote containing another quote, and a
    // fragment of a sentence another question quoted whole).
    const sentences = rulesOf(q.sourceQuote);
    if (sentences.some((x) => usedSentences.has(x))) return "same rule as another question (overlapping quote)";
    if (q.type === "multiple" && accepted.filter((a) => a.type === "multiple").length >= MAX_MULTIPLE) return `more than ${MAX_MULTIPLE} multiple-answer questions`;
    seen.add(q.fingerprint);
    usedQuotes.add(quote);
    for (const x of sentences) usedSentences.add(x);
    accepted.push(q);
    return null;
  };

  for (const provider of args.providers) {
    if (accepted.length >= llmTarget) break;
    let raw: string;
    try {
      raw = await callWithTimeout(
        provider,
        buildGenerationPrompt({
          rules: args.rules,
          markdown: args.markdown,
          targets,
          candidates: llmTarget + 2, // ask for spares: some will fail validation
          avoid: exclude.prompts,
        }),
        { timeoutMs: args.timeoutMs, purpose: "generate-quiz", log: args.log, complete: { jsonSchema: QUIZ_JSON_SCHEMA } },
      );
    } catch (err) {
      rejected.push({ reason: `provider ${provider.name} failed: ${(err as Error).message}` });
      continue;
    }

    let candidates: unknown[];
    try {
      candidates = LlmEnvelopeSchema.parse(extractJson(raw)).questions;
    } catch (err) {
      rejected.push({ reason: `provider ${provider.name} returned unparseable output: ${(err as Error).message.slice(0, 120)}` });
      continue;
    }

    let used = false;
    for (const candidate of candidates) {
      if (accepted.length >= llmTarget) break;
      const outcome = validateCandidate(candidate, args.rules);
      if (!outcome.ok) {
        rejected.push({ reason: outcome.reason, prompt: outcome.prompt, quote: outcome.quote });
        continue;
      }
      const skipped = accept(outcome.question);
      if (skipped === null) used = true;
      else rejected.push({ reason: skipped, prompt: outcome.question.prompt });
    }
    if (used) generators.push(provider.name);
  }

  let judgeError: string | undefined;
  if (useJudge && accepted.length > 0) {
    // Start with providers that just answered; one that failed generation would likely cost another timeout.
    const judgeProviders = [...args.providers].sort((a, b) => Number(generators.includes(b.name)) - Number(generators.includes(a.name)));
    const verdict = await judgeQuestions({ markdown: args.markdown, questions: accepted, providers: judgeProviders, timeoutMs: args.timeoutMs, log: args.log });
    judgeError = verdict.error;
    const kept: QuizQuestion[] = [];
    accepted.forEach((q, i) => {
      const o = verdict.outcomes[i]!;
      if (o.status === "failed") rejected.push({ reason: o.reason, prompt: q.prompt, quote: q.sourceQuote });
      else kept.push({ ...q, judge: o.status });
    });
    // Prefer judge-passed questions, keep generation order otherwise, then drop the spares.
    kept.sort((a, b) => Number(b.judge === "passed") - Number(a.judge === "passed"));
    accepted.splice(0, accepted.length, ...kept);
  }
  if (accepted.length > count) accepted.splice(0, accepted.length, ...trimKeepingMultiple(accepted, count));

  if (accepted.length < count) {
    const fill = deterministicQuestions({
      markdown: args.markdown,
      rules: args.rules,
      targets,
      count: count - accepted.length + 5,
      excludeFingerprints: new Set([...exclude.fingerprints, ...seen]),
      excludeQuotes: new Set([...exclude.quotes, ...accepted.map((q) => normalize(q.sourceQuote))]),
    });
    let used = false;
    for (const q of fill) {
      if (accepted.length >= count) break;
      if (accept(q) === null) used = true;
    }
    if (used) generators.push("deterministic");
  }

  if (accepted.length < MIN_QUESTIONS) {
    throw new Error(`Could only build ${accepted.length} valid questions from this document (minimum ${MIN_QUESTIONS}).`);
  }

  // Final order follows the strategy: target sections ordered least to most important,
  // so the heaviest weights land on the most important rules.
  const rank = new Map(targets.map((t, i) => [t.id, i]));
  const ordered = [...accepted].sort((a, b) => (rank.get(a.sectionId) ?? -1) - (rank.get(b.sectionId) ?? -1));

  return { questions: ordered, generators, rejected, strategy: args.strategy, judgeError };
}

/**
 * Drops the spare questions. Multiple-answer questions that survived validation and the judge are
 * kept first (the model writes few of them and the brief asks for some); the rest keep their order.
 */
export function trimKeepingMultiple(questions: QuizQuestion[], count: number): QuizQuestion[] {
  const keep = new Set(questions.filter((q) => q.type === "multiple").slice(0, Math.min(MAX_MULTIPLE, count)));
  for (const q of questions) {
    if (keep.size >= count) break;
    keep.add(q);
  }
  return questions.filter((q) => keep.has(q));
}
