/**
 * Driver accounts: joining two accounts and recovering a lost phone or email.
 * Traceability: FR-M-01, BR-3, TC-A-101 to TC-A-123.
 * Runs in memory (npm test) and on PostgreSQL (npm run test:db).
 */
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Contact, TruckProfile } from "@truckbeez/shared";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import {
  createAccountService,
  MAX_CODE_ATTEMPTS,
  MAX_CODES_PER_HOUR,
  RECOVERY_HOLD_HOURS,
  truckFingerprint,
  type AccountMessage,
} from "../src/modules/accounts/service.js";
import { createTestStore, resetTestStore } from "./helpers/accountStore.js";
import { fakeSecret } from "./helpers/fakeSecrets.js";
import { DRY_VAN } from "./helpers/here.js";

const PHONE: Contact = { channel: "phone", to: "+12125550142" };
const PHONE_2: Contact = { channel: "phone", to: "+12125550177" };
const EMAIL: Contact = { channel: "email", to: "driver@example.com" };
const TANKER: TruckProfile = { ...DRY_VAN, heightM: 3.81, hazmatClasses: [3] };
const HOUR = 3_600_000;

function setup({ supportKey = fakeSecret() as string | null } = {}) {
  let time = 1_800_000_000_000;
  const outbox: { contact: Contact; message: AccountMessage }[] = [];
  const failing = new Set<string>();
  const logger = { warn: vi.fn() };
  const accounts = createAccountService({
    store: createTestStore(),
    sender: {
      send: async (contact, message) => {
        if (failing.has(contact.to)) throw new Error("provider down");
        outbox.push({ contact, message });
      },
    },
    now: () => time,
    logger,
  });
  const config = loadConfig({ APP_ENV: "unit", ...(supportKey ? { SUPPORT_API_KEY: supportKey } : {}) });
  // A fresh app per call keeps the per-address limit out of the way; accounts live in the service.
  const call = (method: "get" | "post" | "put", path: string, body?: object, token?: string) => {
    const r = request(createApp(config, { accounts }))[method](`/api${path}`);
    if (token) r.set("Authorization", `Bearer ${token}`);
    return body ? r.send(body) : r;
  };
  const lastCode = () => {
    const m = outbox.filter((o) => o.message.kind === "code").at(-1)!.message;
    return m.kind === "code" ? m.code : "";
  };
  const wrong = () => (lastCode() === "000000" ? "111111" : "000000");
  const signIn = async (contact: Contact) => {
    const { challengeId } = (await call("post", "/auth/code/request", contact)).body;
    return (await call("post", "/auth/code/verify", { challengeId, code: lastCode() })).body;
  };
  const newDriver = async (contact: Contact, truck?: TruckProfile) => {
    const { signupToken } = await signIn(contact);
    const { token } = (await call("post", "/auth/signup", { signupToken })).body as { token: string };
    if (truck) expect((await call("put", "/me/truck", { truck }, token)).status).toBe(200);
    return token;
  };
  const verifyJoin = async (token: string, contact: Contact) => {
    const { challengeId } = (await call("post", "/me/join/request", contact, token)).body;
    return call("post", "/me/join/verify", { challengeId, code: lastCode() }, token);
  };
  const recover = async (lost: Contact, newContact: Contact) => {
    const { challengeId } = (await call("post", "/auth/recovery/start", { lost, newContact })).body;
    return call("post", "/auth/recovery/submit", { challengeId, code: lastCode() });
  };
  const decide = (ref: string, what: "approve" | "reject", extra = {}) =>
    call("post", `/support/recoveries/${ref}/${what}`, { reviewer: "Sam", ...extra }, supportKey ?? undefined);
  const notices = () => outbox.filter((o) => o.message.kind === "recoveryNotice");
  return {
    accounts, call, lastCode, wrong, signIn, newDriver, verifyJoin, recover, decide, notices, outbox, failing, logger, supportKey,
    advance: (ms: number) => void (time += ms),
  };
}

beforeEach(resetTestStore);
afterEach(() => vi.restoreAllMocks());

