import { describe, expect, it } from "vitest";
import { buildApp } from "../src/api/app.js";
import { openDatabase } from "../src/db/database.js";
import { Repository } from "../src/db/repository.js";
import { QuizService } from "../src/service/quizService.js";
import type { MessageSender, OutgoingMessage } from "../src/updates/sender.js";
import { HARBOR, PINE } from "./helpers.js";

const URL_ = "https://rules.test/rules.md";
const OPS = { "x-ops-key": "test-ops-key-123" };

// Rule edits used across the tests.
const PARKING_PRICE = (md: string) => md.replace("**$18 per night**", "**$22 per night**");
const QUIET_HOURS = (md: string) => md.replace("Quiet hours are **10:00 PM to 8:00 AM**", "Quiet hours are **11:00 PM to 8:00 AM**");
const PINE_SMOKING = (md: string) => md.replace("Smoking is allowed only in the marked area behind the parking lot.", "Smoking is not allowed anywhere on the property, including behind the parking lot.");
const PINE_DOG_WEIGHT = (md: string) => md.replace("Dogs up to **15 kg**", "Dogs up to **10 kg**");
/** A third of the document: what a truncated download looks like. */
const TRUNCATED = (md: string) => md.slice(0, Math.floor(md.length * 0.35));

/** A message provider we control: it can fail on purpose and be slow. */
class FakeSender implements MessageSender {
  readonly name = "fake";
  delivered: OutgoingMessage[] = [];
  calls: OutgoingMessage[] = [];
  constructor(public failWhen: (m: OutgoingMessage, call: number) => boolean = () => false, private readonly delayMs = 0) {}
  async send(m: OutgoingMessage): Promise<void> {
    this.calls.push(m);
    if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs));
    if (this.failWhen(m, this.calls.filter((c) => c.idempotencyKey === m.idempotencyKey).length)) throw new Error("SMS provider 503");
    this.delivered.push(m);
  }
}

async function setup(opts: { doc?: string; now?: string; timeZone?: string; sender?: FakeSender } = {}) {
  const state = { published: (opts.doc ?? HARBOR) as string | null, now: new Date(opts.now ?? "2026-12-20T15:00:00Z") };
  const fetchRules = (async () => (state.published === null ? new Response("down", { status: 503 }) : new Response(state.published))) as unknown as typeof fetch;
  const db = openDatabase(":memory:");
  const sender = opts.sender ?? new FakeSender();
  const service = new QuizService(new Repository(db), [], {
    houseRulesUrl: URL_, sourceTimeoutMs: 1000, sourceMaxBytes: 200_000, llmTimeoutMs: 200,
    defaultStrategy: "by-section", questionCount: 6, passThresholdPercent: 75, maxAttempts: 3,
    timeZone: opts.timeZone ?? "UTC", now: () => state.now, sender,
  }, fetchRules);
  const app = await buildApp(service, { opsApiKey: OPS["x-ops-key"] });
  const call = async (method: "GET" | "PUT" | "POST", url: string, payload?: object) => {
    const res = await app.inject({ method, url, headers: OPS, ...(payload ? { payload } : {}) });
    return { status: res.statusCode, body: res.json() as any };
  };
  const reserve = (ref: string, stay: { checkIn?: string; checkOut?: string; hasVehicle?: boolean; hasPet?: boolean; cancelled?: boolean } = {}) =>
    call("PUT", `/ops/reservations/${ref}`, { checkIn: "2026-12-19", checkOut: "2026-12-24", ...stay });
  const check = async () => (await call("POST", "/ops/rules/check")).body as Check;
  const dispatch = async () => (await call("POST", "/ops/notifications/dispatch")).body as Dispatch;
  /** Reservation + pre-arrival message queued AND delivered. */
  const welcomed = async (ref: string, stay: Parameters<typeof reserve>[1] = {}) => {
    await reserve(ref, stay);
    expect((await call("POST", `/ops/reservations/${ref}/pre-arrival`)).status).toBe(201);
    await dispatch();
  };
  const outbox = async (ref: string) => (await call("GET", `/ops/notifications?bookingRef=${ref}`)).body as Notification[];
  const count = (where: string) => (db.prepare(`SELECT COUNT(*) AS n FROM notifications WHERE ${where}`).get() as { n: number }).n;
  return { db, state, sender, call, reserve, check, dispatch, welcomed, outbox, count };
}

