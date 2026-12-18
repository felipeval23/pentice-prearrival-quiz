-- Pre-arrival quiz data model.
-- Immutability is enforced by the database itself (triggers), not only by the API.

PRAGMA foreign_keys = ON;

-- Exact copy of the house rules used to generate a quiz. A quiz always points to the text it was built from.
CREATE TABLE IF NOT EXISTS sources (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  url           TEXT NOT NULL,
  content_hash  TEXT NOT NULL,
  content       TEXT NOT NULL,
  building      TEXT NOT NULL,
  fetched_at    TEXT NOT NULL,
  UNIQUE (url, content_hash)
);

-- A frozen set of questions. guest_id NULL = shared quiz for a building version; set = personalized retake quiz.
CREATE TABLE IF NOT EXISTS quizzes (
  id              TEXT PRIMARY KEY,
  source_id       INTEGER NOT NULL REFERENCES sources(id),
  guest_id        TEXT,
  strategy        TEXT NOT NULL,
  generators      TEXT NOT NULL,  -- JSON array, e.g. ["groq:llama-3.3-70b-versatile","deterministic"]
  prompt_version  TEXT NOT NULL,
  rejected        TEXT NOT NULL,  -- JSON array of rejected candidates with reasons (audit of the LLM)
  judge_error     TEXT,           -- why the LLM judge could not run, if it could not
  created_at      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_quizzes_source ON quizzes(source_id, guest_id, created_at);

CREATE TABLE IF NOT EXISTS questions (
  id             TEXT PRIMARY KEY,
  quiz_id        TEXT NOT NULL REFERENCES quizzes(id),
  position       INTEGER NOT NULL CHECK (position >= 0 AND position < 8),
  prompt         TEXT NOT NULL,
  options        TEXT NOT NULL,   -- JSON array of 4 strings
  correct        TEXT NOT NULL,   -- JSON array of indices
  type           TEXT NOT NULL CHECK (type IN ('single','multiple')),
  weight         REAL NOT NULL,   -- 1.1^position, frozen with the question
  section_id     TEXT NOT NULL,
  section_title  TEXT NOT NULL,
  source_quote   TEXT NOT NULL,
  risk           TEXT NOT NULL CHECK (risk IN ('high','normal')),
  fingerprint    TEXT NOT NULL,
  origin         TEXT NOT NULL CHECK (origin IN ('llm','deterministic')),
  judge          TEXT NOT NULL CHECK (judge IN ('passed','unverified','skipped')),
  UNIQUE (quiz_id, position)
);

-- One guest taking one quiz once. A retake is a NEW attempt; old attempts are never modified.
CREATE TABLE IF NOT EXISTS attempts (
  id              TEXT PRIMARY KEY,
  quiz_id         TEXT NOT NULL REFERENCES quizzes(id),
  guest_id        TEXT NOT NULL,
  attempt_number  INTEGER NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('in_progress','submitted')),
  started_at      TEXT NOT NULL,
  submitted_at    TEXT,
  points          REAL,           -- weighted average, 0..4
  percent         REAL,           -- 0..100
  passed          INTEGER,        -- 0/1
  missed          TEXT,           -- JSON: questions scored below 4 in this attempt
  UNIQUE (guest_id, attempt_number)
);
-- A guest can only have one open attempt: reloads and double clicks resume it instead of creating another.
CREATE UNIQUE INDEX IF NOT EXISTS one_open_attempt_per_guest ON attempts(guest_id) WHERE status = 'in_progress';

CREATE TABLE IF NOT EXISTS answers (
  attempt_id   TEXT NOT NULL REFERENCES attempts(id),
  question_id  TEXT NOT NULL REFERENCES questions(id),
  selected     TEXT NOT NULL,     -- JSON array of option indices (empty = unanswered)
  score        REAL,              -- set at submit time, 0..4
  updated_at   TEXT NOT NULL,
  PRIMARY KEY (attempt_id, question_id)
);

-- One row per LLM call, linked to the quiz it was made for (observability).
CREATE TABLE IF NOT EXISTS llm_calls (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  quiz_id         TEXT,           -- the quiz this call was generating (calls happen before the quiz row exists)
  provider        TEXT NOT NULL,
  purpose         TEXT NOT NULL,
  latency_ms      INTEGER NOT NULL,
  ok              INTEGER NOT NULL,
  error           TEXT,
  prompt_chars    INTEGER NOT NULL,
  response_chars  INTEGER NOT NULL,
  prompt_tokens      INTEGER,     -- as reported by the provider, NULL if not reported or the call failed
  completion_tokens  INTEGER,
  total_tokens       INTEGER,
  created_at      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_llm_calls_quiz ON llm_calls(quiz_id);

-- Immutability rules ---------------------------------------------------------
CREATE TRIGGER IF NOT EXISTS sources_immutable BEFORE UPDATE ON sources
BEGIN SELECT RAISE(ABORT, 'sources are immutable'); END;

CREATE TRIGGER IF NOT EXISTS quizzes_immutable BEFORE UPDATE ON quizzes
BEGIN SELECT RAISE(ABORT, 'quizzes are immutable'); END;

CREATE TRIGGER IF NOT EXISTS questions_no_update BEFORE UPDATE ON questions
BEGIN SELECT RAISE(ABORT, 'questions are immutable'); END;

CREATE TRIGGER IF NOT EXISTS questions_no_delete BEFORE DELETE ON questions
BEGIN SELECT RAISE(ABORT, 'questions are immutable'); END;

CREATE TRIGGER IF NOT EXISTS submitted_attempt_frozen BEFORE UPDATE ON attempts
WHEN OLD.status = 'submitted'
BEGIN SELECT RAISE(ABORT, 'submitted attempts are immutable'); END;

CREATE TRIGGER IF NOT EXISTS no_delete_attempts BEFORE DELETE ON attempts
BEGIN SELECT RAISE(ABORT, 'attempts are never deleted'); END;

CREATE TRIGGER IF NOT EXISTS answers_frozen_insert BEFORE INSERT ON answers
WHEN (SELECT status FROM attempts WHERE id = NEW.attempt_id) = 'submitted'
BEGIN SELECT RAISE(ABORT, 'attempt already submitted'); END;

CREATE TRIGGER IF NOT EXISTS answers_frozen_update BEFORE UPDATE ON answers
WHEN (SELECT status FROM attempts WHERE id = OLD.attempt_id) = 'submitted'
BEGIN SELECT RAISE(ABORT, 'attempt already submitted'); END;

CREATE TRIGGER IF NOT EXISTS answers_no_delete BEFORE DELETE ON answers
BEGIN SELECT RAISE(ABORT, 'answers are never deleted'); END;
