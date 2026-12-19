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

/**
 * Places named after parking ("behind the parking lot", "by the garage") locate a rule, they do not make it
 * a vehicle rule: "Smoking is allowed only in the marked area behind the parking lot" applies to everyone.
 */
const LOCATION = /\b(behind|by|near|next to|in front of|at|across from|beside|from)\s+the\s+(outdoor\s+)?(parking\s+lot|garage|parking)\b/gi;

/** The sentence decides; the section title only decides for sentences that say nothing either way. */
export function topicOf(sentence: string, sectionTitle: string): Topic {
  const withoutPlaces = sentence.replace(LOCATION, " ");
  if (VEHICLE.test(withoutPlaces)) return "vehicle";
  if (PETS.test(withoutPlaces)) return "pets";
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

/**
 * A truncated download, an error page with headings or the wrong document would look like "most rules were removed"
 * and message every guest. Above this share of removed rules a person has to look first.
 */
export const MAX_REMOVED_SHARE = 0.5;

export function looksSuspicious(oldMarkdown: string, changes: RuleChange[]): { suspicious: boolean; removed: number; total: number } {
  const total = rulesOf(oldMarkdown).length;
  const removed = changes.filter((c) => c.kind === "removed").length;
  return { suspicious: total > 0 && removed / total > MAX_REMOVED_SHARE, removed, total };
}

/** Today's date (YYYY-MM-DD) in the building's time zone: stays start and end on local dates, not UTC ones. */
export function localDate(now: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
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