type Check = { checked: boolean; reason?: string; notified: { bookingRef: string; changes: { kind: string; text: string; topic: string }[] }[]; skipped: { bookingRef: string; reason: string }[] };
type Dispatch = { sent: number[]; failed: number[]; dead: number[]; waiting: number[]; cancelled: number[] };
type Notification = { id: number; kind: string; status: string; attempts: number; lastError: string | null; body: string };
const refs = (c: Check) => c.notified.map((n) => n.bookingRef).sort();
const reason = (c: Check, ref: string) => c.skipped.find((s) => s.bookingRef === ref)?.reason;

// ---------------------------------------------------------------------------------------------
describe("who gets an update", () => {
  it("a parking change reaches only guests with a car whose stay has not ended", async () => {
    const t = await setup();
    await t.welcomed("NO-CAR");
    await t.welcomed("CAR", { hasVehicle: true });
    await t.welcomed("CAR-LEFT", { checkIn: "2026-12-10", checkOut: "2026-12-14", hasVehicle: true });
    await t.reserve("CAR-NO-WELCOME", { hasVehicle: true }); // never got the pre-arrival message
    t.state.published = PARKING_PRICE(HARBOR);
    const c = await t.check();
    expect(refs(c)).toEqual(["CAR"]);
    expect(reason(c, "NO-CAR")).toMatch(/none affects this stay/);
    expect(reason(c, "CAR-LEFT")).toBe("stay already ended");
    expect(c.skipped.some((s) => s.bookingRef === "CAR-NO-WELCOME")).toBe(false); // their first message will carry the new rules
  });

  it("a pre-arrival message that is queued but not delivered does not count as 'already got it'", async () => {
    const t = await setup({ sender: new FakeSender(() => true) }); // the provider is down
    await t.reserve("CAR", { hasVehicle: true });
    await t.call("POST", "/ops/reservations/CAR/pre-arrival");
    await t.dispatch();
    t.state.published = PARKING_PRICE(HARBOR);
    const c = await t.check();
    expect(c.notified).toEqual([]);
    expect(c.skipped).toEqual([]);
    expect(t.count("kind = 'rules_update'")).toBe(0); // no update can overtake the welcome message
  });

  it("cancelled reservations get nothing, and a message queued before the cancellation is never sent", async () => {
    const t = await setup();
    await t.welcomed("CAR", { hasVehicle: true });
    await t.welcomed("CAR-2", { hasVehicle: true });
    t.state.published = PARKING_PRICE(HARBOR);
    await t.reserve("CAR", { hasVehicle: true, cancelled: true });
    const c = await t.check();
    expect(reason(c, "CAR")).toBe("reservation cancelled");
    expect(refs(c)).toEqual(["CAR-2"]);
    await t.reserve("CAR-2", { hasVehicle: true, cancelled: true }); // cancelled after the update was queued
    const d = await t.dispatch();
    expect(d.cancelled).toHaveLength(1);
    expect((await t.outbox("CAR-2")).map((n) => n.status)).toEqual(["sent", "cancelled"]);
    expect((await t.call("POST", "/ops/reservations/CAR/pre-arrival")).status).toBe(409);
  });

  it("the check-out day still counts as part of the stay; the day after does not", async () => {
    const t = await setup({ now: "2026-12-20T15:00:00Z" });
    await t.welcomed("LEAVES-TODAY", { checkIn: "2026-12-15", checkOut: "2026-12-20" });
    await t.welcomed("LEFT-YESTERDAY", { checkIn: "2026-12-15", checkOut: "2026-12-19" });
    t.state.published = QUIET_HOURS(HARBOR);
    const c = await t.check();
    expect(refs(c)).toEqual(["LEAVES-TODAY"]);
    expect(reason(c, "LEFT-YESTERDAY")).toBe("stay already ended");
  });

  it("stay dates are the building's local dates: at 9 PM in Bogota (2 AM UTC next day) a guest checking out today is still in", async () => {
    for (const [timeZone, expected] of [["America/Bogota", ["CHECKS-OUT-20TH"]], ["UTC", []]] as const) {
      const t = await setup({ now: "2026-12-21T02:00:00Z", timeZone });
      await t.welcomed("CHECKS-OUT-20TH", { checkIn: "2026-12-17", checkOut: "2026-12-20" });
      t.state.published = QUIET_HOURS(HARBOR);
      expect(refs(await t.check())).toEqual(expected);
    }
  });

  it("a guest who adds a car later gets the parking change that did not apply before", async () => {
    const t = await setup();
    await t.welcomed("GUEST");
    t.state.published = PARKING_PRICE(HARBOR);
    expect(refs(await t.check())).toEqual([]);
    await t.reserve("GUEST", { hasVehicle: true }); // Guesty webhook: vehicle added
    const c = await t.check(); // same rules, new stay profile
    expect(refs(c)).toEqual(["GUEST"]);
    expect(c.notified[0]!.changes.map((x) => x.text).join(" ")).toContain("$22 per night");
  });

  it("a rule located 'behind the parking lot' is not a vehicle rule: guests without a car get the smoking change", async () => {
    const t = await setup({ doc: PINE });
    await t.welcomed("NO-CAR");
    t.state.published = PINE_SMOKING(PINE);
    const c = await t.check();
    expect(refs(c)).toEqual(["NO-CAR"]);
    expect(c.notified[0]!.changes.every((x) => x.topic === "general")).toBe(true);
  });

  it("a pet rule reaches only guests with a pet", async () => {
    const t = await setup({ doc: PINE });
    await t.welcomed("DOG", { hasPet: true });
    await t.welcomed("NO-PET");
    t.state.published = PINE_DOG_WEIGHT(PINE);
    const c = await t.check();
    expect(refs(c)).toEqual(["DOG"]);
    expect(reason(c, "NO-PET")).toMatch(/none affects this stay/);
  });

  it("formatting-only edits notify nobody", async () => {
    const t = await setup();
    await t.welcomed("GUEST", { hasVehicle: true, hasPet: true });
    t.state.published = HARBOR.replace(/\*\*/g, "").replace(/^- /gm, "* ");
    const c = await t.check();
    expect(c.notified).toEqual([]);
    expect(reason(c, "GUEST")).toBe("no rule changed (wording or formatting only)");
  });
});

