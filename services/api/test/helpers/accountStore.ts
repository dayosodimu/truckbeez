import type pg from "pg";
import { createPool } from "../../src/db/pool.js";
import { createMemoryAccountStore } from "../../src/modules/accounts/memoryStore.js";
import { createPostgresAccountStore } from "../../src/modules/accounts/postgresStore.js";
import type { AccountStore } from "../../src/modules/accounts/store.js";
import { Secret } from "../../src/secrets.js";

const url = process.env.TEST_DATABASE_URL;
let shared: pg.Pool | undefined;

export const testPool = () => createPool(new Secret("TEST_DATABASE_URL", url!));

/** PostgreSQL when TEST_DATABASE_URL is set (npm run test:db), else memory. */
export function createTestStore(): AccountStore {
  if (!url) return createMemoryAccountStore();
  return createPostgresAccountStore((shared ??= testPool()));
}

export async function resetTestStore(): Promise<void> {
  if (!url) return;
  await (shared ??= testPool()).query(
    "TRUNCATE users, auth_identities, auth_challenges, auth_tickets, sessions, auth_sends, account_recoveries"
  );
}
