import pg from "pg";
import type { Secret } from "../secrets.js";

/** Connections to PostgreSQL. Only this function sees the URL's password. */
export function createPool(databaseUrl: Secret, log: (line: string) => void = (l) => console.error(l)): pg.Pool {
  const pool = new pg.Pool({
    connectionString: databaseUrl.reveal(),
    max: 10,
    connectionTimeoutMillis: 5_000,
    statement_timeout: 10_000,
    idle_in_transaction_session_timeout: 15_000,
  });
  // An idle connection dropping (failover, restart) must not crash the API: the pool reconnects.
  pool.on("error", (err: Error & { code?: string }) => log(JSON.stringify({ msg: "idle database connection lost", code: err.code })));
  return pool;
}
