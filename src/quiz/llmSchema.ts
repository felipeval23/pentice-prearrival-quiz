import { z } from "zod";

/**
 * Shape we ASK the LLM for. Deliberately loose (strings, arrays of any length): the strict rules
 * are checked one candidate at a time in validate.ts, so one bad question does not discard the batch.
 */
export const LlmCandidateSchema = z.object({
  section: z.string().optional(),
  question: z.string(),
  options: z.array(z.string()),
  correct_indices: z.array(z.number()),
  source_quote: z.string(),
});

export const LlmEnvelopeSchema = z.object({
  questions: z.array(z.unknown()),
});

/**
 * The same shape as a JSON Schema, sent to providers that support strict structured output.
 * It only guarantees the SHAPE; meaning (4 options, valid indices, grounding) is still checked by validate.ts.
 */
export const QUIZ_JSON_SCHEMA = {
  name: "house_rules_quiz",
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["questions"],
    properties: {
      questions: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["section", "question", "options", "correct_indices", "source_quote"],
          properties: {
            section: { type: "string" },
            question: { type: "string" },
            options: { type: "array", items: { type: "string" } },
            correct_indices: { type: "array", items: { type: "integer" } },
            source_quote: { type: "string" },
          },
        },
      },
    },
  },
};

export type LlmCandidate = z.infer<typeof LlmCandidateSchema>;

/** Extracts the first JSON object from a model answer, tolerating code fences and chatter around it. */
export function extractJson(raw: string): unknown {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(raw);
  const body = fenced?.[1] ?? raw;
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start === -1 || end <= start) throw new Error("no JSON object in model output");
  return JSON.parse(body.slice(start, end + 1));
}
