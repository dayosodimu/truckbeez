import { createServer } from "node:http";
import { Server as SocketServer } from "socket.io";
import { createApp } from "./app.js";
import { loadConfig } from "./config.js";
import { createPool } from "./db/pool.js";
import { createMemoryAccountStore } from "./modules/accounts/memoryStore.js";
import { createPostgresAccountStore } from "./modules/accounts/postgresStore.js";
import { createAccountService, type AccountService } from "./modules/accounts/service.js";

// Config errors name the variable, never its value, so printing the message is safe.
// The stack is left out: it adds nothing for a config error.
let config: ReturnType<typeof loadConfig>;
try {
  config = loadConfig();
} catch (err) {
  console.error(JSON.stringify({ msg: "invalid configuration", error: (err as Error).message }));
  process.exit(1);
}
// Accounts run on a developer's machine only, because the "sender" prints the code. Deployed
// environments get no account endpoints until an SMS/email provider exists (BR-3). They are kept in
// PostgreSQL when DATABASE_URL is set (run `npm run migrate` first), else forgotten on restart.
const pool = config.appEnv === "development" && config.secrets.databaseUrl ? createPool(config.secrets.databaseUrl) : undefined;
let accounts: AccountService | undefined;
if (config.appEnv === "development") {
  const store = pool ? createPostgresAccountStore(pool) : undefined;
  if (store) {
    const purge = () =>
      store.purgeExpired().catch((err: { code?: string }) => console.error(JSON.stringify({ msg: "purge failed", code: err.code })));
    setInterval(purge, 3_600_000).unref();
  }
  accounts = createAccountService({
    store: store ?? createMemoryAccountStore(),
    sender: { send: async (_contact, message) => console.log(JSON.stringify({ msg: "dev-only message", message })) },
  });
}
const app = createApp(config, { accounts });
const httpServer = createServer(app);

// Live-tracking channel. Real auth and fleet scoping come later (see CLAUDE.md:
// location data is sensitive, fleet visibility limited to on-duty time).
const io = new SocketServer(httpServer, { path: "/ws" });
io.on("connection", (socket) => {
  socket.emit("hello", { version: config.version });
});

httpServer.listen(config.port, () => {
  // Structured log line; never log coordinates or PII.
  console.log(JSON.stringify({ msg: "api listening", port: config.port, env: config.appEnv, version: config.version }));
});

// Graceful shutdown so rolling/blue-green deploys drain connections.
function shutdown(signal: string) {
  console.log(JSON.stringify({ msg: "shutting down", signal }));
  io.close();
  httpServer.close(() => void (pool?.end() ?? Promise.resolve()).finally(() => process.exit(0)));
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
