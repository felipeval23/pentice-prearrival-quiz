import type { Repository, Reservation, StoredAttempt, StoredQuestion, MissedQuestion } from "../db/repository.js";
import { affectsStay, diffRules, localDate, looksSuspicious, preArrivalMessage, updateMessage, type RuleChange } from "../updates/ruleDiff.js";
import { LogSender, type MessageSender } from "../updates/sender.js";
import { transaction } from "../db/database.js";
import { randomUUID } from "node:crypto";
import type { LlmProvider } from "../llm/types.js";
import { fetchSource } from "../source/fetchSource.js";
import { normalize, parseRules } from "../source/markdown.js";
import { generateQuiz } from "../quiz/generator.js";
import type { Strategy } from "../quiz/types.js";
import { finalScore, hasPassed, scoreQuestion } from "../scoring/score.js";
import { AppError, badRequest, conflict, notFound } from "./errors.js";

export interface ServiceConfig {
  houseRulesUrl: string;
  sourceTimeoutMs: number;
  sourceMaxBytes: number;
  llmTimeoutMs: number;
  defaultStrategy: Strategy;
  questionCount: number;
  passThresholdPercent: number;
  maxAttempts: number;
  /** Second LLM call per quiz that re-checks every option (see quiz/judge.ts). */
  judgeEnabled?: boolean;
  /** change-1: the building's IANA time zone; stay dates are local dates. Default UTC. */
  timeZone?: string;
  /** change-1: delivers guest messages (default: written to the log). */
  sender?: MessageSender;
  /** Clock, injectable for tests. */
  now?: () => Date;
}

/** What the guest sees: never the correct answers or sources while the attempt is open. */
export interface GuestQuestionView {
  id: string;
  position: number;
  prompt: string;
  options: string[];
  type: "single" | "multiple";
  selected: number[];
  result?: { score: number; correct: number[]; sourceQuote: string };
}

export interface AttemptView {
  attemptId: string;
  guestId: string;
  attemptNumber: number;
  status: StoredAttempt["status"];
  building: string;
  questions: GuestQuestionView[];
  result?: { points: number; percent: number; passed: boolean; passThresholdPercent: number; canRetake: boolean };
}

export class QuizService {
  /**
   * Single-flight: at most one shared-quiz generation per source at a time. Concurrent first guests
   * wait for the same promise instead of each paying for (and storing) their own "shared" quiz.
   * In memory on purpose: SQLite means one instance. Several instances would need a DB lock (README).
   */
  private readonly inflight = new Map<number, Promise<string>>();

  /** Operational warnings (e.g. serving last known rules). The server wires this to its logger. */
  onWarning: (message: string) => void = () => {};

