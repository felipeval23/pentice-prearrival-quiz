import { buildApp } from "./api/app.js";
import { buildService } from "./bootstrap.js";

const { env, db, providers, service } = buildService();
const app = await buildApp(service, { opsApiKey: env.OPS_API_KEY, logger: true });
service.onWarning = (message) => app.log.warn(message);

if (providers.length === 0) {
  app.log.warn("No LLM provider configured (LLM_API_KEY empty): quizzes will use the deterministic generator only.");
}

const shutdown = async () => {
  await app.close();
  db.close();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

await app.listen({ port: env.PORT, host: env.HOST });
app.log.info(`House rules source: ${env.HOUSE_RULES_URL}`);
