import { describe, expect, it } from "vitest";
import { normalize, parseRules } from "../src/source/markdown.js";
import { HARBOR, PINE } from "./helpers.js";

describe("parseRules works on both buildings without code changes", () => {
  it("Harbor Lofts (bullet lists)", () => {
    const r = parseRules(HARBOR);
    expect(r.title).toBe("Harbor Lofts — House Rules");
    expect(r.sections.map((s) => s.id)).toEqual([
      "introduction", "check-in-and-check-out", "guests-and-visitors", "noise", "parking", "smoking-and-pets",
      "deposits-and-damages", "trash-and-recycling", "amenities", "emergencies",
    ]);
    expect(r.sections.find((s) => s.id === "parking")!.sentences.length).toBeGreaterThanOrEqual(4);
  });

  it("Pine Court (wrapped prose)", () => {
    const r = parseRules(PINE);
    expect(r.title).toBe("Pine Court Residences — Guest Guide and Rules");
    expect(r.sections.map((s) => s.id)).toContain("cars");
    expect(r.sections.map((s) => s.id)).toContain("money");
    const arrival = r.sections.find((s) => s.id === "arrival")!;
    expect(arrival.text).not.toContain("\n");
    expect(arrival.text).not.toContain("**");
  });
});

describe("normalize makes quotes match across line wraps and markdown", () => {
  it("a quote that spans a hard line break in Pine Court is found", () => {
    const r = parseRules(PINE);
    const quote = "A missing key costs $60 and forces a lock change.";
    expect(r.normalizedText).toContain(normalize(quote));
  });
  it("a quote that spans a wrapped bullet in Harbor Lofts is found", () => {
    const r = parseRules(HARBOR);
    expect(r.normalizedText).toContain(normalize("Late check-out costs $40 per hour and must be requested before 8:00 PM the night before."));
  });
  it("smart quotes and dashes are unified", () => {
    expect(normalize("owner’s — “x”")).toBe(normalize("owner's - \"x\""));
  });
});