// ---------------------------------------------------------------------------------------------
describe("no duplicate messages", () => {
  it("running the weekly check twice queues one update", async () => {
    const t = await setup();
    await t.welcomed("CAR", { hasVehicle: true });
    t.state.published = PARKING_PRICE(HARBOR);
    await t.check();
    const again = await t.check();
    expect(again.notified).toEqual([]);
    expect(reason(again, "CAR")).toBe("already has the current rules");
    expect(t.count("kind = 'rules_update'")).toBe(1);
  });

  it("two weekly checks running at the same time queue one update per guest", async () => {
    const t = await setup();
    await t.welcomed("CAR", { hasVehicle: true });
    await t.welcomed("NO-CAR");
    t.state.published = QUIET_HOURS(HARBOR);
    const [a, b] = await Promise.all([t.check(), t.check()]);
    expect([...refs(a), ...refs(b)].sort()).toEqual(["CAR", "NO-CAR"]);
    expect(t.count("kind = 'rules_update'")).toBe(2);
  });

  it("two clicks on 'send pre-arrival' at the same time queue one message", async () => {
    const t = await setup();
    await t.reserve("GUEST");
    const [a, b] = await Promise.all([t.call("POST", "/ops/reservations/GUEST/pre-arrival"), t.call("POST", "/ops/reservations/GUEST/pre-arrival")]);
    expect([a.status, b.status].sort()).toEqual([200, 201]);
    expect(t.count("kind = 'pre_arrival'")).toBe(1);
  });

  it("rules that go A -> B -> A -> B produce every update (a version seen before is not swallowed)", async () => {
    const t = await setup();
    await t.welcomed("GUEST");
    for (const doc of [QUIET_HOURS(HARBOR), HARBOR, QUIET_HOURS(HARBOR)]) {
      t.state.published = doc;
      expect(refs(await t.check())).toEqual(["GUEST"]);
      await t.dispatch();
    }
    expect((await t.outbox("GUEST")).map((n) => `${n.kind}:${n.status}`)).toEqual(["pre_arrival:sent", "rules_update:sent", "rules_update:sent", "rules_update:sent"]);
  });

  it("diffs against what each guest was told: an ignored change is not lost, a delivered one is not repeated", async () => {
    const t = await setup();
    await t.welcomed("NO-CAR");
    await t.welcomed("CAR", { hasVehicle: true });
    t.state.published = PARKING_PRICE(HARBOR); // week 1: only CAR is told
    await t.check();
    await t.dispatch();
    t.state.published = QUIET_HOURS(PARKING_PRICE(HARBOR)); // week 2: quiet hours change for everyone
    const c = await t.check();
    const text = new Map(c.notified.map((n) => [n.bookingRef, n.changes.map((x) => x.text).join(" | ")]));
    expect(refs(c)).toEqual(["CAR", "NO-CAR"]);
    expect(text.get("NO-CAR")).toContain("11:00 PM");
    expect(text.get("NO-CAR")).not.toContain("$22"); // still not their business
    expect(text.get("CAR")).not.toContain("$22"); // already told in week 1
  });

  it("a rule changed and changed back between two weekly checks notifies nobody", async () => {
    const t = await setup();
    await t.welcomed("GUEST");
    t.state.published = QUIET_HOURS(HARBOR); // never checked while it was live
    t.state.published = HARBOR;
    expect(reason(await t.check(), "GUEST")).toBe("already has the current rules");
  });
});

