import { DatabaseSync } from "node:sqlite";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Built-in SQLite (Node 22.13+). No native module to compile, so `npm install` works the same on Windows, macOS and Linux.
export type Db = DatabaseSync;

const here = dirname(fileURLToPath(import.meta.url));

function schemaSql(): string {
  // Works from src/ (tsx, vitest) and from dist/ (schema copied next to the build, see package.json "build").
  for (const candidate of [join(here, "schema.sql"), join(here, "../../src/db/schema.sql")]) {
    try {
      return readFileSync(candidate, "utf8");
    } catch {
      /* try next */
    }
  }
  throw new Error("schema.sql not found");
}

export function openDatabase(path: string): Db {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec(schemaSql());
  return db;
}

/** Runs fn inside BEGIN/COMMIT; any throw rolls everything back. */
export function transaction<T>(db: Db, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}
