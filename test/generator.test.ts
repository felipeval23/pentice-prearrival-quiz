import { describe, expect, it } from "vitest";
import { parseRules } from "../src/source/markdown.js";
import { deterministicQuestions, extractFacts } from "../src/quiz/deterministic.js";
import { generateQuiz } from "../src/quiz/generator.js";
import { targetSections } from "../src/quiz/strategies.js";
import { validateCandidate } from "../src/quiz/validate.js";
import { buildGenerationPrompt } from "../src/quiz/prompt.js";
import { FakeProvider, HARBOR, harborLlmOutput, PINE } from "./helpers.js";

const harbor = parseRules(HARBOR);
const pine = parseRules(PINE);

describe("deterministic fallback generator", () => {
  it.each([["Harbor Lofts", HARBOR], ["Pine Court", PINE]])("builds 8 grounded questions for %s", (_name, md) => {
    const rules = parseRules(md);
    const qs = deterministicQuestions({ markdown: md, rules, targets: targetSections(rules, "by-section", 8), count: 8 });
    expect(qs.length).toBe(8);
    for (const q of qs) {
      // Every generated question passes the same validation used for LLM output.
      const v = validateCandidate({ question: q.prompt, options: q.options, correct_indices: q.correct, source_quote: q.sourceQuote }, rules);
      expect(v.ok, `${q.prompt} -> ${!v.ok && v.reason}`).toBe(true);
      expect(new Set(q.options).size).toBe(4);
    }
  });

  it("never mixes units in distractors", () => {
    const qs = deterministicQuestions({ markdown: PINE, rules: pine, targets: targetSections(pine, "by-section", 8), count: 8 });
    for (const q of qs) {
      const units = new Set(q.options.map((o) => (/\$/.test(o) ? `money${o.replace(/\$[\d.]+/, "")}` : /:\d\d/.test(o) ? "time" : o.replace(/[\d.\s]+/g, "").replace(/s$/, ""))));
      expect(units.size, q.options.join(" | ")).toBe(1);
    }
  });

  it("spreads questions over different sections before repeating one", () => {
    const qs = deterministicQuestions({ markdown: PINE, rules: pine, targets: targetSections(pine, "by-section", 6), count: 6 });
    expect(new Set(qs.map((q) => q.sectionId)).size).toBe(6);
  });

  it("is deterministic", () => {
    const args = { markdown: PINE, rules: pine, targets: targetSections(pine, "by-risk", 6), count: 6 };
    expect(deterministicQuestions(args)).toEqual(deterministicQuestions(args));
  });

  it("finds the highlighted facts of each building", () => {
    expect(extractFacts(PINE, pine).map((f) => f.value)).toContain("$60");
    expect(extractFacts(HARBOR, harbor).map((f) => f.value)).toContain("4:00 PM");
  });
});

describe("strategies", () => {
  it("by-risk puts the riskiest section last (heaviest weight)", () => {
    const t = targetSections(harbor, "by-risk", 5);
    expect(t).toHaveLength(5);
    expect(["parking", "deposits-and-damages", "smoking-and-pets", "check-in-and-check-out"]).toContain(t[t.length - 1]!.id);
  });
  it("by-past-mistakes follows miss rates", () => {
    const t = targetSections(pine, "by-past-mistakes", 5, { pool: 0.9, cars: 0.5 });
    expect(t.at(-1)!.id).toBe("pool");
    expect(t.at(-2)!.id).toBe("cars");
  });
  it("by-section spreads over the document", () => {
    const ids = targetSections(pine, "by-section", 6).map((s) => s.id);
    expect(new Set(ids).size).toBe(6);
  });
});