describe("sign-in codes", () => {
  it("TC-A-101 a new contact makes no account until the driver says they're new [FR-M-01]", async () => {
    const t = setup();
    expect(await t.signIn(PHONE)).toEqual({ status: "new", signupToken: expect.any(String) });
    expect((await t.signIn(PHONE)).status).toBe("new");
    await t.newDriver(PHONE);
    expect((await t.signIn(PHONE)).status).toBe("signedIn");
  });

  it("TC-A-102 a code expires after 10 minutes and works once [FR-M-01]", async () => {
    const t = setup();
    const first = (await t.call("post", "/auth/code/request", PHONE)).body;
    t.advance(10 * 60_000);
    const late = await t.call("post", "/auth/code/verify", { challengeId: first.challengeId, code: t.lastCode() });
    expect([late.status, late.body.error.code]).toEqual([400, "CODE_EXPIRED"]);
    const second = (await t.call("post", "/auth/code/request", PHONE)).body;
    const body = { challengeId: second.challengeId, code: t.lastCode() };
    expect((await t.call("post", "/auth/code/verify", body)).status).toBe(200);
    expect((await t.call("post", "/auth/code/verify", body)).body.error.code).toBe("CODE_EXPIRED");
  });

  it("TC-A-103 wrong guesses are counted, then the right code stops working too [FR-M-01]", async () => {
    const t = setup();
    const { challengeId } = (await t.call("post", "/auth/code/request", PHONE)).body;
    for (let i = 0; i < MAX_CODE_ATTEMPTS; i++) {
      const res = await t.call("post", "/auth/code/verify", { challengeId, code: t.wrong() });
      expect(res.body.error.code).toBe("CODE_WRONG");
    }
    const res = await t.call("post", "/auth/code/verify", { challengeId, code: t.lastCode() });
    expect(res.body.error.code).toBe("CODE_EXPIRED");
  });

  it("TC-A-104 one phone or email gets a limited number of codes an hour [FR-M-01]", async () => {
    const t = setup();
    for (let i = 0; i < MAX_CODES_PER_HOUR; i++) expect((await t.call("post", "/auth/code/request", PHONE)).status).toBe(202);
    expect((await t.call("post", "/auth/code/request", PHONE)).status).toBe(429);
    expect((await t.call("post", "/auth/code/request", EMAIL)).status).toBe(202);
    t.advance(HOUR + 1);
    expect((await t.call("post", "/auth/code/request", PHONE)).status).toBe(202);
  });

  it("TC-A-105 bad input is refused without echoing it, and email case doesn't make a second account [FR-M-01]", async () => {
    const t = setup();
    const res = await t.call("post", "/auth/code/request", { channel: "phone", to: "555-01" });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).not.toContain("555-01");
    await t.newDriver(EMAIL);
    expect((await t.signIn({ channel: "email", to: "Driver@Example.com" })).status).toBe("signedIn");
  });

  it("TC-A-106 a failed send is reported, and /me needs a valid token [FR-M-01]", async () => {
    const t = setup();
    t.failing.add(PHONE.to);
    expect((await t.call("post", "/auth/code/request", PHONE)).body.error.code).toBe("CODE_NOT_SENT");
    expect((await t.call("get", "/me")).status).toBe(401);
    expect((await t.call("get", "/me", undefined, "nope")).status).toBe(401);
  });
});

