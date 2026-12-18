import { beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/api/app.js";
import { openDatabase } from "../src/db/database.js";
import { Repository } from "../src/db/repository.js";
import type { LlmProvider } from "../src/llm/types.js";
import { QuizService } from "../src/service/quizService.js";
import { FakeProvider, fakeJudge, HARBOR, harborLlmOutput, PINE } from "./helpers.js";

const URLS = { harbor: "https://rules.test/harbor.md", pine: "https://rules.test/pine.md" };
const fakeFetch = (async (input: string | URL | Request) => {
  const url = String(input);
  if (url === URLS.harbor) return new Response(HARBOR);
  if (url === URLS.pine) return new Response(PINE);
  return new Response("nope", { status: 404 });
}) as typeof fetch;

const OPS = { "x-ops-key": "test-ops-key-123" };

async function setup(url: string, providers: LlmProvider[] = [], rateLimits = { global: 1000, startAttempt: 1000, retake: 1000, generate: 1000 }, fetchImpl: typeof fetch = fakeFetch) {
  const db = openDatabase(":memory:");
  const repo = new Repository(db);
  const service = new QuizService(repo, providers, {
    houseRulesUrl: url, sourceTimeoutMs: 1000, sourceMaxBytes: 200_000, llmTimeoutMs: 200,
    defaultStrategy: "by-section", questionCount: 6, passThresholdPercent: 75, maxAttempts: 3,
  }, fetchImpl);
  return { db, service, app: await buildApp(service, { opsApiKey: OPS["x-ops-key"], rateLimits }) };
}

type View = { attemptId: string; status: string; questions: { id: string; type: string; selected: number[]; result?: { score: number; correct: number[] } }[]; result?: { percent: number; passed: boolean; canRetake: boolean } };

describe("guest flow over HTTP", () => {
  let ctx: Awaited<ReturnType<typeof setup>>;
  beforeEach(async () => { ctx = await setup(URLS.harbor, [new FakeProvider("fake:good", [harborLlmOutput(), harborLlmOutput(), harborLlmOutput()])]); });

  const start = async (guestId = "BK-1001") => ctx.app.inject({ method: "POST", url: "/attempts", payload: { guestId } });

  it("start -> reload resumes the same attempt -> answer -> submit is idempotent", async () => {
    const first = await start();
    expect(first.statusCode).toBe(201);
    const view = first.json() as View;
    expect(view.questions.length).toBeGreaterThanOrEqual(5);
    expect(JSON.stringify(view)).not.toContain("correct"); // answers never leak while open

    const reload = await start();
    expect(reload.statusCode).toBe(200);
    expect((reload.json() as View).attemptId).toBe(view.attemptId);

    const q = view.questions[0]!;
    const put = await ctx.app.inject({ method: "PUT", url: `/attempts/${view.attemptId}/answers/${q.id}`, payload: { selected: [1] } });
    expect(put.statusCode).toBe(200);
    // Reload keeps the saved answer.
    const again = (await ctx.app.inject({ method: "GET", url: `/attempts/${view.attemptId}` })).json() as View;
    expect(again.questions[0]!.selected).toEqual([1]);

    const s1 = (await ctx.app.inject({ method: "POST", url: `/attempts/${view.attemptId}/submit` })).json() as View;
    const s2 = (await ctx.app.inject({ method: "POST", url: `/attempts/${view.attemptId}/submit` })).json() as View;
    expect(s1.status).toBe("submitted");
    expect(s2.result).toEqual(s1.result);
    expect(s1.questions[0]!.result).toBeDefined();
  });

  it("a perfect run passes with 100%", async () => {
    const view = (await start("BK-PERFECT")).json() as View;
    const report = (await ctx.app.inject({ method: "GET", url: `/ops/quizzes/${(ctx.db.prepare("SELECT quiz_id FROM attempts WHERE id = ?").get(view.attemptId) as { quiz_id: string }).quiz_id}`, headers: OPS })).json() as { questions: { id: string; correct: number[] }[] };
    for (const q of report.questions) {
      await ctx.app.inject({ method: "PUT", url: `/attempts/${view.attemptId}/answers/${q.id}`, payload: { selected: q.correct } });
    }
    const done = (await ctx.app.inject({ method: "POST", url: `/attempts/${view.attemptId}/submit` })).json() as View;
    expect(done.result).toMatchObject({ percent: 100, passed: true, canRetake: false });
  });

  it("answers are frozen after submit (API and database)", async () => {
    const view = (await start()).json() as View;
    await ctx.app.inject({ method: "POST", url: `/attempts/${view.attemptId}/submit` });
    const put = await ctx.app.inject({ method: "PUT", url: `/attempts/${view.attemptId}/answers/${view.questions[0]!.id}`, payload: { selected: [0] } });
    expect(put.statusCode).toBe(409);
    expect(() => ctx.db.prepare("UPDATE answers SET selected = '[0]' WHERE attempt_id = ?").run(view.attemptId)).toThrow(/submitted/);
    expect(() => ctx.db.prepare("UPDATE attempts SET percent = 100 WHERE id = ?").run(view.attemptId)).toThrow(/immutable/);
    expect(() => ctx.db.prepare("UPDATE questions SET correct = '[0]'").run()).toThrow(/immutable/);
  });

  it("validates answers", async () => {
    const view = (await start()).json() as View;
    const single = view.questions.find((q) => q.type === "single")!;
    const bad = [
      { selected: [0, 1] }, // two options on a single-answer question
      { selected: [7] },
      { selected: "a" },
      {},
    ];
    for (const payload of bad) {
      const r = await ctx.app.inject({ method: "PUT", url: `/attempts/${view.attemptId}/answers/${single.id}`, payload });
      expect(r.statusCode, JSON.stringify(payload)).toBe(400);
    }
    const missing = await ctx.app.inject({ method: "PUT", url: `/attempts/${view.attemptId}/answers/00000000-0000-4000-8000-000000000000`, payload: { selected: [0] } });
    expect(missing.statusCode).toBe(404);
  });

  it("retake creates a new attempt, keeps the old one, and never repeats a question answered right", async () => {
    const view = (await start("BK-RETAKE")).json() as View;
    const quizId = (ctx.db.prepare("SELECT quiz_id FROM attempts WHERE id = ?").get(view.attemptId) as { quiz_id: string }).quiz_id;
    const report = (await ctx.app.inject({ method: "GET", url: `/ops/quizzes/${quizId}`, headers: OPS })).json() as { questions: { id: string; correct: number[]; prompt: string }[] };
    // Get only the first two right.
    const right = report.questions.slice(0, 2);
    for (const q of right) await ctx.app.inject({ method: "PUT", url: `/attempts/${view.attemptId}/answers/${q.id}`, payload: { selected: q.correct } });
    const submitted = (await ctx.app.inject({ method: "POST", url: `/attempts/${view.attemptId}/submit` })).json() as View;
    expect(submitted.result!.passed).toBe(false);

    const retake = await ctx.app.inject({ method: "POST", url: `/attempts/${view.attemptId}/retake` });
    expect(retake.statusCode).toBe(201);
    const second = retake.json() as View & { attemptNumber: number; questions: { prompt: string }[] };
    expect(second.attemptId).not.toBe(view.attemptId);
    expect(second.attemptNumber).toBe(2);
    const prompts = second.questions.map((q) => q.prompt);
    for (const q of right) expect(prompts).not.toContain(q.prompt);

    // The first attempt is untouched.
    const old = (await ctx.app.inject({ method: "GET", url: `/attempts/${view.attemptId}` })).json() as View;
    expect(old.result).toEqual(submitted.result);

    // Starting again resumes the open retake instead of creating a third attempt.
    expect(((await start("BK-RETAKE")).json() as View).attemptId).toBe(second.attemptId);
  });

  it("a guest who already submitted gets their result back, never a silent new attempt", async () => {
    const view = (await start("BK-2")).json() as View;
    const submitted = (await ctx.app.inject({ method: "POST", url: `/attempts/${view.attemptId}/submit` })).json() as View;
    const r = await start("BK-2");
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ attemptId: view.attemptId, status: "submitted", result: submitted.result });
    expect(ctx.db.prepare("SELECT COUNT(*) AS n FROM attempts WHERE guest_id = 'BK-2'").get()).toEqual({ n: 1 });
  });

  it("serves the web UI", async () => {
    const r = await ctx.app.inject({ method: "GET", url: "/" });
    expect(r.statusCode).toBe(200);
    expect(r.headers["content-type"]).toContain("text/html");
    expect(r.body).toContain("Pre-arrival quiz");
  });

  it("rejects bad input", async () => {
    expect((await ctx.app.inject({ method: "POST", url: "/attempts", payload: { guestId: "" } })).statusCode).toBe(400);
    expect((await ctx.app.inject({ method: "POST", url: "/attempts", payload: { guestId: "<script>" } })).statusCode).toBe(400);
    expect((await ctx.app.inject({ method: "GET", url: "/attempts/not-a-uuid" })).statusCode).toBe(400);
  });
});