describe("generateQuiz (the agent)", () => {
  const base = { markdown: HARBOR, rules: harbor, strategy: "by-section" as const, count: 6, timeoutMs: 200 };

  it("uses LLM questions, drops the hallucinated one and records why", async () => {
    const llm = new FakeProvider("fake:good", [harborLlmOutput()]);
    const r = await generateQuiz({ ...base, providers: [llm] });
    expect(r.questions).toHaveLength(6);
    expect(r.questions.every((q) => q.origin === "llm")).toBe(true);
    expect(r.questions.some((q) => q.prompt.includes("pool"))).toBe(false);
    expect(r.rejected.some((x) => x.reason.includes("not found"))).toBe(true);
    expect(r.generators).toEqual(["fake:good"]);
    expect(r.questions.some((q) => q.type === "multiple")).toBe(true);
  });

  it("falls back to the next provider when the first times out", async () => {
    const slow = new FakeProvider("fake:slow", ["hang"]);
    const good = new FakeProvider("fake:good", [harborLlmOutput()]);
    const r = await generateQuiz({ ...base, providers: [slow, good] });
    expect(r.generators).toEqual(["fake:good"]);
    expect(r.rejected[0]!.reason).toMatch(/fake:slow failed: timed out/);
  });

  it.each([
    ["malformed JSON", "{ questions: [oops"],
    ["wrong envelope", JSON.stringify({ items: [] })],
    ["prose", "Sure! Here are your questions: ..."],
    ["provider error", new Error("HTTP 429 rate limited")],
  ])("never crashes on %s: deterministic fallback fills the quiz", async (_label, output) => {
    const r = await generateQuiz({ ...base, providers: [new FakeProvider("fake:bad", [output])] });
    expect(r.questions).toHaveLength(6);
    expect(r.generators).toEqual(["deterministic"]);
  });

  it("works with no LLM configured at all", async () => {
    const r = await generateQuiz({ ...base, markdown: PINE, rules: pine, providers: [] });
    expect(r.questions.length).toBe(6);
  });

  it("tolerates code fences around the JSON", async () => {
    const r = await generateQuiz({ ...base, providers: [new FakeProvider("fake:fenced", ["```json\n" + harborLlmOutput() + "\n```"])] });
    expect(r.generators).toEqual(["fake:fenced"]);
  });

  it("mixes sources when the LLM returns too few valid questions", async () => {
    const partial = JSON.parse(harborLlmOutput());
    partial.questions = partial.questions.slice(0, 2);
    const r = await generateQuiz({ ...base, providers: [new FakeProvider("fake:short", [JSON.stringify(partial)])] });
    expect(r.questions).toHaveLength(6);
    expect(r.generators).toEqual(["fake:short", "deterministic"]);
  });

  it("keeps a valid multiple-answer question when trimming spares, even if the LLM wrote it last", async () => {
    // Seen with the real model: multiple-answer questions are rare, and the spare trimming dropped them.
    const out = JSON.parse(harborLlmOutput());
    const multiIndex = out.questions.findIndex((q: { correct_indices: number[] }) => q.correct_indices.length > 1);
    out.questions.push(
      { section: "x", question: "How much does a lost key card cost?", options: ["$10", "$25", "$50", "Free"], correct_indices: [1], source_quote: "Lost key cards cost **$25** each." },
      ...out.questions.splice(multiIndex, 1),
    );
    const r = await generateQuiz({ ...base, providers: [new FakeProvider("fake", [JSON.stringify(out)])], judge: false });
    expect(r.questions).toHaveLength(6);
    expect(r.questions.filter((q) => q.type === "multiple")).toHaveLength(1);
  });

  it("does not ask the same rule twice when one quote is a fragment of the other's sentence", async () => {
    // Real run: Q2 quoted the whole late check-out sentence, Q3 quoted only its first half.
    const out = JSON.parse(harborLlmOutput());
    out.questions.unshift(
      { section: "x", question: "What is the latest time you can request a late check-out?", options: ["8:00 PM the night before", "6:00 PM on the day of departure", "Midnight on the day of departure", "9:00 PM the night before"], correct_indices: [0], source_quote: "Late check-out costs $40 per hour and must be requested before 8:00 PM the night before." },
      { section: "x", question: "How much does each hour of late check-out cost?", options: ["$40", "$25", "$30", "$50"], correct_indices: [0], source_quote: "Late check-out costs $40 per hour" },
    );
    const r = await generateQuiz({ ...base, providers: [new FakeProvider("fake", [JSON.stringify(out)])], judge: false });
    expect(r.questions.filter((q) => q.sourceQuote.toLowerCase().includes("late check-out"))).toHaveLength(1);
    expect(r.rejected.map((x) => x.reason)).toContain("same rule as another question (overlapping quote)");
  });

  it("does not ask the same rule twice through overlapping quotes", async () => {
    // Real run: Q3 quoted "Glass and cardboard go to the blue bins...", Q4 quoted the sentence before plus that same one.
    const glass = "Glass and cardboard go to the blue bins on level B1, never in the chute.";
    const out = JSON.parse(harborLlmOutput());
    out.questions.unshift(
      { section: "x", question: "Where do glass and cardboard go?", options: ["Floor chute", "Blue bins on level B1", "Hallway cans", "Lobby"], correct_indices: [1], source_quote: glass },
      { section: "x", question: "Which items are prohibited from the floor chute?", options: ["Paper", "Glass", "Cardboard", "Plastic bottles"], correct_indices: [1, 2], source_quote: `Trash goes down the chute on each floor. ${glass}` },
    );
    const r = await generateQuiz({ ...base, providers: [new FakeProvider("fake", [JSON.stringify(out)])], judge: false });
    expect(r.questions.filter((q) => q.sourceQuote.includes("blue bins"))).toHaveLength(1);
    expect(r.rejected.map((x) => x.reason)).toContain("same rule as another question (overlapping quote)");
  });

  it("asks the LLM for exactly 2 multiple-answer questions", () => {
    const [system, user] = buildGenerationPrompt({ rules: harbor, markdown: HARBOR, targets: harbor.sections.slice(0, 6), candidates: 8, avoid: [] });
    expect(system!.content).toMatch(/EXACTLY 2 questions must be multiple-answer/);
    expect(user!.content).toMatch(/exactly 2 of them multiple-answer/);
  });

  it("caps multiple-answer questions at 2 and never uses the same quote twice", async () => {
    const out = JSON.parse(harborLlmOutput());
    const multi = (q: string, quote: string) => ({ question: q, options: ["No smoking on balconies", "Fee is $300", "Vaping allowed", "Smoking in garage"], correct_indices: [0, 1], source_quote: quote, section: "x" });
    const q1 = "Smoking and vaping are not allowed anywhere in the building, including balconies. The cleaning fee for smoking is **$300**.";
    out.questions.unshift(multi("Which are true about smoking (a)?", q1), multi("Which are true about smoking (b)?", q1));
    const r = await generateQuiz({ ...base, providers: [new FakeProvider("fake", [JSON.stringify(out)])] });
    expect(r.questions.filter((q) => q.type === "multiple").length).toBeLessThanOrEqual(2);
    const quotes = r.questions.map((q) => q.sourceQuote.replace(/\*/g, ""));
    expect(new Set(quotes).size).toBe(quotes.length);
    expect(r.rejected.map((x) => x.reason)).toContain("same source quote as another question");
  });

  it("keeps the claimed quote of a rejected candidate for auditing", async () => {
    const r = await generateQuiz({ ...base, providers: [new FakeProvider("fake", [harborLlmOutput()])] });
    expect(r.rejected.find((x) => x.reason.includes("not found"))?.quote).toContain("pool closes");
  });

  it("never repeats a question the guest already answered correctly", async () => {
    const first = await generateQuiz({ ...base, providers: [] });
    const known = first.questions.slice(0, 3);
    const second = await generateQuiz({
      ...base,
      providers: [],
      exclude: { fingerprints: new Set(known.map((q) => q.fingerprint)), quotes: new Set(), prompts: [] },
    });
    const fps = new Set(second.questions.map((q) => q.fingerprint));
    for (const q of known) expect(fps.has(q.fingerprint)).toBe(false);
  });

  it("tells the LLM what to avoid", async () => {
    const llm = new FakeProvider("fake", [harborLlmOutput()]);
    await generateQuiz({ ...base, providers: [llm], exclude: { fingerprints: new Set(), quotes: new Set(), prompts: ["What time does check-in open?"] } });
    expect(llm.calls[0]![1]!.content).toContain("Do NOT ask again");
  });
});