describe("joining two accounts", () => {
  it("TC-A-107 an unused contact is added to the signed-in account [FR-M-01]", async () => {
    const t = setup();
    const token = await t.newDriver(PHONE, DRY_VAN);
    const res = await t.verifyJoin(token, EMAIL);
    expect(res.body).toMatchObject({ status: "linked", account: { contacts: [PHONE, EMAIL] } });
    expect((await t.signIn(EMAIL)).account.truck).toEqual(DRY_VAN);
    expect((await t.call("post", "/me/join/request", EMAIL, token)).body.error.code).toBe("ALREADY_LINKED");
  });

  it.each([
    ["this", DRY_VAN],
    ["other", TANKER],
  ] as const)("TC-A-108 keeping the truck from '%s' account leaves one account with both ways in [FR-M-01]", async (keepTruck, kept) => {
    const t = setup();
    const mine = await t.newDriver(PHONE, DRY_VAN);
    const theirs = await t.newDriver(EMAIL, TANKER);
    const { body } = await t.verifyJoin(mine, EMAIL);
    expect(body).toMatchObject({ status: "confirm", thisTruck: DRY_VAN, otherTruck: TANKER, truckChoiceRequired: true });
    // Nothing moves before the driver confirms.
    expect((await t.call("get", "/me", undefined, theirs)).body.truck).toEqual(TANKER);

    const res = await t.call("post", "/me/join/confirm", { joinToken: body.joinToken, keepTruck }, mine);
    expect(res.body).toMatchObject({ contacts: [PHONE, EMAIL], truck: kept });
    expect((await t.call("get", "/me", undefined, theirs)).status).toBe(401);
    const [a, b] = [await t.signIn(PHONE), await t.signIn(EMAIL)];
    expect(a.account).toEqual(b.account);
    // The confirmation can't be replayed.
    expect((await t.call("post", "/me/join/confirm", { joinToken: body.joinToken, keepTruck }, mine)).status).toBe(409);
  });

  it("TC-A-109 different trucks are never picked for the driver [FR-M-01]", async () => {
    const t = setup();
    const mine = await t.newDriver(PHONE, DRY_VAN);
    await t.newDriver(EMAIL, TANKER);
    const { joinToken } = (await t.verifyJoin(mine, EMAIL)).body;
    const res = await t.call("post", "/me/join/confirm", { joinToken }, mine);
    expect([res.status, res.body.error.code]).toEqual([409, "TRUCK_CHOICE_REQUIRED"]);
    expect((await t.signIn(EMAIL)).account.truck).toEqual(TANKER);
    // The same confirmation still works once they choose.
    expect((await t.call("post", "/me/join/confirm", { joinToken, keepTruck: "this" }, mine)).status).toBe(200);
  });

  it("TC-A-110 the only truck is kept without asking [FR-M-01]", async () => {
    const t = setup();
    const mine = await t.newDriver(PHONE);
    await t.newDriver(EMAIL, TANKER);
    const { body } = await t.verifyJoin(mine, EMAIL);
    expect(body.truckChoiceRequired).toBe(false);
    expect((await t.call("post", "/me/join/confirm", { joinToken: body.joinToken }, mine)).body.truck).toEqual(TANKER);
  });

  it("TC-A-111 a truck edited after the driver saw it stops the join [FR-M-01]", async () => {
    const t = setup();
    const mine = await t.newDriver(PHONE, DRY_VAN);
    const theirs = await t.newDriver(EMAIL, TANKER);
    const { joinToken } = (await t.verifyJoin(mine, EMAIL)).body;
    await t.call("put", "/me/truck", { truck: { ...TANKER, heightM: 4.2 } }, theirs);
    const res = await t.call("post", "/me/join/confirm", { joinToken, keepTruck: "other" }, mine);
    expect(res.body.error.code).toBe("JOIN_STALE");
    expect((await t.call("get", "/me", undefined, theirs)).status).toBe(200);
  });

  it("TC-A-112 codes and join tokens only work for the account and action they were made for [FR-M-01]", async () => {
    const t = setup();
    const mine = await t.newDriver(PHONE, DRY_VAN);
    const stranger = await t.newDriver(PHONE_2);
    await t.newDriver(EMAIL, TANKER);
    // A sign-in code can't join.
    const signIn = (await t.call("post", "/auth/code/request", EMAIL)).body;
    expect((await t.call("post", "/me/join/verify", { challengeId: signIn.challengeId, code: t.lastCode() }, mine)).status).toBe(400);
    // A join code can't sign in, or be used by someone else.
    const join = (await t.call("post", "/me/join/request", EMAIL, mine)).body;
    const proof = { challengeId: join.challengeId, code: t.lastCode() };
    expect((await t.call("post", "/auth/code/verify", proof)).status).toBe(400);
    expect((await t.call("post", "/me/join/verify", proof, stranger)).status).toBe(400);
    const { joinToken } = (await t.call("post", "/me/join/verify", proof, mine)).body;
    expect((await t.call("post", "/me/join/confirm", { joinToken, keepTruck: "this" }, stranger)).status).toBe(409);
  });

  it("TC-A-113 the same truck details match whatever order they were entered in [FR-M-01]", () => {
    const { heightM, ...rest } = DRY_VAN;
    expect(truckFingerprint({ ...rest, heightM, hazmatClasses: [3, 8] })).toBe(truckFingerprint({ ...DRY_VAN, hazmatClasses: [8, 3] }));
    expect(truckFingerprint(TANKER)).not.toBe(truckFingerprint(DRY_VAN));
  });
});

