import { describe, expect, it } from "vitest";
import { affectsStay, diffRules, topicOf } from "../src/updates/ruleDiff.js";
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