describe("operations endpoints", () => {
  it("require the ops key", async () => {
    const { app } = await setup(URLS.pine);
    expect((await app.inject({ method: "GET", url: "/ops/most-missed" })).statusCode).toBe(401);
    expect((await app.inject({ method: "GET", url: "/ops/most-missed", headers: { "x-ops-key": "wrong-key-xxxx" } })).statusCode).toBe(401);
  });

  it("generate a quiz for Pine Court without an LLM, and report the most missed questions", async () => {
    const { app } = await setup(URLS.pine);
    const quiz = await app.inject({ method: "POST", url: "/ops/quizzes", headers: OPS, payload: { strategy: "by-risk" } });
    expect(quiz.statusCode).toBe(201);
    const report = quiz.json() as { building: string; generators: string[]; questions: { id: string; correct: number[]; sourceQuote: string; weight: number }[] };
    expect(report.building).toContain("Pine Court");
    expect(report.generators).toEqual(["deterministic"]);
    expect(report.questions[0]!.weight).toBe(1);
    expect(report.questions[1]!.weight).toBe(1.1);

    // Three guests: everybody misses question 0, nobody misses question 1.
    for (const guestId of ["G1", "G2", "G3"]) {
      const v = (await app.inject({ method: "POST", url: "/attempts", payload: { guestId } })).json() as View;
      const [q0, q1] = report.questions;
      await app.inject({ method: "PUT", url: `/attempts/${v.attemptId}/answers/${q0!.id}`, payload: { selected: [(q0!.correct[0]! + 1) % 4] } });
      await app.inject({ method: "PUT", url: `/attempts/${v.attemptId}/answers/${q1!.id}`, payload: { selected: q1!.correct } });
      await app.inject({ method: "POST", url: `/attempts/${v.attemptId}/submit` });
    }
    const mm = (await app.inject({ method: "GET", url: "/ops/most-missed", headers: OPS })).json() as { byQuestionInCurrentSharedQuiz: { questionId: string; missed: number; answered: number }[]; bySection: unknown[] };
    const q0 = mm.byQuestionInCurrentSharedQuiz.find((r) => r.questionId === report.questions[0]!.id)!;
    const q1 = mm.byQuestionInCurrentSharedQuiz.find((r) => r.questionId === report.questions[1]!.id)!;
    expect(q0).toMatchObject({ missed: 3, answered: 3 });
    expect(q1).toMatchObject({ missed: 0, answered: 3 });
    expect(mm.bySection.length).toBeGreaterThan(0);

    const desk = (await app.inject({ method: "GET", url: "/ops/attempts", headers: OPS })).json() as { passed: boolean; missedSections: string[]; quizId: string }[];
    expect(desk).toHaveLength(3);
    expect(desk.every((d) => d.quizId === (quiz.json() as { quizId: string }).quizId)).toBe(true);
    const list = (await app.inject({ method: "GET", url: "/ops/quizzes", headers: OPS })).json() as { attempts: number; generators: string[] }[];
    expect(list).toMatchObject([{ attempts: 3, generators: ["deterministic"] }]);
    expect(desk.every((d) => d.passed === false && d.missedSections.length > 0)).toBe(true);
  });

  it("reports the source as unavailable instead of crashing", async () => {
    const { app } = await setup("https://rules.test/missing.md");
    const r = await app.inject({ method: "POST", url: "/attempts", payload: { guestId: "G1" } });
    expect(r.statusCode).toBe(502);
    expect(r.json()).toMatchObject({ error: "source_unavailable" });
  });

  it("logs every LLM call against its quiz, with tokens and latency", async () => {
    const { app } = await setup(URLS.harbor, [new FakeProvider("fake:slow", ["hang"]), new FakeProvider("fake:good", [harborLlmOutput(), fakeJudge()])]);
    const quiz = (await app.inject({ method: "POST", url: "/ops/quizzes", headers: OPS })).json() as {
      quizId: string;
      judgeError: string | null;
      questions: { judge: string }[];
      llm: { calls: number; failedCalls: number; totalTokens: number; detail: { provider: string; ok: number; totalTokens: number | null; error: string | null }[] };
    };
    // generation: slow times out, good answers; judge: goes straight to the provider that answered.
    expect(quiz.llm).toMatchObject({ calls: 3, failedCalls: 1 });
    expect(quiz.judgeError).toBeNull();
    expect(quiz.questions.every((q) => q.judge === "passed")).toBe(true);
    expect(quiz.llm.totalTokens).toBeGreaterThan(0);
    expect(quiz.llm.detail[0]).toMatchObject({ provider: "fake:slow", ok: 0, totalTokens: null });
    expect(quiz.llm.detail[0]!.error).toMatch(/timed out/);
    expect(quiz.llm.detail[1]).toMatchObject({ provider: "fake:good", ok: 1 });

    const calls = (await app.inject({ method: "GET", url: "/ops/llm-calls", headers: OPS })).json() as { provider: string; ok: number; quiz_id: string }[];
    expect(calls.map((c) => [c.provider, c.ok])).toEqual([["fake:good", 1], ["fake:good", 1], ["fake:slow", 0]]);
    expect(calls.every((c) => c.quiz_id === quiz.quizId)).toBe(true);
  });
});