  constructor(
    private readonly repo: Repository,
    private readonly providers: LlmProvider[],
    private readonly cfg: ServiceConfig,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  /** Fetches the current house rules and builds a new shared quiz for them (operations action). */
  async createSharedQuiz(strategy: Strategy = this.cfg.defaultStrategy) {
    const source = await this.loadSource();
    const quizId = await this.generateShared(source, strategy);
    return { ...this.quizReport(quizId), sourceStale: source.stale };
  }

  private async generateShared(
    { sourceId, markdown, rules }: { sourceId: number; markdown: string; rules: ReturnType<typeof parseRules> },
    strategy: Strategy,
  ): Promise<string> {
    const missRates = strategy === "by-past-mistakes" ? this.missRatesBySection() : undefined;
    const quizId = randomUUID();
    const result = await generateQuiz({
      markdown, rules, strategy, count: this.cfg.questionCount, providers: this.providers,
      timeoutMs: this.cfg.llmTimeoutMs, judge: this.cfg.judgeEnabled, missRates, log: (r) => this.repo.logLlmCall(r, quizId),
    });
    this.repo.saveQuiz(sourceId, result, null, quizId);
    return quizId;
  }

  /** Returns the active shared quiz for this source, generating it once even under concurrent calls. */
  private async ensureSharedQuiz(source: { sourceId: number; markdown: string; rules: ReturnType<typeof parseRules> }): Promise<string> {
    const existing = this.repo.activeSharedQuiz(source.sourceId);
    if (existing) return existing;
    const pending = this.inflight.get(source.sourceId);
    if (pending) return pending;
    const job = this.generateShared(source, this.cfg.defaultStrategy).finally(() => this.inflight.delete(source.sourceId));
    this.inflight.set(source.sourceId, job);
    return job;
  }

  /**
   * "Start or resume": starts the quiz for a new guest, resumes the open attempt (reload, double click,
   * second tab, another device), or returns the latest submitted attempt with its result.
   * It never creates a second attempt on its own: a retake is always an explicit action.
   */
  async startAttempt(guestId: string): Promise<{ created: boolean; view: AttemptView }> {
    const open = this.repo.openAttemptForGuest(guestId);
    if (open) return { created: false, view: this.view(open) };
    const latest = this.repo.attemptsForGuest(guestId).at(-1);
    if (latest) return { created: false, view: this.view(latest) };
    const quizId = await this.ensureSharedQuiz(await this.loadSource());
    return this.createAttemptSafely(quizId, guestId);
  }

  getAttempt(attemptId: string): AttemptView {
    return this.view(this.mustAttempt(attemptId));
  }

  saveAnswer(attemptId: string, questionId: string, selected: number[]): AttemptView {
    const attempt = this.mustAttempt(attemptId);
    if (attempt.status !== "in_progress") throw conflict("attempt_submitted", "Answers cannot change after submission.");
    const question = this.repo.questions(attempt.quizId).find((q) => q.id === questionId);
    if (!question) throw notFound("question");
    const unique = [...new Set(selected)].sort((a, b) => a - b);
    if (unique.length !== selected.length) throw badRequest("selected contains duplicates");
    if (unique.some((i) => !Number.isInteger(i) || i < 0 || i >= question.options.length)) throw badRequest("selected option out of range");
    if (question.type === "single" && unique.length > 1) throw badRequest("this question accepts a single option");
    this.repo.saveAnswer(attemptId, questionId, unique);
    return this.view(this.mustAttempt(attemptId));
  }

  /** Scores and freezes the attempt. Idempotent: submitting twice returns the same result. */
  submit(attemptId: string): AttemptView {
    const attempt = this.mustAttempt(attemptId);
    if (attempt.status === "submitted") return this.view(attempt);

    const questions = this.repo.questions(attempt.quizId);
    const answers = this.repo.answers(attemptId);
    const scored = questions.map((q) => {
      const selected = answers.get(q.id)?.selected ?? [];
      return { question: q, questionId: q.id, selected, score: scoreQuestion(q, selected) };
    });
    const total = finalScore(scored.map((s) => s.score), questions.map((q) => q.weight));
    const passed = hasPassed({
      percent: total.percent,
      thresholdPercent: this.cfg.passThresholdPercent,
      highRiskScores: scored.filter((s) => s.question.risk === "high").map((s) => s.score),
    });
    const missed: MissedQuestion[] = scored
      .filter((s) => s.score < 4)
      .map((s) => ({ questionId: s.questionId, position: s.question.position, sectionTitle: s.question.sectionTitle, prompt: s.question.prompt, score: s.score }));

    try {
      this.repo.submit(attemptId, scored, { ...total, passed, missed });
    } catch (err) {
      // Lost a race with a concurrent submit: the stored result wins.
      const now = this.mustAttempt(attemptId);
      if (now.status === "submitted") return this.view(now);
      throw err;
    }
    return this.view(this.mustAttempt(attemptId));
  }

  /**
   * Retake = a NEW attempt on a NEW personalized quiz that skips every rule the guest already got fully right.
   * The previous attempt stays exactly as it was submitted.
   */
  async retake(attemptId: string): Promise<AttemptView> {
    const previous = this.mustAttempt(attemptId);
    if (previous.status !== "submitted") throw conflict("attempt_open", "Submit the current attempt before retaking.");
    const open = this.repo.openAttemptForGuest(previous.guestId);
    if (open) return this.view(open);
    const history = this.repo.attemptsForGuest(previous.guestId);
    if (history.some((a) => a.passed)) throw conflict("already_passed", "The guest already passed; no retake needed.");
    if (history.length >= this.cfg.maxAttempts) throw conflict("max_attempts", `Maximum of ${this.cfg.maxAttempts} attempts reached. The front desk will go over the rules at check-in.`);

    const known = this.repo.correctlyAnswered(previous.guestId);
    const { sourceId, markdown, rules } = await this.loadSource();
    const quizId = randomUUID();
    const result = await generateQuiz({
      markdown, rules, strategy: "by-past-mistakes", count: this.cfg.questionCount, providers: this.providers,
      timeoutMs: this.cfg.llmTimeoutMs, judge: this.cfg.judgeEnabled, missRates: this.guestMissRates(history),
      exclude: {
        fingerprints: new Set(known.map((k) => k.fingerprint)),
        quotes: new Set(known.map((k) => normalize(k.sourceQuote))),
        prompts: known.map((k) => k.prompt),
      },
      log: (r) => this.repo.logLlmCall(r, quizId),
    });
    this.repo.saveQuiz(sourceId, result, previous.guestId, quizId);
    return (await this.createAttemptSafely(quizId, previous.guestId)).view;
  }

  // ---------- change-1: weekly rules updates ----------

  /** Delivery attempts before a message is marked dead and left to a person. */
  static readonly MAX_SEND_ATTEMPTS = 3;

  /** In production this comes from the PMS (Guesty reservation webhook). */
  upsertReservation(r: Omit<Reservation, "rulesUrl">): Reservation {
    if (r.checkOut < r.checkIn) throw badRequest("checkOut is before checkIn");
    const reservation = { ...r, rulesUrl: this.cfg.houseRulesUrl };
    this.repo.upsertReservation(reservation);
    return reservation;
  }

  /** Queues the pre-arrival message with the rules version it is based on. Idempotent, even under concurrent calls. */
  async sendPreArrival(bookingRef: string) {
    const reservation = this.repo.getReservation(bookingRef);
    if (!reservation) throw notFound("reservation");
    if (reservation.cancelled) throw conflict("reservation_cancelled", "reservation is cancelled");
    const existing = this.repo.preArrival(bookingRef);
    if (existing) return { created: false, notification: existing };
    const source = await this.loadSource();
    const created = this.repo.insertNotification({
      bookingRef, kind: "pre_arrival", sourceId: source.sourceId, previousId: null, body: preArrivalMessage(source.rules.title, bookingRef), changes: [],
    });
    return { created, notification: this.repo.preArrival(bookingRef)! };
  }

  /**
   * The weekly job (a cron calls POST /ops/rules/check). For every guest of this building who RECEIVED the
   * pre-arrival message, whose reservation is active and whose stay has not ended, diffs the rules they were
   * told against the current ones and queues an update only if a changed rule applies to their stay.
   * Decides everything first, then writes everything in one transaction: a run notifies all or nobody.
   */
  async checkRulesUpdate() {
    const source = await this.loadSource().catch((err: unknown) => {
      if (err instanceof AppError && err.code === "source_unavailable") return null;
      throw err;
    });
    if (!source || source.stale) {
      // Never tell guests "nothing changed" (or anything) based on a copy we could not refresh.
      return { checked: false as const, reason: "house rules URL unavailable; nobody was notified, run the check again later" };
    }
    const today = this.today();
    const toQueue: { bookingRef: string; previousId: number; changes: RuleChange[] }[] = [];
    const skipped: { bookingRef: string; reason: string }[] = [];
    const diffs = new Map<number, RuleChange[]>(); // many guests share the same previous version

    for (const r of this.repo.reservationsWithPreArrivalSent(this.cfg.houseRulesUrl)) {
      const skip = (reason: string) => skipped.push({ bookingRef: r.bookingRef, reason });
      if (r.cancelled) { skip("reservation cancelled"); continue; }
      if (r.checkOut < today) { skip("stay already ended"); continue; }
      const known = this.repo.latestLiveNotification(r.bookingRef)!;
      if (known.sourceId === source.sourceId) { skip("already has the current rules"); continue; }

      let all = diffs.get(known.sourceId);
      if (!all) {
        const before = this.repo.sourceContent(known.sourceId);
        all = diffRules(before, source.markdown);
        const check = looksSuspicious(before, all);
        if (check.suspicious) {
          return {
            checked: false as const,
            reason: `${check.removed} of ${check.total} rules disappeared compared with what guests were told. That looks like a broken or wrong document, so nobody was notified: check ${this.cfg.houseRulesUrl} and run the check again.`,
          };
        }
        diffs.set(known.sourceId, all);
      }
      const relevant = all.filter((c) => affectsStay(c, r));
      if (relevant.length === 0) {
        // The guest's known version is NOT advanced: if their stay changes (a car is added) or a relevant rule
        // changes later, the next diff still starts from what they were actually told.
        skip(all.length === 0 ? "no rule changed (wording or formatting only)" : `${all.length} rule change(s), none affects this stay`);
        continue;
      }
      toQueue.push({ bookingRef: r.bookingRef, previousId: known.id, changes: relevant });
    }

    const notified = transaction(this.repo.db, () =>
      toQueue.filter((q) =>
        // The unique index (one live update after each message) makes concurrent or repeated runs harmless.
        this.repo.insertNotification({
          bookingRef: q.bookingRef, kind: "rules_update", sourceId: source.sourceId, previousId: q.previousId,
          body: updateMessage(source.rules.title, q.changes), changes: q.changes,
        }),
      ),
    );
    for (const q of toQueue) if (!notified.includes(q)) skipped.push({ bookingRef: q.bookingRef, reason: "update already queued by another run" });
    return { checked: true as const, sourceId: source.sourceId, building: source.rules.title, notified, skipped };
  }

  /**
   * Sends queued messages in order, one guest message at a time. Safe to run concurrently (atomic claim) and
   * repeatedly (failed messages are retried up to MAX_SEND_ATTEMPTS, then marked dead for a person to look at).
   */
  async dispatchNotifications(limit = 100) {
    const sender = this.cfg.sender ?? (this.defaultSender ??= new LogSender());
    const result = { sent: [] as number[], failed: [] as number[], dead: [] as number[], waiting: [] as number[], cancelled: [] as number[] };
    for (const n of this.repo.pendingNotifications(QuizService.MAX_SEND_ATTEMPTS, limit)) {
      const reservation = this.repo.getReservation(n.bookingRef);
      if (reservation?.cancelled) {
        this.repo.markCancelled(n.id);
        result.cancelled.push(n.id);
        continue;
      }
      // Keep each guest's messages in order: an update never arrives before the welcome or the previous update.
      if (this.repo.hasEarlierUndelivered(n)) {
        result.waiting.push(n.id);
        continue;
      }
      if (!this.repo.claimForSending(n.id)) continue; // another dispatcher took it
      try {
        await sender.send({ idempotencyKey: `notification-${n.id}`, bookingRef: n.bookingRef, body: n.body }, AbortSignal.timeout(this.cfg.sourceTimeoutMs));
        this.repo.markSent(n.id);
        result.sent.push(n.id);
      } catch (err) {
        const giveUp = n.attempts + 1 >= QuizService.MAX_SEND_ATTEMPTS;
        this.repo.markFailed(n.id, (err as Error).message, giveUp);
        (giveUp ? result.dead : result.failed).push(n.id);
      }
    }
    return result;
  }

  notifications(bookingRef?: string) {
    return this.repo.notifications(bookingRef);
  }

  private defaultSender?: MessageSender;

  private today(): string {
    return localDate(this.cfg.now ? this.cfg.now() : new Date(), this.cfg.timeZone ?? "UTC");
  }

  // ---------- operations / front desk ----------

  quizReport(quizId: string) {
    const quiz = this.repo.getQuiz(quizId);
    if (!quiz) throw notFound("quiz");
    const source = this.repo.getSourceForQuiz(quizId);
    const calls = this.repo.llmCallsForQuiz(quizId);
    return {
      quizId: quiz.id,
      building: source.building,
      sourceUrl: source.url,
      strategy: quiz.strategy,
      generators: quiz.generators,
      promptVersion: quiz.promptVersion,
      personalizedFor: quiz.guestId,
      createdAt: quiz.createdAt,
      questions: this.repo.questions(quizId).map((q) => ({
        id: q.id, position: q.position, weight: Number(q.weight.toFixed(4)), prompt: q.prompt, options: q.options,
        correct: q.correct, type: q.type, section: q.sectionTitle, risk: q.risk, origin: q.origin, judge: q.judge, sourceQuote: q.sourceQuote,
      })),
      rejectedCandidates: quiz.rejected,
      judgeError: quiz.judgeError,
      llm: {
        calls: calls.length,
        failedCalls: calls.filter((c) => !c.ok).length,
        totalTokens: calls.reduce((n, c) => n + (c.totalTokens ?? 0), 0),
        totalLatencyMs: calls.reduce((n, c) => n + c.latencyMs, 0),
        detail: calls,
      },
    };
  }

  /** Front desk list: one line per attempt, newest first. */
  frontDeskAttempts(guestId?: string) {
    const rows = guestId ? this.repo.attemptsForGuest(guestId).reverse() : this.repo.listAttempts(200);
    return rows.map((a) => ({
      attemptId: a.id, quizId: a.quizId, guestId: a.guestId, attemptNumber: a.attemptNumber, status: a.status,
      percent: a.percent, passed: a.passed, submittedAt: a.submittedAt,
      missedSections: [...new Set((a.missed ?? []).map((m) => m.sectionTitle))],
    }));
  }

  mostMissed() {
    const url = this.cfg.houseRulesUrl;
    const sections = this.repo.sectionMissRates(url);
    const shared = this.repo.db
      .prepare(`SELECT z.id FROM quizzes z JOIN sources s ON s.id = z.source_id WHERE s.url = ? AND z.guest_id IS NULL ORDER BY z.created_at DESC LIMIT 1`)
      .get(url) as { id: string } | undefined;
    return {
      sourceUrl: url,
      bySection: sections,
      byQuestionInCurrentSharedQuiz: shared ? this.repo.mostMissedQuestions(shared.id) : [],
    };
  }

  listQuizzes() {
    return this.repo.listQuizzes(50);
  }

  llmCalls() {
    return this.repo.recentLlmCalls(100);
  }

  // ---------- internals ----------

  /**
   * Current house rules. If the URL is down, falls back to the last version a quiz was built from,
   * so guests can still start (same idea as the LLM fallback). Only fails if nothing was ever fetched.
   */
  private async loadSource(): Promise<{ sourceId: number; markdown: string; rules: ReturnType<typeof parseRules>; stale: boolean }> {
    try {
      const src = await fetchSource(this.cfg.houseRulesUrl, { timeoutMs: this.cfg.sourceTimeoutMs, maxBytes: this.cfg.sourceMaxBytes, fetchImpl: this.fetchImpl });
      const rules = parseRules(src.content);
      return { sourceId: this.repo.upsertSource(src, rules.title), markdown: src.content, rules, stale: false };
    } catch (err) {
      const known = this.repo.lastKnownSource(this.cfg.houseRulesUrl);
      if (!known) throw new AppError(502, "source_unavailable", (err as Error).message);
      this.onWarning(`House rules URL unavailable (${(err as Error).message}); serving the last known version (source ${known.id}).`);
      return { sourceId: known.id, markdown: known.content, rules: parseRules(known.content), stale: true };
    }
  }

  private missRatesBySection(): Record<string, number> {
    return Object.fromEntries(this.repo.sectionMissRates(this.cfg.houseRulesUrl).map((s) => [s.sectionId, s.missRate]));
  }

  private guestMissRates(history: StoredAttempt[]): Record<string, number> {
    const rates: Record<string, number> = {};
    for (const a of history) for (const m of a.missed ?? []) {
      const q = this.repo.questions(a.quizId).find((x) => x.id === m.questionId);
      if (q) rates[q.sectionId] = Math.max(rates[q.sectionId] ?? 0, 1 - m.score / 4);
    }
    return rates;
  }

  private createAttemptSafely(quizId: string, guestId: string): { created: boolean; view: AttemptView } {
    try {
      return { created: true, view: this.view(this.repo.createAttempt(quizId, guestId)) };
    } catch (err) {
      // Two concurrent starts for the same guest: the unique index lets only one through.
      const open = this.repo.openAttemptForGuest(guestId);
      if (open) return { created: false, view: this.view(open) };
      throw err;
    }
  }

  private mustAttempt(id: string): StoredAttempt {
    const a = this.repo.getAttempt(id);
    if (!a) throw notFound("attempt");
    return a;
  }

  private view(attempt: StoredAttempt): AttemptView {
    const questions = this.repo.questions(attempt.quizId);
    const answers = this.repo.answers(attempt.id);
    const submitted = attempt.status === "submitted";
    const history = submitted ? this.repo.attemptsForGuest(attempt.guestId) : [];
    return {
      attemptId: attempt.id,
      guestId: attempt.guestId,
      attemptNumber: attempt.attemptNumber,
      status: attempt.status,
      building: this.repo.getSourceForQuiz(attempt.quizId).building,
      questions: questions.map((q: StoredQuestion) => {
        const a = answers.get(q.id);
        const base: GuestQuestionView = { id: q.id, position: q.position, prompt: q.prompt, options: q.options, type: q.type, selected: a?.selected ?? [] };
        if (submitted) base.result = { score: a?.score ?? 0, correct: q.correct, sourceQuote: q.sourceQuote };
        return base;
      }),
      result: submitted
        ? {
            points: attempt.points!, percent: attempt.percent!, passed: attempt.passed!, passThresholdPercent: this.cfg.passThresholdPercent,
            canRetake: !attempt.passed && history.length < this.cfg.maxAttempts && !history.some((h) => h.passed),
          }
        : undefined,
    };
  }
}
