import type pg from "pg";
import { truckProfileSchema, type Contact } from "@truckbeez/shared";
import type { AccountStore, AccountTx, ChallengeRow, RecoveryRow, TicketRow } from "./store.js";

const MAX_TRIES = 6;
/** Two transactions touched the same rows, or deadlocked: running it again is the fix. */
const RETRYABLE = new Set(["40001", "40P01"]);
const HOUR = 3_600_000;

type Row = Record<string, unknown>;
const at = (ms: number) => new Date(ms);
const ms = (value: unknown) => (value as Date).getTime();
const contact = (channel: unknown, to: unknown) => ({ channel, to }) as Contact;

const toChallenge = (r: Row): ChallengeRow => ({
  id: r.id as string,
  purpose: r.purpose as ChallengeRow["purpose"],
  contact: contact(r.provider, r.provider_sub),
  codeHash: r.code_hash as string,
  attempts: r.attempts as number,
  expiresAt: ms(r.expires_at),
  accountId: (r.user_id as string | null) ?? undefined,
  lost: r.lost_provider ? contact(r.lost_provider, r.lost_sub) : undefined,
});

const toTicket = (r: Row): TicketRow => {
  const base = { hash: r.hash as string, expiresAt: ms(r.expires_at), contact: contact(r.provider, r.provider_sub) };
  if (r.kind === "signup") return { ...base, kind: "signup" };
  return { ...base, kind: "join", accountId: r.user_id as string, otherId: r.other_user_id as string, trucks: r.trucks as string };
};

const toRecovery = (r: Row): RecoveryRow => ({
  reference: r.reference as string,
  lost: contact(r.lost_provider, r.lost_sub),
  newContact: contact(r.new_provider, r.new_sub),
  accountId: (r.user_id as string | null) ?? undefined,
  cancelHash: r.cancel_hash as string,
  createdAt: ms(r.created_at),
  readyAt: ms(r.ready_at),
  status: r.status as RecoveryRow["status"],
  signedInDuringHold: r.signed_in_during_hold as boolean,
  noticesFailed: r.notices_failed as boolean,
  reviewer: (r.reviewer as string | null) ?? undefined,
  closedAt: r.closed_at ? ms(r.closed_at) : undefined,
});