describe("two joins at once", () => {
  it("TC-A-121 two accounts joining each other end as one, never none [FR-M-01]", async () => {
    const t = setup();
    const a = await t.newDriver(PHONE, DRY_VAN);
    const b = await t.newDriver(EMAIL, TANKER);
    const fromA = (await t.verifyJoin(a, EMAIL)).body.joinToken;
    const fromB = (await t.verifyJoin(b, PHONE)).body.joinToken;
    const results = await Promise.all([
      t.call("post", "/me/join/confirm", { joinToken: fromA, keepTruck: "this" }, a),
      t.call("post", "/me/join/confirm", { joinToken: fromB, keepTruck: "this" }, b),
    ]);
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    const [viaPhone, viaEmail] = [await t.signIn(PHONE), await t.signIn(EMAIL)];
    expect(viaPhone.account).toEqual(viaEmail.account);
    expect(viaPhone.account.contacts).toHaveLength(2);
  });
});

describe("lost phone or email", () => {
  it("TC-A-114 the answer is the same whether or not the account exists [FR-M-01]", async () => {
    const t = setup();
    await t.newDriver(PHONE);
    const real = await t.recover(PHONE, EMAIL);
    const none = await t.recover(PHONE_2, EMAIL);
    for (const res of [real, none]) {
      expect(res.status).toBe(202);
      expect(res.body).toEqual({ reference: expect.stringMatching(/^TB-[0-9A-F]{10}$/), holdHours: RECOVERY_HOLD_HOURS });
    }
    expect(t.notices().map((n) => n.contact)).toEqual([PHONE]);
    expect((await t.call("get", "/support/recoveries", undefined, t.supportKey!)).body).toMatchObject([
      { accountFound: true }, { accountFound: false },
    ]);
  });

  it("TC-A-115 support can approve only after the wait; the new contact replaces the old and signs others out [FR-M-01]", async () => {
    const t = setup();
    const old = await t.newDriver(PHONE, TANKER);
    const { reference } = (await t.recover(PHONE, EMAIL)).body;
    t.advance(RECOVERY_HOLD_HOURS * HOUR - 1);
    expect((await t.decide(reference, "approve")).body.error.code).toBe("RECOVERY_NOT_READY");
    t.advance(1);
    expect((await t.decide(reference, "approve")).status).toBe(204);
    expect((await t.call("get", "/me", undefined, old)).status).toBe(401);
    expect((await t.signIn(EMAIL)).account).toMatchObject({ contacts: [EMAIL], truck: TANKER });
    expect((await t.signIn(PHONE)).status).toBe("new");
    expect((await t.decide(reference, "approve")).body.error.code).toBe("RECOVERY_CLOSED");
  });

  it("TC-A-116 the owner can stop it from the notice [FR-M-01]", async () => {
    const t = setup();
    await t.newDriver(PHONE);
    const { reference } = (await t.recover(PHONE, EMAIL)).body;
    const message = t.notices()[0].message as { cancelToken: string };
    expect((await t.call("post", "/auth/recovery/cancel", { cancelToken: message.cancelToken })).status).toBe(204);
    t.advance(RECOVERY_HOLD_HOURS * HOUR);
    expect((await t.decide(reference, "approve")).body.error.code).toBe("RECOVERY_CLOSED");
    expect((await t.signIn(PHONE)).status).toBe("signedIn");
  });

  it("TC-A-117 a sign-in during the wait has to be checked before approval [FR-M-01]", async () => {
    const t = setup();
    await t.newDriver(PHONE);
    const { reference } = (await t.recover(PHONE, EMAIL)).body;
    await t.signIn(PHONE);
    t.advance(RECOVERY_HOLD_HOURS * HOUR);
    expect((await t.decide(reference, "approve")).body.error.code).toBe("RECOVERY_SIGN_IN_CHECK");
    expect((await t.decide(reference, "approve", { signInChecked: true })).status).toBe(204);
  });

  it("TC-A-118 approval never takes a contact from another account, and rejecting changes nothing [FR-M-01]", async () => {
    const t = setup();
    await t.newDriver(PHONE);
    await t.newDriver(EMAIL, TANKER);
    const { reference } = (await t.recover(PHONE, EMAIL)).body;
    t.advance(RECOVERY_HOLD_HOURS * HOUR);
    expect((await t.decide(reference, "approve")).body.error.code).toBe("CONTACT_IN_USE");
    expect((await t.decide(reference, "reject")).status).toBe(204);
    expect((await t.signIn(PHONE)).status).toBe("signedIn");
    expect((await t.signIn(EMAIL)).account.truck).toEqual(TANKER);
  });

  it("TC-A-119 support endpoints need the key, and don't exist without one [FR-M-01]", async () => {
    const t = setup();
    expect((await t.call("get", "/support/recoveries")).status).toBe(401);
    expect((await t.call("get", "/support/recoveries", undefined, fakeSecret())).status).toBe(401);
    expect(JSON.stringify((await t.call("get", "/support/recoveries", undefined, t.supportKey!)).body)).toBe("[]");
    expect((await setup({ supportKey: null }).call("get", "/support/recoveries")).status).toBe(404);
  });

  it("TC-A-120 a notice that can't be sent is flagged to support, without logging the contact [FR-M-01]", async () => {
    const t = setup();
    await t.newDriver(PHONE);
    t.failing.add(PHONE.to);
    await t.recover(PHONE, EMAIL);
    await vi.waitFor(async () => {
      const [row] = (await t.call("get", "/support/recoveries", undefined, t.supportKey!)).body;
      expect(row.noticesFailed).toBe(true);
      expect(row).not.toHaveProperty("cancelHash");
    });
    expect(JSON.stringify(t.logger.warn.mock.calls)).not.toContain(PHONE.to);
  });
});

