import { describe, expect, it } from "vitest";
import { affectsStay, diffRules, localDate, looksSuspicious, topicOf } from "../src/updates/ruleDiff.js";
import { parseRules } from "../src/source/markdown.js";
import { HARBOR, PINE } from "./helpers.js";

/** Harbor Lofts with only formatting changed: no bold, "*" bullets, every line re-wrapped. */
function reformatted(md: string): string {
  return md
    .replace(/\*\*/g, "")
    .replace(/^- /gm, "* ")
    .replace(/\n {2}/g, " ")
    .replace(/, /g, ",\n  ");
}

describe("diffRules", () => {
  it("finds no change between identical versions", () => {
    expect(diffRules(HARBOR, HARBOR)).toEqual([]);
  });

  it("ignores formatting: bold, bullet style, line wrapping", () => {
    expect(diffRules(HARBOR, reformatted(HARBOR))).toEqual([]);
  });

  it("ignores a rule moved to another section with the same words", () => {
    const moved = HARBOR.replace("- Lost key cards cost **$25** each.\n", "").replace("## Amenities\n", "## Amenities\n\n- Lost key cards cost **$25** each.\n");
    expect(diffRules(HARBOR, moved)).toEqual([]);
  });

  it("reports a changed number as the new rule and the old one", () => {
    const changes = diffRules(HARBOR, HARBOR.replace("**$18 per night**", "**$22 per night**"));
    expect(changes.map((c) => [c.kind, c.topic])).toEqual([["added", "vehicle"], ["removed", "vehicle"]]);
    expect(changes[0]!.text).toContain("$22 per night");
    expect(changes[1]!.text).toContain("$18 per night");
  });

  it("reports added and removed rules with their section", () => {
    const changes = diffRules(HARBOR, HARBOR.replace("- Lost key cards cost **$25** each.", "- Lost key cards cost **$25** each.\n- Bikes must stay in the bike room."));
    expect(changes).toEqual([{ kind: "added", text: "Bikes must stay in the bike room.", section: "Deposits and damages", topic: "general" }]);
  });

  it("does not treat the welcome paragraph as a rule", () => {
    expect(diffRules(HARBOR, HARBOR.replace("a 24-unit building", "a 26-unit building"))).toEqual([]);
  });

  it("works on the prose building too", () => {
    const changes = diffRules(PINE, PINE.replace("Dogs up to **15 kg**", "Dogs up to **10 kg**"));
    expect(changes.map((c) => [c.kind, c.topic])).toEqual([["added", "pets"], ["removed", "pets"]]);
  });
});

describe("which changes affect a stay", () => {
  it("classifies by the sentence first, then by a single-topic section title", () => {
    expect(topicOf("A car parked in the garage without a booking is towed at the owner's expense.", "Parking")).toBe("vehicle");
    expect(topicOf("Cats and other animals are not allowed.", "Pets")).toBe("pets");
    expect(topicOf("The cleaning fee for smoking is $300.", "Smoking and pets")).toBe("general");
    expect(topicOf("A second one costs $12 per night and needs a permit.", "Cars")).toBe("vehicle");
    expect(topicOf("Quiet hours are 9:00 PM to 7:00 AM.", "Quiet")).toBe("general");
  });

  it("vehicle rules only for guests with a vehicle, pet rules only for guests with a pet, the rest for everyone", () => {
    const none = { hasVehicle: false, hasPet: false };
    const both = { hasVehicle: true, hasPet: true };
    const change = (topic: "vehicle" | "pets" | "general") => ({ kind: "added" as const, text: "x", section: "s", topic });
    expect(affectsStay(change("vehicle"), none)).toBe(false);
    expect(affectsStay(change("pets"), none)).toBe(false);
    expect(affectsStay(change("general"), none)).toBe(true);
    expect(affectsStay(change("vehicle"), both)).toBe(true);
    expect(affectsStay(change("pets"), both)).toBe(true);
  });
});

describe("classification of the real rules (a guest without a car or pet must not miss these)", () => {
  const nonGeneral = (md: string) =>
    parseRules(md).sections.filter((x) => x.title !== "Introduction").flatMap((x) => x.sentences.map((t) => [topicOf(t, x.title), t] as const)).filter(([topic]) => topic !== "general");

  it("Pine Court: only the Cars and Pets rules are vehicle or pet rules; smoking and waste 'by the parking lot' are for everyone", () => {
    const found = nonGeneral(PINE);
    expect(found.filter(([t]) => t === "vehicle").map(([, s]) => s.slice(0, 30))).toEqual([
      "Each unit includes one free pa", "A second car costs $12 per nig", "Do not park in a resident's nu", "There is no garage, so height ",
    ]);
    expect(found.filter(([t]) => t === "pets")).toHaveLength(2);
    expect(found.some(([, s]) => /smoking|bags/i.test(s))).toBe(false);
  });

  it("Harbor Lofts: the five Parking rules and the pets rule", () => {
    const found = nonGeneral(HARBOR);
    expect(found.filter(([t]) => t === "vehicle")).toHaveLength(5);
    expect(found.filter(([t]) => t === "pets").map(([, s]) => s)).toEqual(["Pets are not allowed, except registered service animals with documentation sent before arrival."]);
  });
});

describe("guards", () => {
  it("flags a diff where more than half of the rules disappeared", () => {
    const truncated = HARBOR.slice(0, Math.floor(HARBOR.length * 0.35));
    expect(looksSuspicious(HARBOR, diffRules(HARBOR, truncated)).suspicious).toBe(true);
    expect(looksSuspicious(HARBOR, diffRules(HARBOR, HARBOR.replace("$18", "$22"))).suspicious).toBe(false);
  });

  it("computes the building's local date", () => {
    expect(localDate(new Date("2026-12-21T02:00:00Z"), "America/Bogota")).toBe("2026-12-20");
    expect(localDate(new Date("2026-12-21T02:00:00Z"), "UTC")).toBe("2026-12-21");
  });
});
