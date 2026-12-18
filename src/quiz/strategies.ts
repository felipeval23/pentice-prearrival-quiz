import type { ParsedRules, Section } from "../source/markdown.js";
import { riskScore } from "./risk.js";
import type { Strategy } from "./types.js";

/** Miss rate per section id (0..1), computed from past submitted attempts on the same building. */
export type SectionMissRates = Record<string, number>;

/** Sections that carry no rule worth testing. */
function testable(rules: ParsedRules): Section[] {
  return rules.sections.filter((s) => s.id !== "introduction" && s.sentences.length > 0);
}

/**
 * A strategy only decides WHICH sections the quiz should focus on and in what order.
 * Order matters: later questions weigh more (geometric weights), so the most important
 * sections go last. Pure and deterministic, so it is unit-testable without an LLM.
 */
export function targetSections(
  rules: ParsedRules,
  strategy: Strategy,
  count: number,
  missRates: SectionMissRates = {},
): Section[] {
  const pool = testable(rules);
  let ranked: Section[];
  switch (strategy) {
    case "by-risk":
      ranked = [...pool].sort((a, b) => riskScore(b.text) - riskScore(a.text));
      break;
    case "by-past-mistakes": {
      const hasData = Object.keys(missRates).length > 0;
      ranked = hasData
        ? [...pool].sort((a, b) => (missRates[b.id] ?? 0) - (missRates[a.id] ?? 0) || riskScore(b.text) - riskScore(a.text))
        : [...pool].sort((a, b) => riskScore(b.text) - riskScore(a.text));
      break;
    }
    case "by-section":
    default: {
      // Spread evenly across the document.
      const step = pool.length / Math.min(count, pool.length);
      ranked = Array.from({ length: Math.min(count, pool.length) }, (_, i) => pool[Math.floor(i * step)]!);
      break;
    }
  }
  // Most important first in ranking, but asked last in the quiz (heavier weight).
  return ranked.slice(0, count).reverse();
}
