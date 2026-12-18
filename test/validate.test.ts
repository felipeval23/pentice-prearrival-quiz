import { describe, expect, it } from "vitest";
import { parseRules } from "../src/source/markdown.js";
import { validateCandidate } from "../src/quiz/validate.js";
import { candidate, HARBOR, PINE } from "./helpers.js";

const harbor = parseRules(HARBOR);
const pine = parseRules(PINE);

describe("validateCandidate", () => {
  it("removes a 'select all that apply' hint from a question with one correct option", () => {
    // Real run: "Which of these statements about the gym are true? (select all that apply)" with one correct option.
    const r = validateCandidate(
      candidate("Which of these statements about the gym are true? (select all that apply)", ["Open from 6:00 AM to 11:00 PM", "Requires a separate gym key", "Located on the second floor", "Closed on weekends"], [0], "The gym on the ground floor is open **6:00 AM to 11:00 PM** with your door code."),
      harbor,
    );
    expect(r.ok && r.question.prompt).toBe("Which of these statements about the gym are true?");
    expect(r.ok && r.question.type).toBe("single");
  });

  it("accepts a grounded single-answer question and derives section and risk from the quote", () => {
    const r = validateCandidate(candidate("How much is the security deposit?", ["$100", "$250", "$300", "$500"], [1], "A **$250 security deposit** is held on your card at check-in"), harbor);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.question.sectionId).toBe("deposits-and-damages");
    expect(r.question.risk).toBe("high");
    expect(r.question.type).toBe("single");
    expect(r.question.sourceQuote).toBe("A $250 security deposit is held on your card at check-in");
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

  it.each(["10 PM to 8 AM", "10:00 p.m. to 8:00 a.m.", "10pm to 8am"])("treats time format %s as the same fact (real model output)", (opt) => {
    const r = validateCandidate(candidate("When are quiet hours?", [opt, "11 PM to 7 AM", "9 PM to 6 AM", "Midnight to 9 AM"], [0], "Quiet hours are **10:00 PM to 8:00 AM** every day."), harbor);
    expect(r.ok).toBe(true);
  });

  it("still rejects a wrong time written in another format", () => {
    const r = validateCandidate(candidate("When are quiet hours?", ["11 PM to 8 AM", "10 PM to 7 AM", "9 PM to 6 AM", "Midnight to 9 AM"], [0], "Quiet hours are **10:00 PM to 8:00 AM** every day."), harbor);
    expect(r.ok).toBe(false);
  });

  it("treats number words and digits as the same fact", () => {
    const r = validateCandidate(candidate("When does the door code arrive?", ["2 hours before check-in", "At check-in", "The day before", "1 hour before check-in"], [0], "Your door code arrives by SMS **two hours before check-in**."), harbor);
    expect(r.ok).toBe(true);
  });

  // Both cases below come from real gpt-oss-120b output during development.
  it("rejects a question whose 'wrong' options are true facts of the rules", () => {
    const r = validateCandidate(
      candidate("When can you request a late checkout and what does it cost?", ["Late checkout costs $50 on Fridays", "Late checkout is available every day", "Missing key fee is $60", "Damage photos are sent within 48 hours"], [0],
        "Late check-out is not available Sunday to Thursday. On Friday and Saturday it can be booked until **1:00 PM** for **$50**, subject to the next arrival."),
      pine,
    );
    expect(r).toMatchObject({ ok: false, reason: expect.stringContaining("stated as true") });
  });

  it("accepts a quote made of true sentences from different paragraphs", () => {
    const r = validateCandidate(candidate("What are check-in and check-out times?", ["3:00 PM and 10:00 AM", "4:00 PM and 11:00 AM", "2:00 PM and noon", "5:00 PM and 9:00 AM"], [0], "Check-in is from **3:00 PM**. Check-out is at **10:00 AM**."), pine);
    expect(r.ok).toBe(true);
  });

  it("still rejects a composite quote when one sentence is invented", () => {
    const r = validateCandidate(candidate("What are check-in and check-out times?", ["3:00 PM and 10:00 AM", "4:00 PM and 11:00 AM", "2:00 PM and noon", "5:00 PM and 9:00 AM"], [0], "Check-in is from **3:00 PM**. Check-out is at 10:00 AM sharp, no exceptions."), pine);
    expect(r.ok).toBe(false);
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
