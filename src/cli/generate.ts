/**
 * Generates one shared quiz for HOUSE_RULES_URL and prints it with its audit trail.
 * Usage: npm run generate -- [by-section|by-risk|by-past-mistakes]
 */
import { buildService } from "../bootstrap.js";
import type { Strategy } from "../quiz/types.js";

const strategy = (process.argv[2] as Strategy | undefined) ?? undefined;
const { service, db } = buildService();
const report = await service.createSharedQuiz(strategy);
console.log(JSON.stringify(report, null, 2));
db.close();
