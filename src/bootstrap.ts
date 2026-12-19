import { loadEnv, type Env } from "./config/env.js";
import { openDatabase } from "./db/database.js";
import { Repository } from "./db/repository.js";
import { providersFromEnv } from "./llm/providers.js";
import { QuizService } from "./service/quizService.js";

export function buildService(env: Env = loadEnv()) {
  const db = openDatabase(env.DATABASE_PATH);
  const repo = new Repository(db);
  const providers = providersFromEnv(env);
  const service = new QuizService(repo, providers, {
    houseRulesUrl: env.HOUSE_RULES_URL,
    sourceTimeoutMs: env.SOURCE_FETCH_TIMEOUT_MS,
    sourceMaxBytes: env.SOURCE_MAX_BYTES,
    llmTimeoutMs: env.LLM_TIMEOUT_MS,
    defaultStrategy: env.QUIZ_DEFAULT_STRATEGY,
    questionCount: env.QUIZ_QUESTION_COUNT,
    passThresholdPercent: env.PASS_THRESHOLD_PERCENT,
    maxAttempts: 3,
    judgeEnabled: env.QUIZ_JUDGE_ENABLED,
    timeZone: env.BUILDING_TIMEZONE,
  });
  return { env, db, repo, providers, service };
}