describe("production hardening", () => {
  it("concurrent first guests share ONE generated quiz (single-flight)", async () => {
    const llm = new FakeProvider("fake", [harborLlmOutput(), fakeJudge(), harborLlmOutput(), fakeJudge()], 50);
    const { app, db } = await setup(URLS.harbor, [llm]);
    const responses = await Promise.all(
      ["G1", "G2", "G3", "G4"].map((guestId) => app.inject({ method: "POST", url: "/attempts", payload: { guestId } })),
    );
    expect(responses.map((r) => r.statusCode)).toEqual([201, 201, 201, 201]);
    expect(db.prepare("SELECT COUNT(*) AS n FROM quizzes").get()).toEqual({ n: 1 });
    expect(db.prepare("SELECT COUNT(DISTINCT quiz_id) AS n FROM attempts").get()).toEqual({ n: 1 });
    expect(llm.calls).toHaveLength(2); // one generation + one judge, not one pair per guest
  });

  it("keeps serving the last known rules when the URL goes down", async () => {
    let up = true;
    const flaky = (async (input: string | URL | Request) => (up ? fakeFetch(input) : Promise.reject(new Error("connect ECONNREFUSED")))) as typeof fetch;
    const { app, service } = await setup(URLS.pine, [], undefined, flaky);
    const warnings: string[] = [];
    service.onWarning = (m) => warnings.push(m);

    const first = await app.inject({ method: "POST", url: "/attempts", payload: { guestId: "G1" } });
    expect(first.statusCode).toBe(201);
    up = false;
    const second = await app.inject({ method: "POST", url: "/attempts", payload: { guestId: "G2" } });
    expect(second.statusCode).toBe(201);
    expect((second.json() as { building: string }).building).toContain("Pine Court");
    expect(warnings[0]).toMatch(/serving the last known version/);

    const generated = await app.inject({ method: "POST", url: "/ops/quizzes", headers: OPS });
    expect(generated.json()).toMatchObject({ sourceStale: true });
  });

  it("rate limits the routes that can spend LLM calls", async () => {
    const { app } = await setup(URLS.pine, [], { global: 1000, startAttempt: 2, retake: 1, generate: 1 });
    const codes = [];
    for (const guestId of ["A", "B", "C"]) codes.push((await app.inject({ method: "POST", url: "/attempts", payload: { guestId } })).statusCode);
    expect(codes).toEqual([201, 201, 429]);
    const limited = await app.inject({ method: "POST", url: "/attempts", payload: { guestId: "D" } });
    expect(limited.json()).toMatchObject({ error: "rate_limited" });
    // Other routes are not affected by that route's limit.
    expect((await app.inject({ method: "GET", url: "/health" })).statusCode).toBe(200);
  });
});
