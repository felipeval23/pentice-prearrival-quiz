import { describe, expect, it } from "vitest";
import { parseRules } from "../src/source/markdown.js";
import { generateQuiz, JUDGE_SPARES } from "../src/quiz/generator.js";
import { buildJudgePrompt, compareWithKey } from "../src/quiz/judge.js";
import type { QuizQuestion } from "../src/quiz/types.js";
import { FakeProvider, fakeJudge, HARBOR, harborLlmOutput } from "./helpers.js";

const q = (options: string[], correct: number[], prompt = "Which animals are not allowed?"): QuizQuestion => ({
  prompt, options: options as QuizQuestion["options"], correct, type: correct.length > 1 ? "multiple" : "single",
  sectionId: "pets", sectionTitle: "Pets", sourceQuote: "Cats and other animals are not allowed.", risk: "high",
  fingerprint: "x", origin: "llm", judge: "unverified",
});

describe("compareWithKey", () => {
  // Real case from gpt-oss-120b on Pine Court: keyed "Cats" only, but birds and fish are "other animals".
  it("fails when a wrong option is also true", () => {
    const r = compareWithKey(q(["Dogs", "Cats", "Birds", "Fish"], [1]), ["false", "true", "true", "true"]);
    expect(r).toMatchObject({ status: "failed", reason: expect.stringContaining('"Birds" is also true') });
  });
  it("fails when a keyed answer is not supported", () => {
    expect(compareWithKey(q(["a", "b", "c", "d"], [0]), ["not_stated", "false", "false", "false"]).status).toBe("failed");
  });
  it("passes when it matches the key (not_stated is fine for a wrong option)", () => {
    expect(compareWithKey(q(["a", "b", "c", "d"], [0, 2]), ["true", "false", "true", "not_stated"]).status).toBe("passed");
  });
  it("is unverified when the judge skipped the question or gave the wrong number of verdicts", () => {
    expect(compareWithKey(q(["a", "b", "c", "d"], [0]), undefined).status).toBe("unverified");
    expect(compareWithKey(q(["a", "b", "c", "d"], [0]), ["true"]).status).toBe("unverified");
  });
});

describe("judge prompt", () => {
  it("never shows the answer key or the source quote", () => {
    const content = buildJudgePrompt(HARBOR, [q(["Dogs", "Cats", "Birds", "Fish"], [1])]).map((m) => m.content).join("\n");
    expect(content).not.toMatch(/correct_indices|source_quote|keyed/i);
    expect(content).not.toContain("Cats and other animals are not allowed."); // the quote (not in Harbor's rules)
    expect(content).toContain("option 3: Birds");
  });
});

describe("generateQuiz with the judge", () => {
  const base = { markdown: HARBOR, rules: parseRules(HARBOR), strategy: "by-section" as const, count: 5, timeoutMs: 200 };

  it("drops a question the judge disagrees with and uses a spare instead of the fallback", async () => {
    const llm = new FakeProvider("fake", [harborLlmOutput(), fakeJudge(["What time does check-in open?"])]);
    const r = await generateQuiz({ ...base, providers: [llm] });
    expect(r.questions).toHaveLength(5);
    expect(r.questions.map((x) => x.prompt)).not.toContain("What time does check-in open?");
    expect(r.questions.every((x) => x.origin === "llm" && x.judge === "passed")).toBe(true);
    expect(r.rejected.some((x) => x.reason.startsWith("judge:"))).toBe(true);
    expect(JUDGE_SPARES).toBeGreaterThan(0);
  });

  it("fails open: judge down means questions are served as unverified, never a broken quiz", async () => {
    const llm = new FakeProvider("fake", [harborLlmOutput(), "this is not json"]);
    const r = await generateQuiz({ ...base, providers: [llm] });
    expect(r.questions).toHaveLength(5);
    expect(r.questions.every((x) => x.judge === "unverified")).toBe(true);
    expect(r.judgeError).toMatch(/judge unavailable/);
  });

  it("does not run without LLM questions, and deterministic questions are marked skipped", async () => {
    const r = await generateQuiz({ ...base, providers: [] });
    expect(r.questions.every((x) => x.origin === "deterministic" && x.judge === "skipped")).toBe(true);
    expect(r.judgeError).toBeUndefined();
  });

  it("can be turned off", async () => {
    const llm = new FakeProvider("fake", [harborLlmOutput()]);
    const r = await generateQuiz({ ...base, providers: [llm], judge: false });
    expect(llm.calls).toHaveLength(1);
    expect(r.questions.every((x) => x.judge === "unverified")).toBe(true);
  });
});