// ---------------------------------------------------------------------------------------------
describe("broken or missing rules", () => {
  it("when the rules URL is down nobody is notified, and the next run catches up", async () => {
    const t = await setup();
    await t.welcomed("CAR", { hasVehicle: true });
    t.state.published = null;
    const down = await t.check();
    expect(down.checked).toBe(false);
    expect(t.count("kind = 'rules_update'")).toBe(0);
    t.state.published = PARKING_PRICE(HARBOR);
    expect(refs(await t.check())).toEqual(["CAR"]);
  });

  it("when the URL is down, the last known copy is not used to message guests", async () => {
    const t = await setup();
    await t.welcomed("CAR", { hasVehicle: true }); // told v0
    t.state.published = PARKING_PRICE(HARBOR);
    expect((await t.call("POST", "/ops/quizzes")).status).toBe(201); // v1 becomes the "last known" copy
    t.state.published = null; // URL down: v1 may already be outdated (reverted, fixed...)
    const c = await t.check();
    expect(c.checked).toBe(false);
    expect(t.count("kind = 'rules_update'")).toBe(0);
  });

  it("a truncated or wrong document (most rules gone) notifies nobody and asks a person to look", async () => {
    const t = await setup();
    await t.welcomed("GUEST", { hasVehicle: true, hasPet: true });
    t.state.published = TRUNCATED(HARBOR);
    const c = await t.check();
    expect(c.checked).toBe(false);
    expect(c.reason).toMatch(/rules disappeared/);
    expect(t.count("kind = 'rules_update'")).toBe(0);
  });
});

