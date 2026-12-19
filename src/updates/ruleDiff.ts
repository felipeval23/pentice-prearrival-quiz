import { normalize, parseRules } from "../source/markdown.js";

/**
 * Weekly rules updates (change-1). Deterministic on purpose: deciding whether a guest must be
 * told about a change cannot depend on an LLM, and it has to be cheap enough to run for every
 * reservation of every building each week.
 *
 * A "rule" is one sentence of the house rules. Two versions are compared sentence by sentence
 * after normalization, so re-wrapping lines, bold markers, bullets or moving a rule to another
 * section are not changes; any change of words or numbers is.
 */

/** What a rule is about, as far as "does it affect this reservation" goes. */
export type Topic = "vehicle" | "pets" | "general";

export interface RuleChange {
  kind: "added" | "removed";
  /** The sentence as written in the rules (added: new version; removed: old version). */
  text: string;
  section: string;
  topic: Topic;
}

/** What a reservation brings that makes some rules apply or not (from the PMS, e.g. Guesty). */
export interface StayProfile {
  hasVehicle: boolean;
  hasPet: boolean;
}

const VEHICLE = /\b(park|parking|parked|car|cars|vehicles?|garage|towed|towing|trailers?|campers?)\b/i;
const PETS = /\b(pets?|dogs?|cats?|animals?|leash)\b/i;

/** The sentence decides; the section title only decides for sentences that say nothing either way. */
export function topicOf(sentence: string, sectionTitle: string): Topic {
  if (VEHICLE.test(sentence)) return "vehicle";
  if (PETS.test(sentence)) return "pets";
  // "Cars" or "Pets" sections, but not mixed ones like "Smoking and pets".
  if (!/\band\b/i.test(sectionTitle)) {
    if (VEHICLE.test(sectionTitle)) return "vehicle";
    if (PETS.test(sectionTitle)) return "pets";
  }
  return "general";
}

interface Rule {
  key: string;
  text: string;
  section: string;
}

function rulesOf(markdown: string): Rule[] {
  // The text before the first "##" (welcome paragraph) describes the building; it is not a rule.
  return parseRules(markdown)
    .sections.filter((s) => s.title !== "Introduction")
    .flatMap((s) => s.sentences.map((text) => ({ key: normalize(text).replace(/[.;:]+$/, ""), text, section: s.title })));
}

export function diffRules(oldMarkdown: string, newMarkdown: string): RuleChange[] {
  const before = rulesOf(oldMarkdown);
  const after = rulesOf(newMarkdown);
  const beforeKeys = new Set(before.map((r) => r.key));
  const afterKeys = new Set(after.map((r) => r.key));
  const change = (kind: RuleChange["kind"]) => (r: Rule): RuleChange => ({ kind, text: r.text, section: r.section, topic: topicOf(r.text, r.section) });
  return [...after.filter((r) => !beforeKeys.has(r.key)).map(change("added")), ...before.filter((r) => !afterKeys.has(r.key)).map(change("removed"))];
}

export function affectsStay(change: RuleChange, stay: StayProfile): boolean {
  if (change.topic === "vehicle") return stay.hasVehicle;
  if (change.topic === "pets") return stay.hasPet;
  return true;
}

export function updateMessage(building: string, changes: RuleChange[]): string {
  const lines = changes.map((c) => (c.kind === "added" ? `- Now: ${c.text}` : `- No longer applies: ${c.text}`));
  return [`The house rules changed since your pre-arrival message (${building}). What changes for your stay:`, ...lines].join("\n");
}

export function preArrivalMessage(building: string, bookingRef: string): string {
  return `Welcome to ${building}! Before you arrive, please read the house rules and take the 5-minute quiz with your booking reference ${bookingRef}.`;
}
