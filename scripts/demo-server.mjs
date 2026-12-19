// Starts the server for a demo with a clean slate: empty database and a fresh local copy of the
// Harbor Lofts rules that `npm run demo:change-1` edits. Your .env still provides the keys.
// Usage: npm run demo:server
import { spawn } from "node:child_process";
import { copyFileSync, mkdirSync, rmSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const root = resolve(import.meta.dirname, "..");
const dataDir = join(root, "data");
mkdirSync(dataDir, { recursive: true });

for (const f of readdirSync(dataDir)) if (f.startsWith("demo.db")) rmSync(join(dataDir, f));
const rules = join(dataDir, "demo-rules.md");
copyFileSync(join(root, "rules", "house-rules-harbor-lofts.md"), rules);

console.log("Demo: clean database (data/demo.db) and fresh rules copy (data/demo-rules.md).");

const child = spawn(process.execPath, ["--env-file-if-exists=.env", "--import", "tsx", "src/server.ts"], {
  cwd: root,
  stdio: "inherit",
  env: {
    ...process.env,
    DATABASE_PATH: join(dataDir, "demo.db"),
    HOUSE_RULES_URL: pathToFileURL(rules).href,
  },
});
child.on("exit", (code) => process.exit(code ?? 0));
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => child.kill(sig));
