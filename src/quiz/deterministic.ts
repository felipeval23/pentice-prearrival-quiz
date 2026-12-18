import { normalize, type ParsedRules, type Section } from "../source/markdown.js";
import { fingerprint } from "./fingerprint.js";
import { riskOf } from "./risk.js";
import type { QuizQuestion } from "./types.js";

/**
 * Fallback generator that needs no LLM. It builds fill-in-the-blank questions from the facts the
 * document highlights in **bold** (times, amounts, quantities). Grounded by construction: the
 * question IS a sentence of the document. Less natural than LLM questions, but it never fails,
 * so the quiz is always available. Single-answer questions only.
 */

/** "time", "money:<suffix>" or "number:<unit>" so a "48 hours" blank is never offered "15 kg" as a distractor. */
type Kind = string;

interface Fact {
  section: Section;
  sentence: string; // with ** markers
  value: string; // bold text
  kind: Kind;
}

function kindOf(value: string): Kind | null {
  if (/^\d{1,2}:\d{2}\s?(AM|PM)$/i.test(value)) return "time";
  const money = /^\$\d+(?:\.\d+)?(\s.+)?$/.exec(value);
  if (money) return `money:${(money[1] ?? "").trim().toLowerCase()}`;
  const num = /^\d+(?:\.\d+)?\s?([a-z]+(?:\s[a-z]+)*)$/i.exec(value);
  if (num) return `number:${num[1]!.toLowerCase().replace(/s$/, "")}`;
  return null;
}

function shiftTime(value: string, hours: number): string {
  const m = /^(\d{1,2}):(\d{2})\s?(AM|PM)$/i.exec(value)!;
  let h = (Number(m[1]) % 12) + (m[3]!.toUpperCase() === "PM" ? 12 : 0) + hours;
  h = ((h % 24) + 24) % 24;
  const suffix = h >= 12 ? "PM" : "AM";
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:${m[2]} ${suffix}`;
}

function scaleLeadingNumber(value: string, factor: number): string {
  return value.replace(/\d+(\.\d+)?/, (n) => {
    const scaled = Number(n) * factor;
    return n.includes(".") ? scaled.toFixed(1) : String(Math.max(1, Math.round(scaled)));
  });
}

function distractors(fact: Fact, sameKind: string[]): string[] {
  const out = new Set<string>();
  const correct = normalize(fact.value);
  for (const v of sameKind) if (normalize(v) !== correct) out.add(v);
  const synth =
    fact.kind === "time"
      ? [-1, 1, -2, 2, 3].map((h) => shiftTime(fact.value, h))
      : [0.5, 1.5, 2, 3, 0.8].map((f) => scaleLeadingNumber(fact.value, f));
  for (const v of synth) if (normalize(v) !== correct) out.add(v);
  // Prefer document values (more plausible), then synthesized ones; deterministic order.
  return [...out].filter((v, i, arr) => arr.findIndex((x) => normalize(x) === normalize(v)) === i).slice(0, 3);
}

function sectionSentencesWithBold(markdown: string, rules: ParsedRules): { section: Section; sentence: string }[] {
  const out: { section: Section; sentence: string }[] = [];
  const blocks = markdown.replace(/\r\n?/g, "\n").split(/\n(?=##\s)/);
  for (const block of blocks) {
    const heading = /^##\s+(.+)$/m.exec(block);
    if (!heading) continue;
    const section = rules.sections.find((s) => s.title === heading[1]!.trim());
    if (!section) continue;
    const body = block.slice(block.indexOf("\n") + 1);
    const chunks = body.split(/\n(?=\s*[-*+]\s)|\n\s*\n/);
    for (const chunk of chunks) {
      const flat = chunk.replace(/^\s*[-*+]\s+/gm, "").replace(/\s+/g, " ").trim();
      for (const sentence of flat.split(/(?<=[.!?;])\s+(?=[A-Z])/)) {
        if (sentence.includes("**")) out.push({ section, sentence: sentence.trim() });
      }
    }
  }
  return out;
}

export function extractFacts(markdown: string, rules: ParsedRules): Fact[] {
  const facts: Fact[] = [];
  for (const { section, sentence } of sectionSentencesWithBold(markdown, rules)) {
    for (const m of sentence.matchAll(/\*\*(.+?)\*\*/g)) {
      const value = m[1]!.trim();
      const kind = kindOf(value);
      if (kind) facts.push({ section, sentence, value, kind });
    }
  }
  return facts;
}

export function deterministicQuestions(args: {
  markdown: string;
  rules: ParsedRules;
  targets: Section[];
  count: number;
  excludeFingerprints?: Set<string>;
  excludeQuotes?: Set<string>;
}): QuizQuestion[] {
  const facts = extractFacts(args.markdown, args.rules);
  const byKind = (k: Kind) => facts.filter((f) => f.kind === k).map((f) => f.value);
  const order = [...args.targets.map((t) => t.id), ...args.rules.sections.map((s) => s.id)];
  // Round robin: one fact per section in strategy order, then second facts, and so on.
  const bySection = new Map<string, Fact[]>();
  for (const f of [...facts].sort((a, b) => order.indexOf(a.section.id) - order.indexOf(b.section.id))) {
    bySection.set(f.section.id, [...(bySection.get(f.section.id) ?? []), f]);
  }
  const ranked: Fact[] = [];
  for (let round = 0; ranked.length < facts.length; round++) {
    for (const list of bySection.values()) if (list[round]) ranked.push(list[round]!);
  }

  const picked: QuizQuestion[] = [];
  const usedSentences = new Set<string>();
  for (const fact of ranked) {
    if (picked.length >= args.count) break;
    const quote = fact.sentence.replace(/\*\*/g, "");
    if (usedSentences.has(quote) || args.excludeQuotes?.has(normalize(quote))) continue;
    const blanked = fact.sentence.replace(`**${fact.value}**`, "_____").replace(/\*\*/g, "");
    const prompt = `According to the house rules, what fills the blank? "${blanked}"`;
    const fp = fingerprint(prompt);
    if (args.excludeFingerprints?.has(fp)) continue;
    const wrong = distractors(fact, byKind(fact.kind));
    if (wrong.length < 3) continue;
    // Deterministic position of the correct answer, derived from the fingerprint.
    const pos = parseInt(fp.slice(0, 2), 16) % 4;
    const options = [...wrong];
    options.splice(pos, 0, fact.value);
    usedSentences.add(quote);
    picked.push({
      prompt,
      options: options as [string, string, string, string],
      correct: [pos],
      type: "single",
      sectionId: fact.section.id,
      sectionTitle: fact.section.title,
      sourceQuote: quote,
      risk: riskOf(quote),
      fingerprint: fp,
      origin: "deterministic",
      judge: "skipped",
    });
  }
  // Keep strategy order: targets were ordered least to most important.
  return picked;
}
