import { describe, expect, it } from "vitest";
import { finalScore, hasPassed, questionWeight, scoreQuestion } from "../src/scoring/score.js";

describe("scoreQuestion: single answer", () => {
  const q = { type: "single" as const, correct: [2] };
  it("4 points for the correct option", () => expect(scoreQuestion(q, [2])).toBe(4));
  it("0 for a wrong option", () => expect(scoreQuestion(q, [1])).toBe(0));
  it("0 when unanswered", () => {
    expect(scoreQuestion(q, [])).toBe(0);
    expect(scoreQuestion(q, null)).toBe(0);
    expect(scoreQuestion(q, undefined)).toBe(0);
  });
  it("0 when more than one option is sent, even if one is right", () => expect(scoreQuestion(q, [2, 3])).toBe(0));
});

describe("scoreQuestion: multiple answer (proportional, wrong picks cancel right ones)", () => {
  const q = { type: "multiple" as const, correct: [0, 2] };
  it("all correct and nothing else: 4", () => expect(scoreQuestion(q, [0, 2])).toBe(4));
  it("half of the correct ones: 2", () => expect(scoreQuestion(q, [0])).toBe(2));
  it("one right and one wrong: 0", () => expect(scoreQuestion(q, [0, 1])).toBe(0));
  it("selecting every option does not game the score: 0", () => expect(scoreQuestion(q, [0, 1, 2, 3])).toBe(0));
  it("only wrong options: 0 (never negative)", () => expect(scoreQuestion(q, [1, 3])).toBe(0));
  it("three correct options, two picked: 8/3", () => {
    expect(scoreQuestion({ type: "multiple", correct: [0, 1, 3] }, [0, 3])).toBeCloseTo(2.6667, 4);
  });
  it("order and duplicates of the selection do not matter", () => expect(scoreQuestion(q, [2, 0, 2])).toBe(4));
});

describe("questionWeight: geometric sequence starting at 1.0, +10% per question", () => {
  it("w0 = 1, w1 = 1.1, w2 = 1.21", () => {
    expect(questionWeight(0)).toBe(1);
    expect(questionWeight(1)).toBeCloseTo(1.1, 12);
    expect(questionWeight(2)).toBeCloseTo(1.21, 12);
    expect(questionWeight(7)).toBeCloseTo(1.9487171, 6);
  });
  it("rejects invalid positions", () => {
    expect(() => questionWeight(-1)).toThrow();
    expect(() => questionWeight(1.5)).toThrow();
  });
});

describe("finalScore: weighted average", () => {
  const w = [0, 1, 2, 3, 4].map(questionWeight);
  it("all perfect = 4 points = 100%", () => expect(finalScore([4, 4, 4, 4, 4], w)).toEqual({ points: 4, percent: 100 }));
  it("all zero = 0%", () => expect(finalScore([0, 0, 0, 0, 0], w)).toEqual({ points: 0, percent: 0 }));
  it("later questions weigh more", () => {
    const missFirst = finalScore([0, 4, 4, 4, 4], w).percent;
    const missLast = finalScore([4, 4, 4, 4, 0], w).percent;
    expect(missFirst).toBeGreaterThan(missLast);
  });
  it("matches a hand computed value", () => {
    // (4*1 + 2*1.1 + 0*1.21) / (1 + 1.1 + 1.21) = 6.2 / 3.31
    const r = finalScore([4, 2, 0], [0, 1, 2].map(questionWeight));
    expect(r.points).toBeCloseTo(1.8731, 4);
    expect(r.percent).toBeCloseTo(46.8278, 3);
  });
  it("is deterministic", () => {
    const s = [4, 2.6667, 0, 4, 1.3333, 4];
    const ws = s.map((_, i) => questionWeight(i));
    expect(finalScore(s, ws)).toEqual(finalScore([...s], [...ws]));
  });
  it("rejects bad input", () => {
    expect(() => finalScore([], [])).toThrow();
    expect(() => finalScore([4], [1, 1.1])).toThrow();
  });
});

describe("hasPassed", () => {
  it("passes at the threshold with no zero on high risk rules", () => expect(hasPassed({ percent: 75, thresholdPercent: 75, highRiskScores: [4, 2] })).toBe(true));
  it("fails below the threshold", () => expect(hasPassed({ percent: 74.99, thresholdPercent: 75, highRiskScores: [] })).toBe(false));
  it("fails with a zero on a high risk rule even with a high score", () => expect(hasPassed({ percent: 90, thresholdPercent: 75, highRiskScores: [4, 0] })).toBe(false));
});
