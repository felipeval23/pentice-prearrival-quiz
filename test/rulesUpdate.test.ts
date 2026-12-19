import { beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/api/app.js";
import { openDatabase } from "../src/db/database.js";
import { Repository } from "../src/db/repository.js";
import { QuizService } from "../src/service/quizService.js";
import { HARBOR } from "./helpers.js";

const URL_ = "https://rules.test/harbor.md";
const OPS = { "x-ops-key": "test-ops-key-123" };
const TODAY = "2026-12-20";

/** The building's rules as they are "this week"; null = the URL is down. */
let published: string | null;
const fetchRules = (async () => (published === null ? new Response("down", { status: 503 }) : new Response(published))) as unknown as typeof fetch;

const PARKING_PRICE = (md: string) => md.replace("**$18 per night**", "**$22 per night**");
const QUIET_HOURS = (md: string) => md.replace("Quiet hours are **10:00 PM to 8:00 AM**", "Quiet hours are **11:00 PM to 8:00 AM**");

async function setup() {
  published = HARBOR;
  const db = openDatabase(":memory:");
  const service = new QuizService(new Repository(db), [], {
    houseRulesUrl: URL_, sourceTimeoutMs: 1000, sourceMaxBytes: 200_000, llmTimeoutMs: 200,
    defaultStrategy: "by-section", questionCount: 6, passThresholdPercent: 75, maxAttempts: 3, today: () => TODAY,
  }, fetchRules);
  const app = await buildApp(service, { opsApiKey: OPS["x-ops-key"] });
  const call = async (method: "GET" | "PUT" | "POST", url: string, payload?: object) => {
    const res = await app.inject({ method, url, headers: OPS, ...(payload ? { payload } : {}) });
    return { status: res.statusCode, body: res.json() as any };
  };
  return { db, call };
}

type Check = { checked: boolean; notified: { bookingRef: string; changes: { kind: string; text: string }[] }[]; skipped: { bookingRef: string; reason: string }[] };

describe("weekly rules updates (change-1)", () => {
  let ctx: Awaited<ReturnType<typeof setup>>;
  const check = async () => (await ctx.call("POST", "/ops/rules/check")).body as Check;
  const reasonFor = (c: Check, ref: string) => c.skipped.find((s) => s.bookingRef === ref)?.reason;

  beforeEach(async () => {
    ctx = await setup();
    // Four guests of the same building.
    await ctx.call("PUT", "/ops/reservations/NO-CAR", { checkIn: "2026-12-22", checkOut: "2026-12-26" });
    await ctx.call("PUT", "/ops/reservations/WITH-CAR", { checkIn: "2026-12-18", checkOut: "2026-12-23", hasVehicle: true });
    await ctx.call("PUT", "/ops/reservations/LEFT", { checkIn: "2026-12-10", checkOut: "2026-12-14", hasVehicle: true });
    await ctx.call("PUT", "/ops/reservations/NOT-YET-MESSAGED", { checkIn: "2027-01-05", checkOut: "2027-01-08", hasVehicle: true });
    // Pre-arrival message already sent to the first three, on this week's rules.
    for (const ref of ["NO-CAR", "WITH-CAR", "LEFT"]) expect((await ctx.call("POST", `/ops/reservations/${ref}/pre-arrival`)).status).toBe(201);
  });

  it("a parking change reaches only the guest with a car whose stay has not ended", async () => {
    published = PARKING_PRICE(HARBOR);
    const c = await check();
    expect(c.notified.map((n) => n.bookingRef)).toEqual(["WITH-CAR"]);
    expect(c.notified[0]!.changes.map((x) => x.kind)).toEqual(["added", "removed"]);
    expect(reasonFor(c, "NO-CAR")).toMatch(/none affects this stay/);
    expect(reasonFor(c, "LEFT")).toBe("stay already ended");
    expect(c.skipped.some((s) => s.bookingRef === "NOT-YET-MESSAGED")).toBe(false); // their first message will carry the new rules

    const outbox = (await ctx.call("GET", "/ops/notifications?bookingRef=WITH-CAR")).body as { kind: string; body: string }[];
    expect(outbox.map((n) => n.kind)).toEqual(["pre_arrival", "rules_update"]);
    expect(outbox[1]!.body).toContain("Now: A spot must be booked in advance and costs $22 per night");
  });

  it("running the weekly check twice never sends twice", async () => {
    published = PARKING_PRICE(HARBOR);
    await check();
    const again = await check();
    expect(again.notified).toEqual([]);
    expect(reasonFor(again, "WITH-CAR")).toBe("already has the current rules");
    expect(ctx.db.prepare("SELECT COUNT(*) AS n FROM notifications WHERE kind = 'rules_update'").get()).toEqual({ n: 1 });
  });

  it("diffs against what each guest was told: an ignored change is not lost, and not repeated", async () => {
    published = PARKING_PRICE(HARBOR); // week 1: NO-CAR is not told (parking does not apply)
    await check();
    published = QUIET_HOURS(PARKING_PRICE(HARBOR)); // week 2: quiet hours change for everyone
    const c = await check();
    const byRef = new Map(c.notified.map((n) => [n.bookingRef, n.changes.map((x) => x.text).join(" | ")]));
    expect([...byRef.keys()].sort()).toEqual(["NO-CAR", "WITH-CAR"]);
    expect(byRef.get("NO-CAR")).toContain("11:00 PM"); // diffed from week 0, parking still filtered out
    expect(byRef.get("NO-CAR")).not.toContain("$22");
    expect(byRef.get("WITH-CAR")).not.toContain("$22"); // already told in week 1
  });

  it("a rule changed and changed back between two weekly checks notifies nobody, even if the reservation was edited", async () => {
    published = QUIET_HOURS(HARBOR);
    await ctx.call("PUT", "/ops/reservations/NO-CAR", { checkIn: "2026-12-30", checkOut: "2027-01-02" }); // dates moved, still upcoming
    published = HARBOR;
    const c = await check();
    expect(c.notified).toEqual([]);
    expect(reasonFor(c, "NO-CAR")).toBe("already has the current rules");
  });

  it("formatting-only edits notify nobody", async () => {
    published = HARBOR.replace(/\*\*/g, "").replace(/^- /gm, "* ");
    const c = await check();
    expect(c.notified).toEqual([]);
    expect(reasonFor(c, "NO-CAR")).toBe("no rule changed (wording or formatting only)");
  });

  it("when the rules URL is down nobody is notified, and the next run catches up", async () => {
    published = null;
    const down = await check();
    expect(down.checked).toBe(false);
    expect(ctx.db.prepare("SELECT COUNT(*) AS n FROM notifications WHERE kind = 'rules_update'").get()).toEqual({ n: 0 });
    published = PARKING_PRICE(HARBOR);
    expect((await check()).notified.map((n) => n.bookingRef)).toEqual(["WITH-CAR"]);
  });

  it("the pre-arrival message is sent once, and messages cannot be edited", async () => {
    const again = await ctx.call("POST", "/ops/reservations/NO-CAR/pre-arrival");
    expect(again.status).toBe(200);
    expect(() => ctx.db.prepare("UPDATE notifications SET body = 'x'").run()).toThrow(/immutable/);
    expect((await ctx.call("POST", "/ops/reservations/UNKNOWN/pre-arrival")).status).toBe(404);
    expect((await ctx.call("PUT", "/ops/reservations/BAD", { checkIn: "2026-12-10", checkOut: "2026-12-01" })).status).toBe(400);
  });
});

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
