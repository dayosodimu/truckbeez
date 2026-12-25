/**
 * What only a real database can prove: migrations, all-or-nothing writes, two API replicas at
 * once, and accounts that outlive a restart. FR-M-01, BR-3, TC-A-124 to TC-A-133.
 */
import type pg from "pg";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Contact } from "@truckbeez/shared";
import { createApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { loadMigrations, migrate } from "../../src/db/migrations.js";
import { createPool } from "../../src/db/pool.js";
import { createPostgresAccountStore } from "../../src/modules/accounts/postgresStore.js";
import { createAccountService, MAX_CODES_PER_HOUR, type AccountMessage } from "../../src/modules/accounts/service.js";
import { Secret } from "../../src/secrets.js";
import { resetTestStore, testPool } from "../helpers/accountStore.js";
import { fakeSecret } from "../helpers/fakeSecrets.js";
import { DRY_VAN } from "../helpers/here.js";

const PHONE: Contact = { channel: "phone", to: "+12125550142" };
const EMAIL: Contact = { channel: "email", to: "driver@example.com" };
const TANKER = { ...DRY_VAN, hazmatClasses: [3 as const] };

let pools: pg.Pool[];
let pool: pg.Pool;
beforeAll(() => {
  pools = [testPool(), testPool()];
  pool = pools[0];
});
afterAll(() => Promise.all(pools.map((p) => p.end())));
beforeEach(resetTestStore);

const sent: AccountMessage[] = [];
/** One API replica: its own connections, the same database. */
const replica = (i: number) =>
  createAccountService({ store: createPostgresAccountStore(pools[i]), sender: { send: async (_c, m) => void sent.push(m) } });
const lastCode = () => (sent.filter((m) => m.kind === "code").at(-1) as { code: string }).code;

async function newDriver(contact: Contact, truck = DRY_VAN) {
  const api = replica(0);
  const { challengeId } = await api.requestSignInCode(contact);
  const result = await api.verifySignIn(challengeId, lastCode());
  if (result.status !== "new") throw new Error("expected a new contact");
  const signedUp = await api.signUp(result.signupToken);
  if (signedUp.status !== "signedIn") throw new Error("expected a session");
  return { token: signedUp.token, account: await api.saveTruck(signedUp.account.id, truck) };
}
async function joinToken(accountId: string, contact: Contact) {
  const api = replica(0);
  const { challengeId } = await api.requestJoin(await accountOf(accountId), contact);
  const result = await api.verifyJoin(accountId, challengeId, lastCode());
  if (result.status !== "confirm") throw new Error("expected a second account");
  return result.joinToken;
}
const accountOf = async (id: string) => ({ id, contacts: [], truck: null });
const count = async (table: string) => Number((await pool.query(`SELECT count(*) AS n FROM ${table}`)).rows[0].n);
const fulfilled = (r: PromiseSettledResult<unknown>[]) => r.filter((x) => x.status === "fulfilled").length;

describe("migrations", () => {
  it("TC-A-124 running them again, even twice at once, changes nothing [FR-M-01]", async () => {
    expect(await Promise.all([migrate(pools[0]), migrate(pools[1])])).toEqual([[], []]);
  });

  it("TC-A-125 a failing migration leaves nothing behind, and an edited one is refused [FR-M-01]", async () => {
    const all = loadMigrations();
    const bad = { name: "9999_bad.sql", sql: "CREATE TABLE half_done (id int); SELECT * FROM missing_table;" };
    await expect(migrate(pool, [...all, bad])).rejects.toThrow("missing_table");
    expect((await pool.query("SELECT to_regclass('half_done') AS t")).rows[0].t).toBeNull();
    await expect(migrate(pool, [{ ...all[0], sql: `${all[0].sql} ` }])).rejects.toThrow("was edited");
    expect(await migrate(pool)).toEqual([]);
  });
});

describe("two API replicas on one database", () => {
  it("TC-A-126 two accounts joining each other end as one [FR-M-01]", async () => {
    for (let round = 0; round < 10; round++) {
      await resetTestStore();
      const a = await newDriver(PHONE);
      const b = await newDriver(EMAIL, TANKER);
      const [ta, tb] = [await joinToken(a.account.id, EMAIL), await joinToken(b.account.id, PHONE)];
      const results = await Promise.allSettled([
        replica(0).confirmJoin(a.account.id, ta, "this"),
        replica(1).confirmJoin(b.account.id, tb, "this"),
      ]);
      expect(fulfilled(results)).toBe(1);
      const owners = (await pool.query("SELECT DISTINCT user_id FROM auth_identities")).rows;
      expect(owners).toHaveLength(1);
      const open = (await pool.query("SELECT id, truck FROM users WHERE joined_into IS NULL")).rows;
      expect(open).toEqual([{ id: owners[0].user_id, truck: expect.any(Object) }]);
    }
  });

  it("TC-A-127 a code or sign-up used twice at once works once [FR-M-01]", async () => {
    for (let round = 0; round < 10; round++) {
      await resetTestStore();
      const { challengeId } = await replica(0).requestSignInCode(PHONE);
      const code = lastCode();
      const tries = await Promise.allSettled([0, 1, 0, 1].map((i) => replica(i).verifySignIn(challengeId, code)));
      expect(fulfilled(tries)).toBe(1);
      const won = tries.find((t) => t.status === "fulfilled") as PromiseFulfilledResult<{ signupToken: string }>;
      const signups = await Promise.allSettled([0, 1].map((i) => replica(i).signUp(won.value.signupToken)));
      expect(fulfilled(signups)).toBe(1);
      expect(await count("users")).toBe(1);
    }
  });

  it("TC-A-128 wrong guesses made at once are all counted, so the code is spent [FR-M-01]", async () => {
    const { challengeId } = await replica(0).requestSignInCode(PHONE);
    const code = lastCode();
    const wrong = code === "000000" ? "111111" : "000000";
    await Promise.allSettled([0, 1, 0, 1, 0].map((i) => replica(i).verifySignIn(challengeId, wrong)));
    await expect(replica(1).verifySignIn(challengeId, code)).rejects.toMatchObject({ code: "CODE_EXPIRED" });
  });

  it("TC-A-129 the hourly message cap holds when requests arrive at once [FR-M-01]", async () => {
    await Promise.allSettled(Array.from({ length: 9 }, (_, i) => replica(i % 2).requestSignInCode(PHONE)));
    expect(await count("auth_sends")).toBeLessThanOrEqual(MAX_CODES_PER_HOUR);
  });
});

describe("what is stored", () => {
  it("TC-A-130 accounts survive a restart, with the same truck details [FR-M-01]", async () => {
    const { token } = await newDriver(PHONE, TANKER);
    const fresh = testPool();
    try {
      const api = createAccountService({ store: createPostgresAccountStore(fresh), sender: { send: async () => undefined } });
      expect(await api.authenticate(token)).toMatchObject({ contacts: [PHONE], truck: TANKER });
    } finally {
      await fresh.end();
    }
  });

  it("TC-A-131 no code or token is stored readably [FR-M-01]", async () => {
    const { token } = await newDriver(PHONE);
    const api = replica(0);
    const { challengeId } = await api.requestSignInCode(EMAIL);
    const result = await api.verifySignIn(challengeId, lastCode());
    await api.requestSignInCode(EMAIL);
    const dump = JSON.stringify(
      await Promise.all(["auth_challenges", "auth_tickets", "sessions"].map(async (t) => (await pool.query(`SELECT * FROM ${t}`)).rows))
    );
    expect(dump).toContain(EMAIL.to); // the dump really has the rows
    for (const secret of [token, (result as { signupToken: string }).signupToken, `"${lastCode()}"`]) expect(dump).not.toContain(secret);
  });

  it("TC-A-132 expired codes, tokens, sessions and send counts are purged; live ones and accounts stay [FR-M-01]", async () => {
    await newDriver(PHONE);
    await replica(0).requestSignInCode(EMAIL);
    const store = createPostgresAccountStore(pool);
    await store.purgeExpired();
    expect([await count("auth_challenges"), await count("sessions"), await count("auth_sends")]).toEqual([1, 1, 2]);
    await store.purgeExpired(Date.now() + 31 * 24 * 3_600_000);
    expect([await count("auth_challenges"), await count("sessions"), await count("auth_sends")]).toEqual([0, 0, 0]);
    expect(await count("users")).toBe(1);
  });

  it("TC-A-133 damaged truck details or a lost database give an error, never a guess or a leak [FR-M-01]", async () => {
    const { token } = await newDriver(PHONE);
    await pool.query(`UPDATE users SET truck = truck || '{"heightM": -1}'`);
    await expect(replica(0).authenticate(token)).rejects.toThrow();

    const password = fakeSecret();
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const url = `postgres://app:${password}@127.0.0.1:1/truckbeez_test`;
    const gone = createPool(new Secret("DATABASE_URL", url));
    const accounts = createAccountService({ store: createPostgresAccountStore(gone), sender: { send: async () => undefined } });
    const res = await request(createApp(loadConfig({ APP_ENV: "unit", DATABASE_URL: url }), { accounts })).post("/api/auth/code/request").send(PHONE);
    expect([res.status, res.body.error.code]).toEqual([500, "INTERNAL_ERROR"]);
    expect(JSON.stringify([res.body, log.mock.calls])).not.toContain(password);
    log.mockRestore();
    await gone.end();
  });
});
