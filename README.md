# Pentice pre-arrival quiz

An agent that reads a building's house rules from a Markdown URL, generates a 5 to 8 question quiz grounded in those rules, runs it for a guest, scores it, stores everything and tells the front desk which rules guests misunderstand.

Node.js 22.13+, TypeScript, Fastify, SQLite (built into Node as `node:sqlite`), Zod, Vitest. Any OpenAI-compatible LLM (Groq by default, optional second provider such as OpenRouter). No LLM framework: one HTTP call is easier to time out, test and explain.

The two synthetic house-rules files are published from this repo, in [`rules/`](rules/):

- Harbor Lofts: `https://raw.githubusercontent.com/felipeval23/pentice-prearrival-quiz/main/rules/house-rules-harbor-lofts.md`
- Pine Court: `https://raw.githubusercontent.com/felipeval23/pentice-prearrival-quiz/main/rules/house-rules-pine-court.md`

Switching buildings is a change of `HOUSE_RULES_URL`, nothing else.

---

## HOW TO RUN

Requires Node.js 22.13 or newer. There are no native modules, so `npm install` needs no compiler on Windows, macOS or Linux. Node prints `ExperimentalWarning: SQLite is an experimental feature` once at startup (seen on Node 22 and 24); it is expected.

```bash
npm install
cp .env.example .env        # set HOUSE_RULES_URL, OPS_API_KEY and (optionally) LLM_API_KEY
npm test                    # 139 tests, no network, no API key needed
npm run dev                 # http://localhost:3000
```

Production build: `npm run build && npm start`.

Without `LLM_API_KEY` the app still works: it uses the deterministic generator (see "The agent" below). With a free Groq key (`https://console.groq.com`) it generates questions with `openai/gpt-oss-120b` using strict JSON Schema structured output and `LLM_REASONING_EFFORT=low` (with the default effort this reasoning model can spend its whole output budget thinking and return no JSON; found while testing).

Behind an HTTP proxy, run Node with `NODE_USE_ENV_PROXY=1` (Node ≥ 22.21), because Node's built-in `fetch` ignores `HTTPS_PROXY` otherwise.

Generate and print one quiz from the terminal, with its audit trail:

```bash
npm run generate -- by-risk
```

### Web UI

Open `http://localhost:3000`:

- **Guest** tab: enter a booking reference (e.g. `BK-1001`), answer (each click is saved, so reloading or switching device resumes), submit, see the score with the correct answers and the rule each one comes from, retake if failed.
- **Front desk** tab (asks for `OPS_API_KEY`): generate a quiz with a strategy, guest results with the rules to go over at check-in, most missed rules, and a per-quiz audit (answers, weights, risk, rejected LLM questions and why, LLM tokens and latency).

One static file (`public/index.html`), plain JavaScript, no build step, same API as below. Text coming from the API (and so from the LLM) is always inserted as text, never as HTML.

### The flow as HTTP calls

All of them are in [`docs/requests.http`](docs/requests.http) (VS Code REST Client / IntelliJ). The same with curl:

```bash
B=http://localhost:3000; K=your-ops-key

# Operations: build and freeze the shared quiz for the current house rules
curl -s -X POST $B/ops/quizzes -H "x-ops-key: $K" -H 'content-type: application/json' -d '{"strategy":"by-risk"}'

# Guest: start (or resume) the quiz
curl -s -X POST $B/attempts -H 'content-type: application/json' -d '{"guestId":"BK-1001"}'

# Guest: answer, reload, submit, retake
curl -s -X PUT  $B/attempts/<attemptId>/answers/<questionId> -H 'content-type: application/json' -d '{"selected":[1]}'
curl -s         $B/attempts/<attemptId>
curl -s -X POST $B/attempts/<attemptId>/submit
curl -s -X POST $B/attempts/<attemptId>/retake

# Front desk and operations
curl -s $B/ops/attempts?guestId=BK-1001 -H "x-ops-key: $K"
curl -s $B/ops/most-missed              -H "x-ops-key: $K"
curl -s $B/ops/quizzes/<quizId>         -H "x-ops-key: $K"
curl -s $B/ops/llm-calls                -H "x-ops-key: $K"
```

