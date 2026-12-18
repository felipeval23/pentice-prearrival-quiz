/**
 * Scoring is pure, deterministic and has no I/O. Every rule here is covered by test/scoring.test.ts.
 *
 * Per question (0..4 points):
 *  - single answer:   4 if the guest selected exactly the correct option, else 0.
 *  - multiple answer: 4 * max(0, (correct selected - wrong selected) / number of correct options).
 *    Wrong selections cancel correct ones, otherwise "select everything" would always score 4.
 *  - no answer: 0.
 *
 * Final score: weighted average of question scores. Weights are a geometric sequence
 * w_i = 1.1^i (i = 0 for the first question), so later questions weigh more.
 */

export const MAX_POINTS = 4;
export const WEIGHT_GROWTH = 1.1;

export interface ScorableQuestion {
  type: "single" | "multiple";
  correct: number[];
}

export function questionWeight(position: number): number {
  if (!Number.isInteger(position) || position < 0) throw new RangeError("position must be a non-negative integer");
  return WEIGHT_GROWTH ** position;
}

export function scoreQuestion(q: ScorableQuestion, selected: readonly number[] | null | undefined): number {
  if (!selected || selected.length === 0) return 0;
  const picked = new Set(selected);
  const correct = new Set(q.correct);

  if (q.type === "single") {
    return picked.size === 1 && correct.has([...picked][0]!) ? MAX_POINTS : 0;
  }

  let hits = 0;
  let misses = 0;
  for (const i of picked) (correct.has(i) ? hits++ : misses++);
  const ratio = Math.max(0, (hits - misses) / correct.size);
  return round(MAX_POINTS * ratio);
}

export interface FinalScore {
  /** Weighted average on the 0..4 scale. */
  points: number;
  /** Same value as a percentage, 0..100. */
  percent: number;
}

export function finalScore(scores: readonly number[], weights: readonly number[]): FinalScore {
  if (scores.length === 0) throw new RangeError("cannot score an empty quiz");
  if (scores.length !== weights.length) throw new RangeError("scores and weights must have the same length");
  let num = 0;
  let den = 0;
  scores.forEach((s, i) => {
    num += s * weights[i]!;
    den += weights[i]!;
  });
  const points = num / den;
  return { points: round(points), percent: round((points / MAX_POINTS) * 100) };
}

/** Rounds to 4 decimals so stored values are stable across platforms. */
function round(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}

export interface PassInput {
  percent: number;
  thresholdPercent: number;
  /** Scores of the questions about high risk rules (money, end of stay, towing). */
  highRiskScores: number[];
}

/** Passed = at least the threshold AND no high risk question with 0 points. */
export function hasPassed(input: PassInput): boolean {
  return input.percent >= input.thresholdPercent && input.highRiskScores.every((s) => s > 0);
}
