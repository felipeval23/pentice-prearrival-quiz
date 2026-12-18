import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
import type { ChatMessage, LlmCompletion, LlmProvider } from "../src/llm/types.js";

export const HARBOR = readFileSync(join(here, "../rules/house-rules-harbor-lofts.md"), "utf8");
export const PINE = readFileSync(join(here, "../rules/house-rules-pine-court.md"), "utf8");

/** Scripted LLM: returns the given outputs in order (string, thrown Error, or "hang" to never answer). */
export class FakeProvider implements LlmProvider {
  calls: ChatMessage[][] = [];
  constructor(
    readonly name: string,
    private readonly outputs: (string | Error | "hang" | ((messages: ChatMessage[]) => string))[],
    /** Simulated network latency, so concurrent requests really overlap. */
    private readonly delayMs = 0,
  ) {}
  async complete(messages: ChatMessage[], signal: AbortSignal): Promise<LlmCompletion> {
    this.calls.push(messages);
    const scripted = this.outputs.shift() ?? new Error("no scripted output left");
    if (this.delayMs > 0) await new Promise((r) => setTimeout(r, this.delayMs));
    const next = typeof scripted === "function" ? scripted(messages) : scripted;
    if (next === "hang") {
      return new Promise<LlmCompletion>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
    }
    if (next instanceof Error) throw next;
    // Fake usage: one token per 4 characters, like a rough tokenizer.
    const promptTokens = Math.ceil(messages.reduce((n, m) => n + m.content.length, 0) / 4);
    const completionTokens = Math.ceil(next.length / 4);
    return { text: next, usage: { promptTokens, completionTokens, totalTokens: promptTokens + completionTokens } };
  }
}

export function candidate(question: string, options: string[], correct: number[], quote: string, section = "x") {
  return { section, question, options, correct_indices: correct, source_quote: quote };
}

/** A realistic, fully grounded LLM answer for Harbor Lofts, including one multiple-answer question and one hallucination. */
export function harborLlmOutput(): string {
  return JSON.stringify({
    questions: [
      // Hallucination: not in the document.
      candidate("Can you use the pool after 9 PM?", ["Yes", "No", "Only on weekends", "Only with a pass"], [1], "The pool closes at 9:00 PM for all guests."),
      candidate("What time does check-in open?", ["2:00 PM", "3:00 PM", "4:00 PM", "5:00 PM"], [2], "Check-in opens at **4:00 PM**."),
      candidate("How much does a garage parking spot cost?", ["$12 per night", "$18 per night", "Free", "$25 per night"], [1], "A spot must be booked in advance and costs **$18 per night**"),
      candidate("Which of these are true about smoking?", ["Vaping is allowed on balconies", "Smoking is not allowed on balconies", "The smoking cleaning fee is $300", "Smoking is allowed in the garage"], [1, 2], "Smoking and vaping are not allowed anywhere in the building, including balconies. The cleaning fee for smoking is **$300**."),
      candidate("When are quiet hours?", ["10:00 PM to 8:00 AM", "9:00 PM to 7:00 AM", "11:00 PM to 7:00 AM", "Midnight to 8:00 AM"], [0], "Quiet hours are **10:00 PM to 8:00 AM** every day."),
      candidate("How big is the security deposit?", ["$100", "$250", "$300", "$500"], [1], "A **$250 security deposit** is held on your card at check-in"),
      candidate("How many noise complaints end the stay?", ["One", "Two", "Three", "Four"], [1], "Two noise complaints in one stay end the stay without a refund."),
      candidate("When does the gym open?", ["5:00 AM", "6:00 AM", "7:00 AM", "8:00 AM"], [1], "The gym on the ground floor is open **6:00 AM to 11:00 PM** with your door code."),
    ],
  });
}

/**
 * Fake judge for harborLlmOutput(): reads the questions from the judge prompt (it never sees the key)
 * and answers from the fixture's key, except for questions listed in `disagree`, where it says
 * every option is true (so a wrong option is "also true").
 */
export function fakeJudge(disagree: string[] = []) {
  const key = new Map<string, number[]>(
    (JSON.parse(harborLlmOutput()).questions as { question: string; correct_indices: number[] }[]).map((q) => [q.question, q.correct_indices]),
  );
  return (messages: ChatMessage[]): string => {
    const user = messages[1]!.content;
    const blocks = user.split(/\n\n(?=id: q\d+)/).filter((b) => b.startsWith("id: q"));
    const verdicts = blocks.map((b) => {
      const id = /^id: (q\d+)/.exec(b)![1]!;
      const question = /question: (.*)/.exec(b)![1]!;
      const options = b.split("\n").filter((l) => l.trim().startsWith("option "));
      const correct = key.get(question) ?? [];
      return { id, options: options.map((_, i) => (disagree.includes(question) || correct.includes(i) ? "true" : "false")) };
    });
    return JSON.stringify({ verdicts });
  };
}