| Method | Path | Who | What |
|---|---|---|---|
| POST | `/attempts` | guest | Start or resume: 201 new attempt; 200 with the open attempt, or with the latest submitted one and its result |
| GET | `/attempts/:id` | guest | Current state with saved answers. Correct answers only after submit |
| PUT | `/attempts/:id/answers/:questionId` | guest | Save or change one answer while the attempt is open |
| POST | `/attempts/:id/submit` | guest | Score and freeze. Idempotent |
| POST | `/attempts/:id/retake` | guest | New attempt on a new personalized quiz (if failed, max 3 attempts) |
| POST | `/ops/quizzes` | ops | Generate and freeze a shared quiz for the current rules |
| GET | `/ops/quizzes/:id` | ops | Full quiz: answers, weights, source quotes, rejected LLM candidates, LLM calls with tokens and latency |
| GET | `/ops/attempts` | front desk | Results, newest first, with missed sections |
| GET | `/ops/most-missed` | ops | Most missed questions (current shared quiz) and sections (all time) |
| GET | `/ops/llm-calls` | ops | Last LLM calls: quiz, provider, latency, tokens, ok, error |

---

## How it works

### The agent

```
HOUSE_RULES_URL ──fetch (5 s timeout, 200 KB cap)──► Markdown ──► sections + sentences
        │
        ▼
 strategy picks target sections (deterministic: by-section | by-risk | by-past-mistakes)
        │
        ▼
 LLM provider 1 ──timeout──► LLM provider 2 ──timeout──► (none left)
        │  raw text
        ▼
 extract JSON ► validate EACH candidate on its own:
   shape (4 distinct options, 1 to 3 correct) · no "all/none of the above"
   source_quote must exist verbatim in the rules (after normalization; each sentence if several)
   every number / time / amount in a correct option must appear in that quote
   no wrong option may be a fact stated in the rules (would punish a guest who knows them)
   at most 2 multiple-answer questions · one question per source quote
        │
        ▼
 LLM judge (1 call, blind to the answer key): marks every option true / false / not_stated;
   code drops a question if a keyed answer is not true or a wrong option is true;
   judge down → questions kept as "unverified" (fail-open), 3 spare questions cover drops
        │
        ▼
 short of questions? deterministic generator fills the gap (grounded by construction)
        │
        ▼
 order by strategy (most important rules last = heaviest weight) ► freeze in the DB
```

The LLM writes questions; code decides everything else: which sections, what is "high risk", whether a question is supported, the order, the weights and the score.

