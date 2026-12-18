import type { Risk } from "./types.js";

/**
 * A rule is "high risk" when breaking it costs the guest money or the stay, or affects other residents.
 * Deterministic on purpose: the LLM never decides what is high risk.
 */
const HIGH_RISK = /\$\s?\d|tow(ed)?\b|ends? the stay|end the stay|ticketed|lock change|without a refund|not allowed|deposit|fee\b/i;

export function riskOf(text: string): Risk {
  return HIGH_RISK.test(text) ? "high" : "normal";
}

export function riskScore(text: string): number {
  const matches = text.match(new RegExp(HIGH_RISK.source, "gi"));
  return matches ? matches.length : 0;
}
