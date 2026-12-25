import { createServer } from "node:http";
import { Server as SocketServer } from "socket.io";
import { createApp } from "./app.js";
import { loadConfig } from "./config.js";
import { createMemoryAccountStore } from "./modules/accounts/memoryStore.js";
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
// Accounts run on a developer's machine only: this store forgets everything on restart, and the
// "sender" prints the code. Deployed environments get no account endpoints until a PostgreSQL
// store and an SMS/email provider exist (BR-3).
let accounts: AccountService | undefined;
if (config.appEnv === "development") {
  accounts = createAccountService({
    store: createMemoryAccountStore(),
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
  httpServer.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
