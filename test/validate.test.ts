import { describe, expect, it } from "vitest";
import { parseRules } from "../src/source/markdown.js";
import { validateCandidate } from "../src/quiz/validate.js";
import { candidate, HARBOR, PINE } from "./helpers.js";

const harbor = parseRules(HARBOR);
const pine = parseRules(PINE);

describe("validateCandidate", () => {
  it("accepts a grounded single-answer question and derives section and risk from the quote", () => {
    const r = validateCandidate(candidate("How much is the security deposit?", ["$100", "$250", "$300", "$500"], [1], "A **$250 security deposit** is held on your card at check-in"), harbor);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.question.sectionId).toBe("deposits-and-damages");
    expect(r.question.risk).toBe("high");
    expect(r.question.type).toBe("single");
  });

  it("accepts a multiple-answer question", () => {
    const r = validateCandidate(
      candidate("Which are true about the pool?", ["Closed on Mondays", "Open until 10 PM", "No glass near the pool", "Towels provided at the pool"], [0, 2], "No glass near the pool. Towels are in the unit; pool towels are not provided. The pool is closed on Mondays for cleaning."),
      pine,
    );
    expect(r.ok && r.question.type).toBe("multiple");
  });

  it("rejects a question about a rule the building does not have (Pine Court holds no deposit)", () => {
    const r = validateCandidate(candidate("How much is the security deposit?", ["$100", "$250", "$300", "$500"], [1], "A $250 security deposit is held on your card at check-in"), pine);
    expect(r).toMatchObject({ ok: false, reason: expect.stringContaining("not found") });
  });

  it("rejects a real quote used to support a wrong answer", () => {
    const r = validateCandidate(candidate("When is check-out?", ["10:00 AM", "11:00 AM", "Noon", "9:00 AM"], [1], "Check-out is at **10:00 AM**."), pine);
    expect(r).toMatchObject({ ok: false, reason: expect.stringContaining("not in quote") });
  });

  it.each([
    ["3 options", candidate("What time is check-in?", ["1", "2", "3"], [0], "Check-in is from **3:00 PM**.")],
    ["duplicate options", candidate("What time is check-in?", ["3:00 PM", "3:00 pm", "4:00 PM", "5:00 PM"], [0], "Check-in is from **3:00 PM**.")],
    ["index out of range", candidate("What time is check-in?", ["3:00 PM", "2:00 PM", "4:00 PM", "5:00 PM"], [4], "Check-in is from **3:00 PM**.")],
    ["no correct answer", candidate("What time is check-in?", ["3:00 PM", "2:00 PM", "4:00 PM", "5:00 PM"], [], "Check-in is from **3:00 PM**.")],
    ["all four correct", candidate("What time is check-in?", ["3:00 PM", "2:00 PM", "4:00 PM", "5:00 PM"], [0, 1, 2, 3], "Check-in is from **3:00 PM**.")],
    ["all of the above", candidate("What time is check-in?", ["3:00 PM", "2:00 PM", "4:00 PM", "All of the above"], [0], "Check-in is from **3:00 PM**.")],
    ["tiny quote", candidate("What time is check-in?", ["3:00 PM", "2:00 PM", "4:00 PM", "5:00 PM"], [0], "3:00 PM")],
    ["wrong types", { question: 42, options: "a,b,c,d" }],
    ["null", null],
  ])("rejects %s", (_label, raw) => {
    expect(validateCandidate(raw, pine).ok).toBe(false);
  });
});
