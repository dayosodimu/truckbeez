// Run by deploy/deploy.sh before the new version starts: `node dist/migrate.js`.
import { loadConfig } from "./config.js";
import { migrate } from "./db/migrations.js";
import { createPool } from "./db/pool.js";
import { redact } from "./secrets.js";

let secrets: ReturnType<typeof loadConfig>["secrets"] = {};
try {
  secrets = loadConfig().secrets;
  if (!secrets.databaseUrl) throw new Error("DATABASE_URL is required to run migrations");
  const pool = createPool(secrets.databaseUrl);
  try {
    console.info(JSON.stringify({ msg: "migrations done", applied: await migrate(pool) }));
  } finally {
    await pool.end();
  }
} catch (error) {
  console.error(JSON.stringify({ msg: "migrations failed", error: redact((error as Error).message, Object.values(secrets)) }));
  process.exitCode = 1;
}
