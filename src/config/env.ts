import { z } from "zod";

/**
 * All runtime configuration comes from environment variables, validated once at boot.
 * Secrets are only ever read here; .env.example lists their names, never their values.
 */
const EnvSchema = z.object({
  PORT: z.coerce.number().int().positive().default(3000),
  HOST: z.string().default("0.0.0.0"),
  DATABASE_PATH: z.string().default("./data/quiz.db"),

  /** The building's house-rules Markdown. Swapping buildings is a config change, not a code change. */
  HOUSE_RULES_URL: z.url(),
  SOURCE_FETCH_TIMEOUT_MS: z.coerce.number().int().positive().default(5000),
  SOURCE_MAX_BYTES: z.coerce.number().int().positive().default(200_000),

  /** Primary LLM: any OpenAI-compatible chat completions endpoint (Groq by default). */
  LLM_BASE_URL: z.url().default("https://api.groq.com/openai/v1"),
  LLM_MODEL: z.string().default("openai/gpt-oss-120b"),
  LLM_API_KEY: z.string().optional(),
  /** json_schema (strict structured output) where the provider supports it, else json_object or none. */
  LLM_RESPONSE_FORMAT: z.enum(["json_schema", "json_object", "none"]).default("json_schema"),
  /** Only for reasoning models (gpt-oss). Empty = parameter not sent. */
  LLM_REASONING_EFFORT: z.preprocess((v) => (v === "" ? undefined : v), z.enum(["low", "medium", "high"]).optional()),

  /** Optional second provider tried when the primary fails or times out (OpenRouter, for example). */
  LLM_FALLBACK_BASE_URL: z.url().optional(),
  LLM_FALLBACK_MODEL: z.string().optional(),
  LLM_FALLBACK_API_KEY: z.string().optional(),
  LLM_FALLBACK_RESPONSE_FORMAT: z.enum(["json_schema", "json_object", "none"]).default("json_object"),

  LLM_TIMEOUT_MS: z.coerce.number().int().positive().default(30_000),

  /** LLM judge: one extra call per quiz that re-checks every option without seeing the answer key. */
  QUIZ_JUDGE_ENABLED: z.enum(["true", "false"]).default("true").transform((v) => v === "true"),
  QUIZ_DEFAULT_STRATEGY: z.enum(["by-section", "by-risk", "by-past-mistakes"]).default("by-section"),
  QUIZ_QUESTION_COUNT: z.coerce.number().int().min(5).max(8).default(6),
  PASS_THRESHOLD_PERCENT: z.coerce.number().min(0).max(100).default(75),

  /** change-1: the building's time zone. Stay dates are local dates, so "has the stay ended" depends on it. */
  BUILDING_TIMEZONE: z.string().default("UTC").refine((tz) => { try { new Intl.DateTimeFormat("en", { timeZone: tz }); return true; } catch { return false; } }, "not a valid IANA time zone, e.g. America/Bogota"),

  /** Shared secret for front-desk / operations endpoints. PoC level auth, see README. */
  OPS_API_KEY: z.string({ error: "required, set it in .env (at least 8 characters)" }).min(8),
});

export type Env = z.infer<typeof EnvSchema>;

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  // A line like `LLM_FALLBACK_BASE_URL=` in .env means "not set", not "set to an empty string".
  const cleaned = Object.fromEntries(Object.entries(source).filter(([, v]) => v !== undefined && v.trim() !== ""));
  const parsed = EnvSchema.safeParse(cleaned);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new Error(`Invalid configuration: ${issues}`);
  }
  return parsed.data;
}