**What real model output taught us** (each case is now a test with the model's actual text):

| Seen in real `gpt-oss-120b` output | Rule added |
|---|---|
| Empty answer with `json_object` mode | Strict JSON Schema output + `reasoning_effort=low` |
| 4 of 5 questions were multiple-answer, two used the same quote | Cap of 2 multiple-answer questions, one question per quote |
| "Damage photos are sent within 48 hours" offered as a WRONG option (it is true) | Wrong options are checked against the facts of the rules |
| Quote stitched from two true sentences of different paragraphs, rejected | Composite quotes accepted only if every sentence is verbatim |
| Quote said "two hours", option said "2 hours", rejected | Number words compared as digits |
| Options wrote "10 PM", the rules say "10:00 PM": 7 valid questions rejected in one run | Times compared in one canonical format |
| HTTP 429 on the free tier (8k tokens/minute) on the second quiz in a row | Already covered: next provider, then deterministic fallback |
| "Which animals are prohibited?" keyed to "Cats" only, when the rules say "cats and other animals" (so "Birds" is true too). No number, so the fact check cannot see it | LLM judge, blind to the key, per option; on that exact question the real judge answered `"Birds" is also true` |
| After the prompt said "1 or 2 questions with more than one correct option", 0 of 11 candidates had more than one, in several runs; and a multiple-answer question written last was cut with the spares | Prompt asks for exactly 2 and for rules that list several items; spare trimming keeps the multiple-answer questions that passed every check. In 3 real runs after the change: 1, 1 and 0 survived (the third run's two were wrong and the judge dropped them) |
| Two questions on the same rule: one quoted "Glass and cardboard go to the blue bins...", the next quoted the sentence before plus that same one | A question is dropped when its quote shares a sentence with an accepted question's quote |
| "Which of these statements about the gym are true? (select all that apply)" with one correct option, while the UI said "Choose one" | The hint is removed from single-answer questions |
| The fact check rejected "One complaint ends stay" as true, because "two complaints in one stay" contains "1" | Known false positive, left as is: it errs on the safe side (drops a good question, never punishes a guest) |

### Scoring (`src/scoring/score.ts`, tested in `test/scoring.test.ts`)

- Single answer: 4 if the guest picked exactly the correct option, otherwise 0.
- Multiple answer: `4 × max(0, (correct picked − wrong picked) / number of correct options)`. Wrong picks cancel right ones, otherwise selecting every option would always score 4.
- Unanswered: 0.
- Weights: `w_i = 1.1^i` (1.0, 1.1, 1.21, ...), frozen on each question when the quiz is stored.
- Final: `Σ w_i·s_i / Σ w_i` on the 0 to 4 scale, also stored as a percentage.

### Data model (`src/db/schema.sql`)

| Table | Meaning | Mutable? |
|---|---|---|
| `sources` | Exact text of the house rules a quiz was built from (url + sha256) | Never |
| `quizzes` | A frozen set of questions. `guest_id` NULL = shared quiz for a rules version; set = personalized retake | Never |
| `questions` | Prompt, 4 options, correct indices, type, weight, section, source quote, risk, judge result | Never |
| `attempts` | One guest taking one quiz once. Holds final score, passed, missed questions | Until submitted, then never |
| `answers` | Guest selection per question, score set at submit | Until submitted, then never |
| `llm_calls` | Every LLM call, linked to its quiz: provider, latency, tokens, ok, error | Append only |

Immutability is enforced by SQLite triggers, not only by the API: an `UPDATE` on a question or a submitted attempt fails even from a SQL console.

**What is an attempt:** one guest, one frozen quiz, one set of answers, one final score. A retake is a new attempt with `attempt_number + 1`.

**What happens on reload:** answers are saved one by one as the guest goes (`PUT`), so a reload (`GET /attempts/:id` or `POST /attempts` again, also from another device) returns the same questions in the same order with the saved selections; after submit it returns the result. A partial unique index allows only one open attempt per guest, so two tabs or a double click cannot create two attempts. Submit is idempotent and runs in one transaction.

**If the house rules change:** a new content hash creates a new source row and the next guest gets a new quiz. Old attempts keep pointing at the text they were answered against.

**If the house rules URL is down:** the app serves the last version a quiz was built from and logs a warning (`sourceStale: true` on generation). It only answers 502 if the URL was never fetched successfully.

**Concurrency:** the first guests of a new rules version may arrive together. Generation is single-flight per source: one LLM generation, everyone waits for it and gets the same quiz. Measured in a test: without the lock, 4 simultaneous guests created 4 different "shared" quizzes (8 LLM calls); with it, 1 quiz (2 calls). Two tabs of the same guest are handled by the database (one open attempt per guest).

**Cost abuse:** routes that can trigger LLM calls are rate limited per IP: `POST /attempts` 20/min, `POST /attempts/:id/retake` 5/min, `POST /ops/quizzes` 5/min, everything else 300/min.

---

## CHANGE 1: weekly rules updates (branch `change-1`)

> The building now updates its house rules every week. A guest who already got the pre-arrival message must get an update only if a rule that affects their stay changed.

**Approach in 5 lines**
1. Every guest message goes through an outbox that stores the rules version it carried, so we know exactly what each guest was told; only *delivered* pre-arrival messages count as "already got it".
2. A weekly job (`POST /ops/rules/check`) diffs, for each active, non-cancelled stay that has not ended (building's local date), the version that guest was told against the current one.
3. The diff is deterministic, sentence by sentence after normalization: formatting or moving a rule is not a change, any changed word or number is; no LLM decides who gets messaged.
4. Vehicle rules reach only guests with a vehicle, pet rules only guests with a pet, everything else everyone; a guest's known version advances only when an update is queued, so a change that did not apply yet (they add a car later) is not lost.
5. One update after each message (unique key), an atomic send claim, ordered delivery, 3 retries with the same idempotency key then `dead` for a person; a down URL or a document that lost most of its rules notifies nobody.

**Try it**: `npm run demo:server` (clean database, local copy of the Harbor Lofts rules), then `npm run demo:change-1` in another terminal: it walks through the whole flow and changes the rules itself when you press Enter. Or by hand: set `HOUSE_RULES_URL=file:///<absolute path>/rules/house-rules-harbor-lofts.md`, follow `docs/requests-change-1.http`, and edit the file between checks. Tests: `test/ruleDiff.test.ts`, `test/rulesUpdate.test.ts`.

| Endpoint (x-ops-key) | What it does |
|---|---|
| `PUT /ops/reservations/:ref` | Stay dates, `hasVehicle`, `hasPet`, `cancelled`. Stand-in for the Guesty reservation webhook |
| `POST /ops/reservations/:ref/pre-arrival` | Queues the pre-arrival message and the rules version it used (once per booking) |
| `POST /ops/rules/check` | The weekly job: who gets an update, who was skipped and why |
| `POST /ops/notifications/dispatch` | Sends queued messages (a worker in production) |
| `GET /ops/notifications[?bookingRef=]` | The outbox with delivery status, attempts and last error |

**Guardrails, each with a test that fails if the guardrail is removed** (checked by breaking each one on purpose)

| Risk | Guardrail |
|---|---|
| Same update twice (job re-run, two jobs at once) | Unique "one live update after each message" index; the whole run is one transaction |
| Rules go A, B, A, B and the second B is swallowed | The key is the previous message, not the rules version |
| Two clicks on "send pre-arrival" | Unique pre-arrival per booking |
| Same SMS sent by two workers | Atomic claim (`queued -> sending`) before calling the provider |
| Retry after a timeout that actually went through | Same idempotency key on every attempt, for the provider to drop the repeat |
| Update arrives before the welcome, or out of order | Only delivered welcomes count; a message waits while an older one of the same guest is undelivered |
| Provider down for good | 3 attempts, then `dead` with the error; the next weekly check diffs again from what was delivered |
| "Smoking behind the parking lot" treated as a parking rule | Places named after parking do not make a rule a vehicle rule; the real rules of both buildings are pinned in a test |
| Guest adds a car after a parking change | Skipped changes do not advance the guest's version |
| Cancelled reservation | Not checked, and its queued messages are cancelled, not sent |
| Check-out evening in Bogota is already "tomorrow" in UTC | Stay dates compared with the building's local date (`BUILDING_TIMEZONE`) |
| Truncated download or wrong document | More than half the rules gone: nobody is notified, a person checks |
| URL down | Nobody is notified, not even from the last known copy |

**Limits I chose**
- Topics come from keywords (`car`, `parking`, `garage`, `dog`, `pets`...). When in doubt a rule is for everyone: an extra message, never a missing one.
- Arrival rules (check-in time, door code) still reach guests already in the building. Next step: an `arrival` topic that applies only before `checkIn`.
- A message stuck in `sending` (worker crashed mid-call) is not retried automatically, because without a provider that honours the idempotency key a retry could send it twice. It is visible in the outbox for a person.
- The sender is a log line here; the real SMS or e-mail provider plugs into `MessageSender`.
- A changed rule shows as "Now: ..." plus "No longer applies: ..."; pairing them into one line would read better.

---

## ASSUMPTIONS

**The five decisions the brief asks for:**

1. **Unsupported question:** every LLM question must quote the rules verbatim, the quote must contain the facts of the correct answer, no wrong option may be a true fact, and a second LLM call that never sees the answer key must agree with the key option by option; if any check fails the question is dropped and logged with its reason, a spare or the deterministic generator takes its place, and the guest never sees it.
2. **Passed:** weighted score of at least 75% (`PASS_THRESHOLD_PERCENT`) and no question about a high-risk rule (money, towing, end of stay) scored 0; the front desk sees one line per guest in `GET /ops/attempts` with score, passed and the sections the guest missed, so they can explain those rules at check-in.
3. **Retake:** allowed only after failing, up to 3 attempts in total; a retake is a new attempt on a new quiz that skips every rule the guest already answered fully right, and the previous attempt stays stored exactly as submitted.
4. **Immutable once answered:** questions, options, correct answers, order and weights are frozen when the quiz is created (before any guest sees it), answers and score are frozen at submit, and the database rejects any change.
5. **Most missed list:** operations reviews it weekly; a rule missed by many guests means the rule is unclear (rewrite it, or say it in the welcome message and at check-in), not that guests are careless; it also feeds the `by-past-mistakes` strategy.

**Other assumptions:**

- `guestId` is the booking reference from the reservation system, trusted as given. There is no guest login (see NOT BUILT).
- One shared quiz per version of the house rules, the same for every guest, so "most missed question" compares like with like. Retakes are personalized, so they count in the per-section stats, not per question.
- The quiz is generated ahead of time by operations (`POST /ops/quizzes`). If a guest arrives first, it is generated on the fly (slower, bounded by the timeouts).
- "Some questions allow multiple answers" is a target, not a quota: the model is asked for 2, at most 2 are kept, and when none survives validation and the judge the quiz goes out with single-answer questions only. A wrong multiple-answer question is worse than none.
- The guest is told whether a question has one or several correct answers (`type`), as on a normal form.
- "High risk" is decided by code from the source sentence (money, fee, towing, end of stay, not allowed), never by the LLM.
- The ordering puts the most important sections last because the brief's weights grow with position.
- One building per running instance (one `HOUSE_RULES_URL`). The brief asks for a configurable URL, not multi-tenant. A guest's attempts are keyed by booking reference only, so to try both buildings use different booking references (or a separate `DATABASE_PATH`); the same reference on both counts as retakes of one guest.
- English only, as the source documents.

---

## NOT BUILT

Chosen on purpose, in this order of what to build next:

1. **Guest authentication.** There is none: anyone who knows a booking reference can start that guest's quiz or read their result through `POST /attempts`. Production needs a signed, expiring link per booking from the reservation system. This is the main reason this is not production-ready as is.
2. **Front desk auth.** One shared `OPS_API_KEY`. Production needs real users and roles.
3. **Multi-building.** One URL per instance. Next step: a `buildings` table mapping building id to URL.
4. **LLM observability platform.** Every call is logged in `llm_calls`, linked to the quiz it generated, with provider, latency, tokens, success and error; every rejected candidate is stored with its reason and claimed quote; `GET /ops/quizzes/:id` shows both. There is no Langfuse/tracing UI, no prompt/response bodies stored, and no alerting. Measured on Groq's free tier: generation ≈ 3k tokens and 3 to 5 s, judge ≈ 2k tokens and 1 to 2 s, so the 8k tokens/minute limit allows about one quiz a minute; quizzes are generated once per rules version (plus retakes), not per guest, which is why that is enough.
5. **Judge quality measurement.** The judge is one LLM checking another: it can be wrong too, and it is fail-open (if it is down, questions are served as "unverified", visible in the audit). Measuring how often it is wrong needs a labeled set of questions, not built.
6. **A production UI.** The included page is a validation tool: no design system, no accessibility review, no i18n.
7. **Several instances.** The single-flight lock and SQLite assume one process. Several instances need Postgres, a DB-level lock (or a unique "generation in progress" row) and `trustProxy` set so rate limits see client IPs.
8. **Migrations and metrics.** The schema is applied with `CREATE ... IF NOT EXISTS`; a schema change needs a fresh database.
9. **Prompt evaluation set.** Tests cover validation and fallbacks with scripted LLM outputs, not the quality of real model output.

**What is PoC in what was built:** the deterministic fallback questions are correct but mechanical (fill in the blank, single answer). The LLM prompt was tuned on two documents only. Weekly review of the most-missed list is a process proposal, nothing in the app enforces it.

---

## AI LOG

I built this with an AI coding assistant (Claude Code) as a pair: I made the product and scope
decisions and reviewed the work; the assistant wrote most of the code, the tests and the docs,
and ran them against the real model.

**What I decided**
- Scope and order: grounded generation, deterministic scoring with tests and storage first;
  UI, observability and the judge only after the core worked.
- Multiple-answer scoring: wrong picks cancel right ones (`4 × max(0, (right − wrong) / correct)`),
  because the literal brief lets "select everything" score 4.
- Passed = 75% and no zero on a high-risk rule.
- Adding a minimal UI, token-level LLM logging, an LLM judge, and three hardening fixes
  (single-flight generation, last-known rules when the URL is down, rate limits).

**What the AI did**
- Wrote the code and 100 tests, ran them, and tested the agent against Groq with both buildings.

**What real model output changed** (each case is now a test, see "What real model output taught us")
- The planned model had been retired; the replacement returned empty JSON until structured
  output and low reasoning effort were set.
- The model offered TRUE statements as wrong options, keyed "Cats" as the only prohibited animal
  when the rules say "cats and other animals", and wrote "10 PM" where the rules say "10:00 PM".
  This led to the fact checks, the time/number normalization and the blind LLM judge.

**Where the AI was wrong and I caught it or it caught itself**
- A concurrency test passed even without the fix (the fake LLM answered too fast to overlap);
  verified by disabling the fix, then made the fake LLM slower. Without the lock, 4 simultaneous
  guests created 4 different "shared" quizzes.
- The deterministic fallback offered "15 kg" as a distractor for "48 hours" (seen in real output).
- Returning the latest result from `POST /attempts` improved the UX but widened what a booking
  reference exposes without guest auth; documented as the first item of NOT BUILT.
- The first run on my own machine (Windows, Node 24) failed at `npm install`: `better-sqlite3`
  had no prebuilt binary and tried to compile with Visual Studio C++ tools. Everything had passed
  in the assistant's Linux environment. A reviewer could hit the same wall, so the storage layer
  moved to Node's built-in `node:sqlite` (no native modules); the 94 tests then passed on Windows.
  The same run showed that copying `.env.example` as is failed at boot (an empty
  `LLM_FALLBACK_BASE_URL=` was read as an invalid URL); empty values now mean "not set", with a test.

**How I checked it**
- Ran the full flow in the UI and with the HTTP calls, read the scoring, validation, generator,
  judge and schema code, and can explain each decision above.

---

## TIME SPENT

About 3 hours in total:

- **~1.5 h building and testing with the AI assistant:** planning and prioritizing, code, 100 tests, runs against the real model with both buildings, the UI, the judge and the hardening fixes. The commit history (20:21 to 21:09 UTC) covers the end of each stage, not its start: the first six commits were made together once the core worked.
- **~1.5 h on my own:** reading the brief and the house rules, running the app locally with both buildings, and reviewing the code until I could explain every decision in this README.

---

## Project layout

```
src/
  api/app.ts            REST routes, input validation, error mapping
  service/quizService   flows: start/resume, answer, submit, retake, reports
  quiz/                 the agent: strategies, prompt, validation, deterministic fallback, generator
  llm/                  OpenAI-compatible client, timeout wrapper, provider chain
  source/               fetch with limits, markdown parsing and normalization
  scoring/score.ts      pure scoring
  db/                   schema (with immutability triggers) and repository
public/index.html       minimal web UI (guest + front desk)
rules/                  the two synthetic house-rules files (published raw)
docs/requests.http      the HTTP flow
test/                   scoring, parsing, validation, generator, API end to end
```