// ---------------------------------------------------------------------------------------------
describe("sending errors", () => {
  it("a failed send is retried with the same idempotency key and delivered once", async () => {
    const sender = new FakeSender((m, call) => m.body.includes("changed") && call === 1);
    const t = await setup({ sender });
    await t.welcomed("CAR", { hasVehicle: true });
    t.state.published = PARKING_PRICE(HARBOR);
    await t.check();
    expect((await t.dispatch()).failed).toHaveLength(1);
    expect((await t.dispatch()).sent).toHaveLength(1);
    const update = (await t.outbox("CAR"))[1]!;
    expect(update).toMatchObject({ status: "sent", attempts: 2, lastError: null });
    const keys = sender.calls.filter((c) => c.body.includes("changed")).map((c) => c.idempotencyKey);
    expect(keys).toEqual([`notification-${update.id}`, `notification-${update.id}`]);
    expect(sender.delivered.filter((c) => c.body.includes("changed"))).toHaveLength(1);
  });

  it("after 3 failed attempts the message is dead (for a person), and the next weekly check re-sends the change", async () => {
    const sender = new FakeSender((m) => m.body.includes("changed"));
    const t = await setup({ sender });
    await t.welcomed("CAR", { hasVehicle: true });
    t.state.published = PARKING_PRICE(HARBOR);
    await t.check();
    await t.dispatch();
    await t.dispatch();
    expect((await t.dispatch()).dead).toHaveLength(1);
    expect((await t.dispatch()).sent).toEqual([]); // dead messages are not retried forever
    const dead = (await t.outbox("CAR"))[1]!;
    expect(dead).toMatchObject({ status: "dead", attempts: 3, lastError: "SMS provider 503" });

    sender.failWhen = () => false; // provider back
    const c = await t.check(); // the dead message never reached the guest: diff again from the welcome message
    expect(refs(c)).toEqual(["CAR"]);
    expect(c.notified[0]!.changes.map((x) => x.text).join(" ")).toContain("$22");
    await t.dispatch();
    expect((await t.outbox("CAR")).map((n) => n.status)).toEqual(["sent", "dead", "sent"]);
  });

  it("each guest's messages go out in order: an update waits while the previous one keeps failing", async () => {
    const sender = new FakeSender((m, call) => m.body.includes("$22") && call <= 2); // update 1 fails twice
    const t = await setup({ sender });
    await t.welcomed("CAR", { hasVehicle: true });
    t.state.published = PARKING_PRICE(HARBOR);
    await t.check(); // update 1 (parking)
    expect((await t.dispatch()).failed).toHaveLength(1);
    t.state.published = QUIET_HOURS(PARKING_PRICE(HARBOR));
    await t.check(); // update 2 (quiet hours), queued while update 1 is still failing
    const second = await t.dispatch(); // update 1 fails again: update 2 must not overtake it
    expect(second.failed).toHaveLength(1);
    expect(second.waiting).toHaveLength(1);
    expect(sender.delivered.filter((m) => m.body.includes("changed"))).toEqual([]);
    await t.dispatch(); // update 1 goes through, then update 2
    const updates = sender.delivered.filter((m) => m.body.includes("changed")).map((m) => (m.body.includes("$22") ? "parking" : "quiet"));
    expect(updates).toEqual(["parking", "quiet"]);
  });

  it("two dispatchers running at the same time send each message once", async () => {
    const sender = new FakeSender(() => false, 30);
    const t = await setup({ sender });
    await t.reserve("A");
    await t.reserve("B");
    await t.call("POST", "/ops/reservations/A/pre-arrival");
    await t.call("POST", "/ops/reservations/B/pre-arrival");
    await Promise.all([t.dispatch(), t.dispatch(), t.dispatch()]);
    expect(sender.calls.map((m) => m.bookingRef).sort()).toEqual(["A", "B"]);
  });

  it("a delivered message cannot be changed, re-opened or deleted", async () => {
    const t = await setup();
    await t.welcomed("GUEST");
    expect(() => t.db.prepare("UPDATE notifications SET body = 'x'").run()).toThrow(/immutable/);
    expect(() => t.db.prepare("UPDATE notifications SET status = 'queued'").run()).toThrow(/final/);
    expect(() => t.db.prepare("DELETE FROM notifications").run()).toThrow(/never deleted/);
  });

  it("input errors: unknown booking, check-out before check-in, invalid date, bad time zone", async () => {
    const t = await setup();
    expect((await t.call("POST", "/ops/reservations/UNKNOWN/pre-arrival")).status).toBe(404);
    expect((await t.reserve("BAD", { checkIn: "2026-12-10", checkOut: "2026-12-01" })).status).toBe(400);
    expect((await t.reserve("BAD", { checkIn: "2026-13-40" })).status).toBe(400);
    const { loadEnv } = await import("../src/config/env.js");
    expect(() => loadEnv({ HOUSE_RULES_URL: URL_, OPS_API_KEY: "front-desk-key", BUILDING_TIMEZONE: "Mars/Olympus" })).toThrow(/BUILDING_TIMEZONE/);
  });
});

// ---------------------------------------------------------------------------------------------
describe("local rules file for demos", () => {
  it("HOUSE_RULES_URL may be a file:// URL, read fresh on every check", async () => {
    const { mkdtempSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { pathToFileURL } = await import("node:url");
    const { fetchSource } = await import("../src/source/fetchSource.js");
    const { loadEnv } = await import("../src/config/env.js");
    const file = join(mkdtempSync(join(tmpdir(), "rules-")), "harbor.md");
    const url = pathToFileURL(file).href;
    writeFileSync(file, HARBOR);
    const v1 = await fetchSource(url, { timeoutMs: 1000, maxBytes: 200_000 });
    writeFileSync(file, PARKING_PRICE(HARBOR));
    const v2 = await fetchSource(url, { timeoutMs: 1000, maxBytes: 200_000 });
    expect(v1.contentHash).not.toBe(v2.contentHash);
    expect(loadEnv({ HOUSE_RULES_URL: url, OPS_API_KEY: "front-desk-key" }).HOUSE_RULES_URL).toBe(url);
  });
});
