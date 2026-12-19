import rateLimit from "@fastify/rate-limit";
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { AppError } from "../service/errors.js";
import type { QuizService } from "../service/quizService.js";

const StrategySchema = z.enum(["by-section", "by-risk", "by-past-mistakes"]);
const GuestIdSchema = z.string().trim().min(1).max(100).regex(/^[A-Za-z0-9._:-]+$/, "guestId may only contain letters, digits and . _ : -");
const IdParam = z.object({ id: z.uuid() });

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const r = schema.safeParse(value);
  if (!r.success) throw new AppError(400, "bad_request", r.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; "));
  return r.data;
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

/**
 * Requests per minute per IP. The strict ones guard the routes that can trigger LLM calls
 * (a new guest may generate the first shared quiz, a retake always generates a personal quiz),
 * so made-up booking references cannot burn the LLM quota.
 */
export interface RateLimits {
  global: number;
  startAttempt: number;
  retake: number;
  generate: number;
}
export const DEFAULT_RATE_LIMITS: RateLimits = { global: 300, startAttempt: 20, retake: 5, generate: 5 };

export async function buildApp(
  service: QuizService,
  opts: { opsApiKey: string; logger?: boolean; rateLimits?: RateLimits },
): Promise<FastifyInstance> {
  const app = Fastify({ logger: opts.logger ?? false, bodyLimit: 16 * 1024 });
  const limits = opts.rateLimits ?? DEFAULT_RATE_LIMITS;
  // Behind a proxy or load balancer, set Fastify's trustProxy so the limit applies to the client IP, not the proxy's.
  await app.register(rateLimit, { global: true, max: limits.global, timeWindow: "1 minute" });
  const perMinute = (max: number) => ({ config: { rateLimit: { max, timeWindow: "1 minute" } } });

  const requireOps = async (req: FastifyRequest) => {
    const key = req.headers["x-ops-key"];
    if (typeof key !== "string" || !safeEqual(key, opts.opsApiKey)) throw new AppError(401, "unauthorized", "x-ops-key header missing or invalid");
  };

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof AppError) return reply.status(err.status).send({ error: err.code, message: err.message });
    const status = (err as { statusCode?: number }).statusCode;
    if (status === 429) return reply.status(429).send({ error: "rate_limited", message: "Too many requests, try again in a minute." });
    if (status && status < 500) return reply.status(status).send({ error: "bad_request", message: (err as Error).message });
    req.log.error(err);
    return reply.status(500).send({ error: "internal", message: "Unexpected error" });
  });

  app.get("/health", async () => ({ ok: true }));

  // Minimal web UI (optional in the brief): one static page, same API as everything else.
  // Resolved from this file so it works from src/ (tsx) and dist/ (build).
  const uiPath = join(dirname(fileURLToPath(import.meta.url)), "../../public/index.html");
  app.get("/", async (_req, reply) => reply.type("text/html; charset=utf-8").header("content-security-policy", "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'").send(readFileSync(uiPath, "utf8")));

  // ---------- guest flow ----------
  app.post("/attempts", perMinute(limits.startAttempt), async (req, reply) => {
    const body = parse(z.object({ guestId: GuestIdSchema }), req.body);
    const { created, view } = await service.startAttempt(body.guestId);
    return reply.status(created ? 201 : 200).send(view);
  });

  app.get("/attempts/:id", async (req) => service.getAttempt(parse(IdParam, req.params).id));

  app.put("/attempts/:id/answers/:questionId", async (req) => {
    const params = parse(z.object({ id: z.uuid(), questionId: z.uuid() }), req.params);
    const body = parse(z.object({ selected: z.array(z.number().int().min(0).max(3)).max(4) }), req.body);
    return service.saveAnswer(params.id, params.questionId, body.selected);
  });

  app.post("/attempts/:id/submit", async (req) => service.submit(parse(IdParam, req.params).id));

  app.post("/attempts/:id/retake", perMinute(limits.retake), async (req, reply) => reply.status(201).send(await service.retake(parse(IdParam, req.params).id)));

  // ---------- operations / front desk (x-ops-key) ----------
  app.post("/ops/quizzes", { preHandler: requireOps, ...perMinute(limits.generate) }, async (req, reply) => {
    const body = parse(z.object({ strategy: StrategySchema.optional() }).optional(), req.body ?? undefined);
    return reply.status(201).send(await service.createSharedQuiz(body?.strategy));
  });

  app.get("/ops/quizzes", { preHandler: requireOps }, async () => service.listQuizzes());

  app.get("/ops/quizzes/:id", { preHandler: requireOps }, async (req) => service.quizReport(parse(IdParam, req.params).id));

  app.get("/ops/attempts", { preHandler: requireOps }, async (req) => {
    const q = parse(z.object({ guestId: GuestIdSchema.optional() }), req.query);
    return service.frontDeskAttempts(q.guestId);
  });

  app.get("/ops/most-missed", { preHandler: requireOps }, async () => service.mostMissed());

  app.get("/ops/llm-calls", { preHandler: requireOps }, async () => service.llmCalls());

  // ---------- change-1: weekly rules updates (x-ops-key) ----------
  const DateSchema = z.iso.date();
  const RefParam = z.object({ ref: GuestIdSchema });

  // Stand-in for the Guesty reservation webhook: what decides which rules apply to the stay.
  app.put("/ops/reservations/:ref", { preHandler: requireOps }, async (req) => {
    const { ref } = parse(RefParam, req.params);
    const body = parse(z.object({ checkIn: DateSchema, checkOut: DateSchema, hasVehicle: z.boolean().default(false), hasPet: z.boolean().default(false), cancelled: z.boolean().default(false) }), req.body);
    return service.upsertReservation({ bookingRef: ref, ...body });
  });

  app.post("/ops/reservations/:ref/pre-arrival", { preHandler: requireOps }, async (req, reply) => {
    const r = await service.sendPreArrival(parse(RefParam, req.params).ref);
    return reply.status(r.created ? 201 : 200).send(r.notification);
  });

  // The weekly job. Safe to run any number of times: a guest gets one update per rules version at most.
  app.post("/ops/rules/check", { preHandler: requireOps, ...perMinute(limits.generate) }, async () => service.checkRulesUpdate());

  // Sends queued messages (a worker or cron in production). Safe to run concurrently and repeatedly.
  app.post("/ops/notifications/dispatch", { preHandler: requireOps }, async () => service.dispatchNotifications());

  app.get("/ops/notifications", { preHandler: requireOps }, async (req) => {
    const q = parse(z.object({ bookingRef: GuestIdSchema.optional() }), req.query);
    return service.notifications(q.bookingRef);
  });

  return app;
}
