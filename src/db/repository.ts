import { randomUUID } from "node:crypto";
import type { LlmCallRecord } from "../llm/types.js";
import type { FetchedSource } from "../source/fetchSource.js";
import { PROMPT_VERSION } from "../quiz/prompt.js";
import type { GenerationResult, QuizQuestion } from "../quiz/types.js";
import { questionWeight } from "../scoring/score.js";
import { transaction, type Db } from "./database.js";

export interface StoredQuestion extends QuizQuestion {
  id: string;
  quizId: string;
  position: number;
  weight: number;
}

export interface StoredAttempt {
  id: string;
  quizId: string;
  guestId: string;
  attemptNumber: number;
  status: "in_progress" | "submitted";
  startedAt: string;
  submittedAt: string | null;
  points: number | null;
  percent: number | null;
  passed: boolean | null;
  missed: MissedQuestion[] | null;
}

export interface MissedQuestion {
  questionId: string;
  position: number;
  sectionTitle: string;
  prompt: string;
  score: number;
}

const now = () => new Date().toISOString();

/* eslint-disable @typescript-eslint/no-explicit-any */
function toQuestion(r: any): StoredQuestion {
  return {
    id: r.id,
    quizId: r.quiz_id,
    position: r.position,
    prompt: r.prompt,
    options: JSON.parse(r.options),
    correct: JSON.parse(r.correct),
    type: r.type,
    weight: r.weight,
    sectionId: r.section_id,
    sectionTitle: r.section_title,
    sourceQuote: r.source_quote,
    risk: r.risk,
    fingerprint: r.fingerprint,
    origin: r.origin,
    judge: r.judge,
  };
}

function toAttempt(r: any): StoredAttempt {
  return {
    id: r.id,
    quizId: r.quiz_id,
    guestId: r.guest_id,
    attemptNumber: r.attempt_number,
    status: r.status,
    startedAt: r.started_at,
    submittedAt: r.submitted_at,
    points: r.points,
    percent: r.percent,
    passed: r.passed === null ? null : r.passed === 1,
    missed: r.missed ? JSON.parse(r.missed) : null,
  };
}

export class Repository {
  constructor(readonly db: Db) {}

  upsertSource(src: FetchedSource, building: string): number {
    this.db
      .prepare(
        `INSERT INTO sources (url, content_hash, content, building, fetched_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (url, content_hash) DO NOTHING`,
      )
      .run(src.url, src.contentHash, src.content, building, src.fetchedAt);
    const row = this.db.prepare(`SELECT id FROM sources WHERE url = ? AND content_hash = ?`).get(src.url, src.contentHash) as { id: number };
    return row.id;
  }

  /**
   * Fallback when the URL cannot be fetched: the rules behind the most recent shared quiz for that URL.
   * (Not "the newest source row": sources are immutable and deduplicated by hash, so their dates
   * would be wrong if the rules ever went back to an earlier version.)
   */
  lastKnownSource(url: string): { id: number; content: string } | null {
    const row = this.db
      .prepare(
        `SELECT s.id, s.content FROM quizzes z JOIN sources s ON s.id = z.source_id
         WHERE s.url = ? AND z.guest_id IS NULL ORDER BY z.created_at DESC LIMIT 1`,
      )
      .get(url) as { id: number; content: string } | undefined;
    return row ?? null;
  }

  getSourceForQuiz(quizId: string): { id: number; url: string; content: string; building: string } {
    return this.db
      .prepare(`SELECT s.id, s.url, s.content, s.building FROM sources s JOIN quizzes q ON q.source_id = s.id WHERE q.id = ?`)
      .get(quizId) as { id: number; url: string; content: string; building: string };
  }

