// Guided demo of change-1 (weekly rules updates) against a running server.
// Usage: npm run dev in one terminal, then: npm run demo:change-1
// Needs HOUSE_RULES_URL pointing to a local file you can edit (file:///...), and a clean database.
import { createInterface } from "node:readline/promises";

const base = process.env.DEMO_BASE_URL ?? `http://localhost:${process.env.PORT ?? 3000}`;
const key = process.env.OPS_API_KEY ?? "";
const rulesUrl = process.env.HOUSE_RULES_URL ?? "";

const c = { bold: "\x1b[1m", dim: "\x1b[2m", green: "\x1b[32m", yellow: "\x1b[33m", cyan: "\x1b[36m", red: "\x1b[31m", reset: "\x1b[0m" };
const rl = createInterface({ input: process.stdin, output: process.stdout });

async function call(method, path, body) {
  const res = await fetch(base + path, {
    method,
    headers: { "x-ops-key": key, ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${method} ${path} -> HTTP ${res.status}: ${data.message ?? JSON.stringify(data)}`);
  return data;
}

function step(n, title) {
  console.log(`\n${c.bold}${c.cyan}── ${n}. ${title} ${c.reset}`);
}

async function pause(text) {
  console.log(`\n${c.yellow}${c.bold}>> ${text}${c.reset}`);
  await rl.question(`${c.dim}   Press Enter to continue...${c.reset}`);
}

function printCheck(r) {
  if (!r.checked) {
    console.log(`${c.yellow}   Nobody was notified: ${r.reason}${c.reset}`);
    return;
  }
  if (r.notified.length === 0) console.log(`   ${c.dim}Nobody notified.${c.reset}`);
  for (const n of r.notified) {
    console.log(`   ${c.green}NOTIFIED${c.reset} ${c.bold}${n.bookingRef}${c.reset}`);
    for (const ch of n.changes) {
      const label = ch.kind === "added" ? "now" : "no longer";
      console.log(`      ${c.dim}[${ch.topic}] ${label}:${c.reset} ${ch.text}`);
    }
  }
  for (const s of r.skipped) console.log(`   ${c.yellow}SKIPPED ${c.reset} ${c.bold}${s.bookingRef}${c.reset}  ${c.dim}reason:${c.reset} ${s.reason}`);
}

function addDays(days) {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

async function main() {
  console.log(`${c.bold}change-1 demo: weekly house rules updates${c.reset}`);
  console.log(`${c.dim}server ${base}\nrules  ${rulesUrl}${c.reset}`);
  if (!key) throw new Error("OPS_API_KEY is empty: set it in .env");
  if (!rulesUrl.startsWith("file:")) console.log(`${c.yellow}   HOUSE_RULES_URL is not a local file, so you cannot edit the rules during the demo.${c.reset}`);

  const existing = await call("GET", "/ops/notifications");
  if (existing.length > 0) {
    console.log(`${c.yellow}   The outbox already has ${existing.length} message(s) from earlier runs. For a clean demo: stop the server, delete the database, start it again.${c.reset}`);
  }

  const checkIn = addDays(20);
  const checkOut = addDays(24);
  step(1, "Two reservations, same dates (in production: the Guesty reservation webhook)");
  await call("PUT", "/ops/reservations/BK-CAR", { checkIn, checkOut, hasVehicle: true, hasPet: false });
  await call("PUT", "/ops/reservations/BK-NOCAR", { checkIn, checkOut, hasVehicle: false, hasPet: false });
  console.log(`   ${c.bold}BK-CAR${c.reset}    ${checkIn} to ${checkOut}  has a car`);
  console.log(`   ${c.bold}BK-NOCAR${c.reset}  ${checkIn} to ${checkOut}  no car`);

  step(2, "Pre-arrival message to both, stored with the rules version it carried");
  for (const ref of ["BK-CAR", "BK-NOCAR"]) await call("POST", `/ops/reservations/${ref}/pre-arrival`);
  const welcome = await call("POST", "/ops/notifications/dispatch");
  console.log(`   Delivered: ${welcome.sent.length} welcome message(s). ${c.dim}Only delivered messages count as "already got it".${c.reset}`);

  await pause('Edit the rules file now: in Parking change "$18 per night" to "$22 per night" and save.');

  step(3, "Weekly check");
  printCheck(await call("POST", "/ops/rules/check"));

  step(4, "Same check again (job re-run): nobody gets it twice");
  printCheck(await call("POST", "/ops/rules/check"));

  await pause('Edit the rules file again: change quiet hours "10:00 PM" to "11:00 PM" and save.');

  step(5, "Weekly check: a general rule reaches everyone");
  printCheck(await call("POST", "/ops/rules/check"));

  step(6, "Dispatch: what each guest actually receives");
  const sent = await call("POST", "/ops/notifications/dispatch");
  const outbox = await call("GET", "/ops/notifications");
  console.log(`   Sent ${sent.sent.length} message(s) ${c.dim}(in production an SMS provider; here they also appear in the server log)${c.reset}`);
  for (const n of outbox.filter((x) => sent.sent.includes(x.id)).sort((a, b) => a.id - b.id)) {
    console.log(`\n   ${c.green}To ${c.bold}${n.bookingRef}${c.reset}`);
    for (const line of n.body.split("\n")) console.log(`   ${c.dim}|${c.reset} ${line}`);
  }

  step(7, "Outbox: every message, its status and attempts");
  console.log(`   ${c.dim}${"id".padEnd(4)}${"guest".padEnd(10)}${"kind".padEnd(14)}${"status".padEnd(9)}attempts${c.reset}`);
  for (const n of outbox) {
    console.log(`   ${String(n.id).padEnd(4)}${n.bookingRef.padEnd(10)}${n.kind.padEnd(14)}${n.status.padEnd(9)}${n.attempts}`);
  }
  console.log(`\n${c.bold}Done.${c.reset} ${c.dim}Restore the rules file before the next run.${c.reset}`);
}

main()
  .catch((err) => {
    console.error(`\n${c.red}${err.message}${c.reset}`);
    if (String(err.message).includes("fetch failed")) console.error(`${c.red}Is the server running? Start it with: npm run dev${c.reset}`);
    process.exitCode = 1;
  })
  .finally(() => rl.close());