it("TC-A-122 the person asking gets the answer, and a failed message doesn't undo the decision [FR-M-01]", async () => {
  const t = setup();
  await t.newDriver(PHONE);
  const first = (await t.recover(PHONE, EMAIL)).body.reference;
  expect((await t.decide(first, "reject")).status).toBe(204);
  expect(t.outbox.at(-1)).toEqual({ contact: EMAIL, message: { kind: "recoveryResult", reference: first, approved: false } });
  const second = (await t.recover(PHONE, EMAIL)).body.reference;
  t.advance(RECOVERY_HOLD_HOURS * HOUR);
  t.failing.add(EMAIL.to);
  expect((await t.decide(second, "approve")).status).toBe(204);
  t.failing.clear();
  expect((await t.signIn(EMAIL)).status).toBe("signedIn");
});

it("TC-A-123 control characters in an id are refused, not a server error [FR-M-01]", async () => {
  const t = setup();
  const nul = String.fromCharCode(0);
  expect((await t.call("post", "/auth/code/verify", { challengeId: `a${nul}`, code: "123456" })).status).toBe(400);
  expect((await t.call("post", "/support/recoveries/TB-%00/approve", { reviewer: "Sam" }, t.supportKey!)).status).toBe(404);
  expect((await t.call("post", "/support/recoveries/TB-0123456789/approve", { reviewer: `S${nul}` }, t.supportKey!)).status).toBe(400);
});

it("BR-3 no account endpoint exists unless accounts are switched on", async () => {
  const res = await request(createApp(loadConfig({ APP_ENV: "unit" }))).post("/api/auth/code/request").send(PHONE);
  expect(res.status).toBe(404);
});