  /** Stores a generated quiz and its questions atomically. Weights are computed and frozen here. */
  /** quizId is chosen before generation so the LLM calls made for it can be logged against it. */
  saveQuiz(sourceId: number, result: GenerationResult, guestId: string | null, quizId: string = randomUUID()): string {
    const insertQuiz = this.db.prepare(
      `INSERT INTO quizzes (id, source_id, guest_id, strategy, generators, prompt_version, rejected, judge_error, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const insertQ = this.db.prepare(
      `INSERT INTO questions (id, quiz_id, position, prompt, options, correct, type, weight, section_id, section_title, source_quote, risk, fingerprint, origin, judge)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    transaction(this.db, () => {
      insertQuiz.run(quizId, sourceId, guestId, result.strategy, JSON.stringify(result.generators), PROMPT_VERSION, JSON.stringify(result.rejected), result.judgeError ?? null, now());
      result.questions.forEach((q, position) => {
        insertQ.run(
          randomUUID(), quizId, position, q.prompt, JSON.stringify(q.options), JSON.stringify(q.correct), q.type,
          questionWeight(position), q.sectionId, q.sectionTitle, q.sourceQuote, q.risk, q.fingerprint, q.origin, q.judge,
        );
      });
    });
    return quizId;
  }

  /** Latest shared quiz built from this exact version of the house rules. */
  activeSharedQuiz(sourceId: number): string | null {
    const row = this.db
      .prepare(`SELECT id FROM quizzes WHERE source_id = ? AND guest_id IS NULL ORDER BY created_at DESC LIMIT 1`)
      .get(sourceId) as { id: string } | undefined;
    return row?.id ?? null;
  }

  getQuiz(quizId: string) {
    const row = this.db.prepare(`SELECT * FROM quizzes WHERE id = ?`).get(quizId) as any;
    if (!row) return null;
    return {
      id: row.id as string,
      sourceId: row.source_id as number,
      guestId: row.guest_id as string | null,
      strategy: row.strategy as string,
      generators: JSON.parse(row.generators) as string[],
      promptVersion: row.prompt_version as string,
      rejected: JSON.parse(row.rejected) as unknown[],
      judgeError: row.judge_error as string | null,
      createdAt: row.created_at as string,
    };
  }

  listQuizzes(limit: number) {
    return this.db
      .prepare(
        `SELECT z.id AS quizId, s.building, z.guest_id AS personalizedFor, z.strategy, z.generators, z.created_at AS createdAt,
                (SELECT COUNT(*) FROM questions q WHERE q.quiz_id = z.id) AS questions,
                (SELECT COUNT(*) FROM attempts a WHERE a.quiz_id = z.id) AS attempts
         FROM quizzes z JOIN sources s ON s.id = z.source_id ORDER BY z.created_at DESC LIMIT ?`,
      )
      .all(limit)
      .map((r: any) => ({ ...r, generators: JSON.parse(r.generators) }));
  }

  questions(quizId: string): StoredQuestion[] {
    return (this.db.prepare(`SELECT * FROM questions WHERE quiz_id = ? ORDER BY position`).all(quizId) as any[]).map(toQuestion);
  }

  getAttempt(id: string): StoredAttempt | null {
    const row = this.db.prepare(`SELECT * FROM attempts WHERE id = ?`).get(id);
    return row ? toAttempt(row) : null;
  }

  openAttemptForGuest(guestId: string): StoredAttempt | null {
    const row = this.db.prepare(`SELECT * FROM attempts WHERE guest_id = ? AND status = 'in_progress'`).get(guestId);
    return row ? toAttempt(row) : null;
  }

  attemptsForGuest(guestId: string): StoredAttempt[] {
    return (this.db.prepare(`SELECT * FROM attempts WHERE guest_id = ? ORDER BY attempt_number`).all(guestId) as any[]).map(toAttempt);
  }

  listAttempts(limit: number): StoredAttempt[] {
    return (this.db.prepare(`SELECT * FROM attempts ORDER BY started_at DESC LIMIT ?`).all(limit) as any[]).map(toAttempt);
  }

  createAttempt(quizId: string, guestId: string): StoredAttempt {
    const id = randomUUID();
    const next = (this.db.prepare(`SELECT COALESCE(MAX(attempt_number), 0) + 1 AS n FROM attempts WHERE guest_id = ?`).get(guestId) as { n: number }).n;
    this.db
      .prepare(`INSERT INTO attempts (id, quiz_id, guest_id, attempt_number, status, started_at) VALUES (?, ?, ?, ?, 'in_progress', ?)`)
      .run(id, quizId, guestId, next, now());
    return this.getAttempt(id)!;
  }

  answers(attemptId: string): Map<string, { selected: number[]; score: number | null }> {
    const rows = this.db.prepare(`SELECT question_id, selected, score FROM answers WHERE attempt_id = ?`).all(attemptId) as any[];
    return new Map(rows.map((r) => [r.question_id, { selected: JSON.parse(r.selected), score: r.score }]));
  }

  saveAnswer(attemptId: string, questionId: string, selected: number[]): void {
    this.db
      .prepare(
        `INSERT INTO answers (attempt_id, question_id, selected, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (attempt_id, question_id) DO UPDATE SET selected = excluded.selected, updated_at = excluded.updated_at`,
      )
      .run(attemptId, questionId, JSON.stringify(selected), now());
  }

  /** Writes every question score and closes the attempt in one transaction. */
  submit(attemptId: string, scored: { questionId: string; selected: number[]; score: number }[], result: { points: number; percent: number; passed: boolean; missed: MissedQuestion[] }): void {
    const upsert = this.db.prepare(
      `INSERT INTO answers (attempt_id, question_id, selected, score, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (attempt_id, question_id) DO UPDATE SET score = excluded.score, updated_at = excluded.updated_at`,
    );
    transaction(this.db, () => {
      for (const s of scored) upsert.run(attemptId, s.questionId, JSON.stringify(s.selected), s.score, now());
      const res = this.db
        .prepare(`UPDATE attempts SET status = 'submitted', submitted_at = ?, points = ?, percent = ?, passed = ?, missed = ? WHERE id = ? AND status = 'in_progress'`)
        .run(now(), result.points, result.percent, result.passed ? 1 : 0, JSON.stringify(result.missed), attemptId);
      if (res.changes !== 1) throw new Error("attempt was not in progress");
    });
  }

  /** Questions this guest already answered with full points, across all their submitted attempts. */
  correctlyAnswered(guestId: string): { fingerprint: string; sourceQuote: string; prompt: string }[] {
    return this.db
      .prepare(
        `SELECT q.fingerprint AS fingerprint, q.source_quote AS sourceQuote, q.prompt AS prompt
         FROM answers a JOIN attempts t ON t.id = a.attempt_id JOIN questions q ON q.id = a.question_id
         WHERE t.guest_id = ? AND t.status = 'submitted' AND a.score = 4`,
      )
      .all(guestId) as { fingerprint: string; sourceQuote: string; prompt: string }[];
  }

  /** Most missed questions of one quiz (a shared quiz has the same questions for every guest). */
  mostMissedQuestions(quizId: string) {
    return this.db
      .prepare(
        `SELECT q.id AS questionId, q.position, q.prompt, q.section_title AS section, q.risk,
                COUNT(*) AS answered,
                SUM(CASE WHEN a.score < 4 THEN 1 ELSE 0 END) AS missed,
                ROUND(AVG(a.score), 3) AS avgScore
         FROM answers a JOIN attempts t ON t.id = a.attempt_id AND t.status = 'submitted'
         JOIN questions q ON q.id = a.question_id
         WHERE q.quiz_id = ?
         GROUP BY q.id
         ORDER BY (1.0 * SUM(CASE WHEN a.score < 4 THEN 1 ELSE 0 END) / COUNT(*)) DESC, q.position`,
      )
      .all(quizId);
  }

  /** Miss rate per rules section for one building URL, across every quiz version and retake. */
  sectionMissRates(url: string): { sectionId: string; section: string; answered: number; missed: number; missRate: number }[] {
    return this.db
      .prepare(
        `SELECT q.section_id AS sectionId, q.section_title AS section, COUNT(*) AS answered,
                SUM(CASE WHEN a.score < 4 THEN 1 ELSE 0 END) AS missed,
                ROUND(1.0 * SUM(CASE WHEN a.score < 4 THEN 1 ELSE 0 END) / COUNT(*), 3) AS missRate
         FROM answers a JOIN attempts t ON t.id = a.attempt_id AND t.status = 'submitted'
         JOIN questions q ON q.id = a.question_id
         JOIN quizzes z ON z.id = q.quiz_id JOIN sources s ON s.id = z.source_id
         WHERE s.url = ?
         GROUP BY q.section_id
         ORDER BY missRate DESC, answered DESC`,
      )
      .all(url) as any[];
  }

  logLlmCall(r: LlmCallRecord, quizId: string | null = null): void {
    this.db
      .prepare(
        `INSERT INTO llm_calls (quiz_id, provider, purpose, latency_ms, ok, error, prompt_chars, response_chars, prompt_tokens, completion_tokens, total_tokens, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(quizId, r.provider, r.purpose, r.latencyMs, r.ok ? 1 : 0, r.error ?? null, r.promptChars, r.responseChars,
        r.usage?.promptTokens ?? null, r.usage?.completionTokens ?? null, r.usage?.totalTokens ?? null, now());
  }

  llmCallsForQuiz(quizId: string) {
    return this.db
      .prepare(`SELECT provider, ok, latency_ms AS latencyMs, error, prompt_tokens AS promptTokens, completion_tokens AS completionTokens, total_tokens AS totalTokens, created_at AS createdAt FROM llm_calls WHERE quiz_id = ? ORDER BY id`)
      .all(quizId) as { provider: string; ok: number; latencyMs: number; error: string | null; promptTokens: number | null; completionTokens: number | null; totalTokens: number | null; createdAt: string }[];
  }

  recentLlmCalls(limit: number) {
    return this.db.prepare(`SELECT * FROM llm_calls ORDER BY id DESC LIMIT ?`).all(limit);
  }

  // ---------- change-1: reservations and guest messages ----------

  upsertReservation(r: Reservation): void {
    this.db
      .prepare(
        `INSERT INTO reservations (booking_ref, rules_url, check_in, check_out, has_vehicle, has_pet, cancelled, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (booking_ref) DO UPDATE SET rules_url = excluded.rules_url, check_in = excluded.check_in, check_out = excluded.check_out,
           has_vehicle = excluded.has_vehicle, has_pet = excluded.has_pet, cancelled = excluded.cancelled, updated_at = excluded.updated_at`,
      )
      .run(r.bookingRef, r.rulesUrl, r.checkIn, r.checkOut, r.hasVehicle ? 1 : 0, r.hasPet ? 1 : 0, r.cancelled ? 1 : 0, now());
  }

  getReservation(bookingRef: string): Reservation | null {
    const row = this.db.prepare(`SELECT * FROM reservations WHERE booking_ref = ?`).get(bookingRef);
    return row ? toReservation(row) : null;
  }

  /** Reservations of this building whose guest actually RECEIVED the pre-arrival message (sent, not just queued). */
  reservationsWithPreArrivalSent(rulesUrl: string): Reservation[] {
    return (
      this.db
        .prepare(
          `SELECT r.* FROM reservations r WHERE r.rules_url = ?
           AND EXISTS (SELECT 1 FROM notifications n WHERE n.booking_ref = r.booking_ref AND n.kind = 'pre_arrival' AND n.status = 'sent')
           ORDER BY r.check_in, r.booking_ref`,
        )
        .all(rulesUrl) as any[]
    ).map(toReservation);
  }

  /**
   * The message whose rules the guest knows (or will know: queued and failed ones are still on their way).
   * Dead and cancelled messages never reached the guest, so they do not count.
   */
  latestLiveNotification(bookingRef: string): StoredNotification | null {
    const row = this.db
      .prepare(`SELECT * FROM notifications WHERE booking_ref = ? AND status NOT IN ('dead','cancelled') ORDER BY id DESC LIMIT 1`)
      .get(bookingRef);
    return row ? toNotification(row) : null;
  }

  preArrival(bookingRef: string): StoredNotification | null {
    const row = this.db.prepare(`SELECT * FROM notifications WHERE booking_ref = ? AND kind = 'pre_arrival'`).get(bookingRef);
    return row ? toNotification(row) : null;
  }

  /** Returns false when a unique rule says this message already exists (same pre-arrival, or same update after the same message). */
  insertNotification(n: { bookingRef: string; kind: StoredNotification["kind"]; sourceId: number; previousId: number | null; body: string; changes: unknown[] }): boolean {
    const res = this.db
      .prepare(`INSERT OR IGNORE INTO notifications (booking_ref, kind, source_id, previous_id, body, changes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(n.bookingRef, n.kind, n.sourceId, n.previousId, n.body, JSON.stringify(n.changes), now());
    return res.changes === 1;
  }

  notifications(bookingRef?: string): StoredNotification[] {
    const rows = bookingRef
      ? this.db.prepare(`SELECT * FROM notifications WHERE booking_ref = ? ORDER BY id`).all(bookingRef)
      : this.db.prepare(`SELECT * FROM notifications ORDER BY id DESC LIMIT 200`).all();
    return (rows as any[]).map(toNotification);
  }

  /** Messages waiting to go out, oldest first. */
  pendingNotifications(maxAttempts: number, limit: number): StoredNotification[] {
    return (
      this.db
        .prepare(`SELECT * FROM notifications WHERE status IN ('queued','failed') AND attempts < ? ORDER BY id LIMIT ?`)
        .all(maxAttempts, limit) as any[]
    ).map(toNotification);
  }

  /** True when an older message of the same guest has not been delivered yet (and may still be). */
  hasEarlierUndelivered(n: StoredNotification): boolean {
    return (
      this.db
        .prepare(`SELECT 1 FROM notifications WHERE booking_ref = ? AND id < ? AND status IN ('queued','sending','failed') LIMIT 1`)
        .get(n.bookingRef, n.id) !== undefined
    );
  }

  /** Atomic claim: only one dispatcher can move a message to "sending". */
  claimForSending(id: number): boolean {
    return this.db.prepare(`UPDATE notifications SET status = 'sending', attempts = attempts + 1 WHERE id = ? AND status IN ('queued','failed')`).run(id).changes === 1;
  }

  markSent(id: number): void {
    this.db.prepare(`UPDATE notifications SET status = 'sent', sent_at = ?, last_error = NULL WHERE id = ? AND status = 'sending'`).run(now(), id);
  }

  markFailed(id: number, error: string, giveUp: boolean): void {
    this.db.prepare(`UPDATE notifications SET status = ?, last_error = ? WHERE id = ? AND status = 'sending'`).run(giveUp ? "dead" : "failed", error.slice(0, 500), id);
  }

  markCancelled(id: number): void {
    this.db.prepare(`UPDATE notifications SET status = 'cancelled' WHERE id = ? AND status IN ('queued','failed')`).run(id);
  }

  sourceContent(sourceId: number): string {
    return (this.db.prepare(`SELECT content FROM sources WHERE id = ?`).get(sourceId) as { content: string }).content;
  }
}

export interface Reservation {
  bookingRef: string;
  rulesUrl: string;
  checkIn: string;
  checkOut: string;
  hasVehicle: boolean;
  hasPet: boolean;
  cancelled: boolean;
}

export interface StoredNotification {
  id: number;
  bookingRef: string;
  kind: "pre_arrival" | "rules_update";
  sourceId: number;
  previousId: number | null;
  body: string;
  changes: unknown[];
  status: "queued" | "sending" | "sent" | "failed" | "dead" | "cancelled";
  attempts: number;
  lastError: string | null;
  createdAt: string;
  sentAt: string | null;
}

function toReservation(r: any): Reservation {
  return {
    bookingRef: r.booking_ref, rulesUrl: r.rules_url, checkIn: r.check_in, checkOut: r.check_out,
    hasVehicle: r.has_vehicle === 1, hasPet: r.has_pet === 1, cancelled: r.cancelled === 1,
  };
}

function toNotification(r: any): StoredNotification {
  return {
    id: r.id, bookingRef: r.booking_ref, kind: r.kind, sourceId: r.source_id, previousId: r.previous_id ?? null, body: r.body,
    changes: JSON.parse(r.changes), status: r.status, attempts: r.attempts, lastError: r.last_error ?? null, createdAt: r.created_at, sentAt: r.sent_at ?? null,
  };
}