function txOn(client: pg.PoolClient): AccountTx {
  const rows = async (sql: string, values: unknown[] = []) => (await client.query<Row>(sql, values)).rows;
  const one = async (sql: string, values: unknown[]) => (await rows(sql, values)).at(0);
  const run = async (sql: string, values: unknown[]) => void (await client.query(sql, values));

  return {
    async getAccount(id) {
      const r = await one("SELECT id, truck, joined_into FROM users WHERE id = $1", [id]);
      if (!r) return undefined;
      // Parsed, not trusted: a damaged truck must stop here, never reach routing (non-negotiable #2).
      return { id, truck: r.truck === null ? null : truckProfileSchema.parse(r.truck), joinedInto: (r.joined_into as string | null) ?? undefined };
    },
    putAccount: (a) =>
      run(
        "INSERT INTO users (id, truck, joined_into) VALUES ($1, $2, $3) ON CONFLICT (id) DO UPDATE SET truck = EXCLUDED.truck, joined_into = EXCLUDED.joined_into",
        [a.id, a.truck ? JSON.stringify(a.truck) : null, a.joinedInto ?? null]
      ),
    ownerOf: async (c) =>
      (await one("SELECT user_id FROM auth_identities WHERE provider = $1 AND provider_sub = $2", [c.channel, c.to]))?.user_id as string | undefined,
    contactsOf: async (id) =>
      (await rows("SELECT provider, provider_sub FROM auth_identities WHERE user_id = $1 ORDER BY created_at, provider, provider_sub", [id])).map((r) =>
        contact(r.provider, r.provider_sub)
      ),
    putContact: (c, id) =>
      run(
        "INSERT INTO auth_identities (provider, provider_sub, user_id) VALUES ($1, $2, $3) ON CONFLICT (provider, provider_sub) DO UPDATE SET user_id = EXCLUDED.user_id",
        [c.channel, c.to, id]
      ),
    removeContact: (c) => run("DELETE FROM auth_identities WHERE provider = $1 AND provider_sub = $2", [c.channel, c.to]),

    async getChallenge(id) {
      const r = await one("SELECT * FROM auth_challenges WHERE id = $1", [id]);
      return r && toChallenge(r);
    },
    putChallenge: (c) =>
      run(
        `INSERT INTO auth_challenges (id, purpose, provider, provider_sub, code_hash, attempts, expires_at, user_id, lost_provider, lost_sub)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) ON CONFLICT (id) DO UPDATE SET attempts = EXCLUDED.attempts`,
        [c.id, c.purpose, c.contact.channel, c.contact.to, c.codeHash, c.attempts, at(c.expiresAt), c.accountId ?? null, c.lost?.channel ?? null, c.lost?.to ?? null]
      ),
    deleteChallenge: (id) => run("DELETE FROM auth_challenges WHERE id = $1", [id]),

    async getTicket(hash) {
      const r = await one("SELECT * FROM auth_tickets WHERE hash = $1", [hash]);
      return r && toTicket(r);
    },
    putTicket: (t) =>
      run(
        "INSERT INTO auth_tickets (hash, kind, provider, provider_sub, expires_at, user_id, other_user_id, trucks) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
        [t.hash, t.kind, t.contact.channel, t.contact.to, at(t.expiresAt), ...(t.kind === "join" ? [t.accountId, t.otherId, t.trucks] : [null, null, null])]
      ),
    deleteTicket: (hash) => run("DELETE FROM auth_tickets WHERE hash = $1", [hash]),

    async getSession(hash) {
      const r = await one("SELECT user_id, expires_at FROM sessions WHERE hash = $1", [hash]);
      return r && { hash, accountId: r.user_id as string, expiresAt: ms(r.expires_at) };
    },
    putSession: (s) => run("INSERT INTO sessions (hash, user_id, expires_at) VALUES ($1, $2, $3)", [s.hash, s.accountId, at(s.expiresAt)]),
    revokeSessions: (id) => run("DELETE FROM sessions WHERE user_id = $1", [id]),

    async getRecovery(reference) {
      const r = await one("SELECT * FROM account_recoveries WHERE reference = $1", [reference]);
      return r && toRecovery(r);
    },
    async findRecoveryByCancelHash(hash) {
      const r = await one("SELECT * FROM account_recoveries WHERE cancel_hash = $1", [hash]);
      return r && toRecovery(r);
    },
    pendingRecoveries: async (id) =>
      (await rows("SELECT * FROM account_recoveries WHERE user_id = $1 AND status = 'pending'", [id])).map(toRecovery),
    listRecoveries: async () => (await rows("SELECT * FROM account_recoveries ORDER BY created_at")).map(toRecovery),
    putRecovery: (r) =>
      run(
        `INSERT INTO account_recoveries (reference, lost_provider, lost_sub, new_provider, new_sub, user_id, cancel_hash, created_at, ready_at,
           status, signed_in_during_hold, notices_failed, reviewer, closed_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
         ON CONFLICT (reference) DO UPDATE SET status = EXCLUDED.status, signed_in_during_hold = EXCLUDED.signed_in_during_hold,
           notices_failed = EXCLUDED.notices_failed, reviewer = EXCLUDED.reviewer, closed_at = EXCLUDED.closed_at`,
        [
          r.reference, r.lost.channel, r.lost.to, r.newContact.channel, r.newContact.to, r.accountId ?? null, r.cancelHash, at(r.createdAt),
          at(r.readyAt), r.status, r.signedInDuringHold, r.noticesFailed, r.reviewer ?? null, r.closedAt ? at(r.closedAt) : null,
        ]
      ),

    countSends: async (c, since) =>
      Number(
        (await one("SELECT count(*) AS n FROM auth_sends WHERE provider = $1 AND provider_sub = $2 AND sent_at > $3", [c.channel, c.to, at(since)]))!.n
      ),
    recordSend: (c, time) => run("INSERT INTO auth_sends (provider, provider_sub, sent_at) VALUES ($1, $2, $3)", [c.channel, c.to, at(time)]),
  };
}

/** Accounts in PostgreSQL. Schema: services/api/migrations. */
export function createPostgresAccountStore(pool: pg.Pool): AccountStore & { purgeExpired(now?: number): Promise<void> } {
  return {
    async transaction(work) {
      for (let attempt = 1; ; attempt++) {
        const client = await pool.connect();
        let broken: Error | undefined;
        try {
          // Serializable: the result is as if transactions ran one at a time, across every API replica.
          await client.query("BEGIN ISOLATION LEVEL SERIALIZABLE");
          const result = await work(txOn(client));
          await client.query("COMMIT");
          return result;
        } catch (error) {
          await client.query("ROLLBACK").catch((e: Error) => (broken = e));
          if (attempt >= MAX_TRIES || !RETRYABLE.has((error as { code?: string }).code ?? "")) throw error;
        } finally {
          client.release(broken);
        }
        await new Promise((resolve) => setTimeout(resolve, Math.random() * 20 * 2 ** attempt));
      }
    },

    /** Personal data that has done its job: used-up codes, old sessions, and the hourly message counts. */
    async purgeExpired(now = Date.now()) {
      for (const table of ["auth_challenges", "auth_tickets", "sessions"]) {
        await pool.query(`DELETE FROM ${table} WHERE expires_at <= $1`, [at(now)]);
      }
      await pool.query("DELETE FROM auth_sends WHERE sent_at <= $1", [at(now - HOUR)]);
    },
  };
}
