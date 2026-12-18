import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { loadEnv } from "../src/config/env.js";

function exampleEnv(): Record<string, string> {
  const text = readFileSync(new URL("../.env.example", import.meta.url), "utf8");
  const entries = text
    .split(/\r?\n/)
    .filter((line) => /^[A-Z_]+=/.test(line))
    .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)] as const);
  return Object.fromEntries(entries);
}

describe("configuration", () => {
  it(".env.example works as is once OPS_API_KEY is filled in (empty optional values mean not set)", () => {
    const env = loadEnv({ ...exampleEnv(), OPS_API_KEY: "front-desk-key" });
    expect(env.LLM_FALLBACK_BASE_URL).toBeUndefined();
    expect(env.LLM_API_KEY).toBeUndefined();
    expect(env.HOUSE_RULES_URL).toMatch(/^https:\/\//);
  });

  it("says clearly when OPS_API_KEY is missing or too short", () => {
    expect(() => loadEnv(exampleEnv())).toThrow(/OPS_API_KEY: required/);
    expect(() => loadEnv({ ...exampleEnv(), OPS_API_KEY: "short" })).toThrow(/OPS_API_KEY/);
  });
});
