// Driver accounts (FR-M-01, BR-3): one account per driver, however they sign in.
import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import {
  ACCOUNT_MESSAGES as M,
  CODE_TTL_SECONDS,
  type Account,
  type ApiErrorCode,
  type CodeSent,
  type Contact,
  type JoinResult,
  type KeepTruck,
  type RecoveryReceived,
  type SignInResult,
  type TruckProfile,
} from "@truckbeez/shared";
import type { AccountStore, AccountTx, ChallengeRow, RecoveryRow, TicketRow } from "./store.js";

export type AccountMessage =
  | { kind: "code"; purpose: ChallengeRow["purpose"]; code: string }
  /** Sent to every contact on the account, so the real owner can stop a takeover. */
  | { kind: "recoveryNotice"; cancelToken: string; holdHours: number }
  /** The answer, to the new contact (screen 01m). A refusal never says whether an account exists. */
  | { kind: "recoveryResult"; reference: string; approved: boolean };

/** An SMS/email provider. Implementations must not log the message or the contact. */
export interface MessageSender {
  send(contact: Contact, message: AccountMessage): Promise<void>;
}

export class AccountError extends Error {
  constructor(
    readonly status: number,
    readonly code: ApiErrorCode,
    message: string
  ) {
    super(message);
  }
}

const HOUR = 3_600_000;
export const MAX_CODE_ATTEMPTS = 5;
export const MAX_CODES_PER_HOUR = 5;
const SESSION_MS = 30 * 24 * HOUR;
/** [Assumption] The wait before support may move an account. To be confirmed by the owner. */
export const RECOVERY_HOLD_HOURS = 72;
/** Open requests per account, so nobody can flood a driver with notices. */
const MAX_PENDING_RECOVERIES = 3;

export interface AccountServiceDeps {
  store: AccountStore;
  sender: MessageSender;
  now?: () => number;
  logger?: Pick<Console, "warn">;
}

export type AccountService = ReturnType<typeof createAccountService>;

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const newToken = () => randomBytes(32).toString("base64url");
const sameContact = (a: Contact, b: Contact) => a.channel === b.channel && a.to === b.to;

/** Equal details compare equal whatever the key order or the order hazmat was picked in. */
export function truckFingerprint(truck: TruckProfile | null): string {
  if (!truck) return "none";
  const sorted = Object.entries(truck)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => [k, Array.isArray(v) ? [...v].sort() : v])
    .sort(([a], [b]) => (String(a) < String(b) ? -1 : 1));
  return JSON.stringify(sorted);
}

export function createAccountService({ store, sender, now = Date.now, logger = console }: AccountServiceDeps) {
  const view = async (tx: AccountTx, id: string): Promise<Account> => {
    const row = await tx.getAccount(id);
    if (!row || row.joinedInto) throw new AccountError(401, "UNAUTHORIZED", M.unauthorized);
    return { id, contacts: await tx.contactsOf(id), truck: row.truck };
  };

  const openSession = async (tx: AccountTx, accountId: string) => {
    const token = newToken();
    await tx.putSession({ hash: hash(token), accountId, expiresAt: now() + SESSION_MS });
    return token;
  };

  const sendCode = async (
    purpose: ChallengeRow["purpose"],
    contact: Contact,
    extra: Pick<ChallengeRow, "accountId" | "lost"> = {}
  ): Promise<CodeSent> => {
    const id = randomUUID();
    const code = String(randomInt(1_000_000)).padStart(6, "0");
    await store.transaction(async (tx) => {
      if ((await tx.countSends(contact, now() - HOUR)) >= MAX_CODES_PER_HOUR) {
        throw new AccountError(429, "RATE_LIMITED", M.rateLimited);
      }
      await tx.recordSend(contact, now());
      const expiresAt = now() + CODE_TTL_SECONDS * 1000;
      await tx.putChallenge({ id, purpose, contact, codeHash: hash(`${id}:${code}`), attempts: 0, expiresAt, ...extra });
    });
    try {
      await sender.send(contact, { kind: "code", purpose, code });
    } catch {
      throw new AccountError(502, "CODE_NOT_SENT", M.codeNotSent);
    }
    return { challengeId: id, expiresInSeconds: CODE_TTL_SECONDS };
  };

  /**
   * Checks a code and uses it up, in its own transaction: a wrong guess has to stay counted
   * even though the caller gets an error.
   */
  const useCode = async (purpose: ChallengeRow["purpose"], id: string, code: string, accountId?: string) => {
    const result = await store.transaction(async (tx): Promise<ChallengeRow | "expired" | "wrong"> => {
      const c = await tx.getChallenge(id);
      if (!c || c.purpose !== purpose || c.accountId !== accountId || now() >= c.expiresAt) return "expired";
      if (timingSafeEqual(Buffer.from(c.codeHash), Buffer.from(hash(`${id}:${code}`)))) {
        await tx.deleteChallenge(id);
        return c;
      }
      if (c.attempts + 1 >= MAX_CODE_ATTEMPTS) await tx.deleteChallenge(id);
      else await tx.putChallenge({ ...c, attempts: c.attempts + 1 });
      return "wrong";
    });
    if (result === "expired") throw new AccountError(400, "CODE_EXPIRED", M.codeExpired);
    if (result === "wrong") throw new AccountError(400, "CODE_WRONG", M.codeWrong);
    return result;
  };

  const takeTicket = async <K extends TicketRow["kind"]>(tx: AccountTx, kind: K, token: string) => {
    const ticket = await tx.getTicket(hash(token));
    if (!ticket || ticket.kind !== kind || now() >= ticket.expiresAt) return undefined;
    return ticket as Extract<TicketRow, { kind: K }>;
  };

  const pendingFor = async (tx: AccountTx, accountId: string) =>
    (await tx.listRecoveries()).filter((r) => r.accountId === accountId && r.status === "pending");

  const closeRecovery = (tx: AccountTx, row: RecoveryRow, status: RecoveryRow["status"], reviewer?: string) =>
    tx.putRecovery({ ...row, status, reviewer, closedAt: now() });

  /** The decision is already saved, so a failed message is logged for support, not returned as an error. */
  const sendResult = async ({ newContact, reference }: RecoveryRow, approved: boolean) => {
    try {
      await sender.send(newContact, { kind: "recoveryResult", reference, approved });
    } catch {
      logger.warn(JSON.stringify({ msg: "recovery result not sent", reference }));
    }
  };

  return {
    // --- Sign in -----------------------------------------------------------------------------
    requestSignInCode: (contact: Contact) => sendCode("signIn", contact),

    async verifySignIn(challengeId: string, code: string): Promise<SignInResult> {
      const { contact } = await useCode("signIn", challengeId, code);
      return store.transaction(async (tx) => {
        const accountId = await tx.ownerOf(contact);
        if (!accountId) {
          const signupToken = newToken();
          await tx.putTicket({ kind: "signup", hash: hash(signupToken), contact, expiresAt: now() + CODE_TTL_SECONDS * 1000 });
          return { status: "new", signupToken };
        }
        // Not cancelled outright: a thief holding a stolen phone can sign in too. Support decides.
        for (const r of await pendingFor(tx, accountId)) await tx.putRecovery({ ...r, signedInDuringHold: true });
        return { status: "signedIn", token: await openSession(tx, accountId), account: await view(tx, accountId) };
      });
    },

    /** The driver said "I'm new here" (01h). */
    signUp: (signupToken: string): Promise<SignInResult> =>
      store.transaction(async (tx) => {
        const ticket = await takeTicket(tx, "signup", signupToken);
        if (!ticket || (await tx.ownerOf(ticket.contact))) throw new AccountError(400, "CODE_EXPIRED", M.codeExpired);
        await tx.deleteTicket(ticket.hash);
        const id = randomUUID();
        await tx.putAccount({ id, truck: null });
        await tx.putContact(ticket.contact, id);
        return { status: "signedIn", token: await openSession(tx, id), account: await view(tx, id) };
      }),

    /** The account a bearer token opens, or 401. */
    authenticate: (token: string): Promise<Account> =>
      store.transaction(async (tx) => {
        const session = await tx.getSession(hash(token));
        if (!session || now() >= session.expiresAt) throw new AccountError(401, "UNAUTHORIZED", M.unauthorized);
        return view(tx, session.accountId);
      }),

    saveTruck: (accountId: string, truck: TruckProfile): Promise<Account> =>
      store.transaction(async (tx) => {
        await view(tx, accountId);
        await tx.putAccount({ id: accountId, truck });
        return view(tx, accountId);
      }),

    // --- Join two accounts -------------------------------------------------------------------
    async requestJoin(account: Account, contact: Contact): Promise<CodeSent> {
      if (account.contacts.some((c) => sameContact(c, contact))) {
        throw new AccountError(409, "ALREADY_LINKED", M.alreadyLinked);
      }
      return sendCode("join", contact, { accountId: account.id });
    },

    async verifyJoin(accountId: string, challengeId: string, code: string): Promise<JoinResult> {
      const { contact } = await useCode("join", challengeId, code, accountId);
      return store.transaction(async (tx) => {
        const mine = await view(tx, accountId);
        const otherId = await tx.ownerOf(contact);
        if (!otherId || otherId === accountId) {
          await tx.putContact(contact, accountId);
          return { status: "linked", account: await view(tx, accountId) };
        }
        const other = await view(tx, otherId);
        const joinToken = newToken();
        const prints = [truckFingerprint(mine.truck), truckFingerprint(other.truck)];
        await tx.putTicket({
          kind: "join",
          hash: hash(joinToken),
          expiresAt: now() + CODE_TTL_SECONDS * 1000,
          contact,
          accountId,
          otherId,
          trucks: prints.join("|"),
        });
        return {
          status: "confirm",
          joinToken,
          thisTruck: mine.truck,
          otherTruck: other.truck,
          truckChoiceRequired: Boolean(mine.truck && other.truck && prints[0] !== prints[1]),
        };
      });
    },

    /** Moves everything into the signed-in account. All or nothing. */
    confirmJoin: (accountId: string, joinToken: string, keepTruck?: KeepTruck): Promise<Account> =>
      store.transaction(async (tx) => {
        const stale = new AccountError(409, "JOIN_STALE", M.joinStale);
        const ticket = await takeTicket(tx, "join", joinToken);
        if (!ticket || ticket.accountId !== accountId || (await tx.ownerOf(ticket.contact)) !== ticket.otherId) throw stale;
        const mine = await view(tx, accountId);
        const other = await view(tx, ticket.otherId);
        const prints = [truckFingerprint(mine.truck), truckFingerprint(other.truck)];
        // The driver chose from details that have since changed: never keep a truck they didn't see.
        if (prints.join("|") !== ticket.trucks) throw stale;

        let truck = mine.truck ?? other.truck;
        if (mine.truck && other.truck && prints[0] !== prints[1]) {
          // Never guessed: the wrong height or hazmat load means an unsafe route (non-negotiable #2).
          if (!keepTruck) throw new AccountError(409, "TRUCK_CHOICE_REQUIRED", M.truckChoiceRequired);
          truck = keepTruck === "this" ? mine.truck : other.truck;
        }

        await tx.deleteTicket(ticket.hash);
        for (const c of other.contacts) await tx.putContact(c, accountId);
        await tx.putAccount({ id: accountId, truck });
        await tx.putAccount({ id: other.id, truck: null, joinedInto: accountId });
        await tx.revokeSessions(other.id);
        // The driver just proved they can get into both, so neither needs recovering.
        for (const id of [accountId, other.id])
          for (const r of await pendingFor(tx, id)) await closeRecovery(tx, r, "cancelled");
        return view(tx, accountId);
      }),

    // --- Lost phone or email -----------------------------------------------------------------
    async startRecovery(lost: Contact, newContact: Contact): Promise<CodeSent> {
      if (sameContact(lost, newContact)) throw new AccountError(400, "INVALID_REQUEST", M.sameContact);
      return sendCode("recovery", newContact, { lost });
    },

    async submitRecovery(challengeId: string, code: string): Promise<RecoveryReceived> {
      const { contact: newContact, lost } = await useCode("recovery", challengeId, code);
      const reference = `TB-${randomBytes(5).toString("hex").toUpperCase()}`;
      const cancelToken = newToken();
      const notify = await store.transaction(async (tx) => {
        const accountId = await tx.ownerOf(lost!);
        if (accountId && (await pendingFor(tx, accountId)).length >= MAX_PENDING_RECOVERIES) return [];
        await tx.putRecovery({
          reference,
          lost: lost!,
          newContact,
          accountId,
          cancelHash: hash(cancelToken),
          createdAt: now(),
          readyAt: now() + RECOVERY_HOLD_HOURS * HOUR,
          status: "pending",
          signedInDuringHold: false,
          noticesFailed: false,
        });
        return accountId ? tx.contactsOf(accountId) : [];
      });
      // Not awaited: a slower answer would reveal that the account exists.
      void Promise.allSettled(
        notify.map((c) => sender.send(c, { kind: "recoveryNotice", cancelToken, holdHours: RECOVERY_HOLD_HOURS }))
      ).then(async (results) => {
        if (!results.some((r) => r.status === "rejected")) return;
        logger.warn(JSON.stringify({ msg: "recovery notice not sent", reference }));
        await store.transaction(async (tx) => {
          const row = await tx.getRecovery(reference);
          if (row) await tx.putRecovery({ ...row, noticesFailed: true });
        });
      });
      return { reference, holdHours: RECOVERY_HOLD_HOURS };
    },

    /** "This wasn't me", from the notice. */
    cancelRecovery: (cancelToken: string): Promise<void> =>
      store.transaction(async (tx) => {
        const row = (await tx.listRecoveries()).find((r) => r.cancelHash === hash(cancelToken));
        if (!row) throw new AccountError(404, "NOT_FOUND", M.notFound);
        if (row.status !== "pending") throw new AccountError(409, "RECOVERY_CLOSED", M.recoveryClosed);
        await closeRecovery(tx, row, "cancelled");
      }),

    /** Support's queue. The cancel hash stays inside. */
    listRecoveries: () =>
      store.transaction(async (tx) =>
        (await tx.listRecoveries())
          .sort((a, b) => a.createdAt - b.createdAt)
          .map(({ cancelHash: _hidden, ...row }) => ({ ...row, accountFound: Boolean(row.accountId) }))
      ),

    async rejectRecovery(reference: string, reviewer: string): Promise<void> {
      const closed = await store.transaction(async (tx) => {
        const row = await tx.getRecovery(reference);
        if (!row) throw new AccountError(404, "NOT_FOUND", M.notFound);
        if (row.status !== "pending") throw new AccountError(409, "RECOVERY_CLOSED", M.recoveryClosed);
        await closeRecovery(tx, row, "rejected", reviewer);
        return row;
      });
      await sendResult(closed, false);
    },

    /** Swaps the lost contact for the new one and signs the account out everywhere. */
    async approveRecovery(reference: string, reviewer: string, signInChecked = false): Promise<void> {
      const closed = await store.transaction(async (tx) => {
        const row = await tx.getRecovery(reference);
        if (!row) throw new AccountError(404, "NOT_FOUND", M.notFound);
        if (row.status !== "pending") throw new AccountError(409, "RECOVERY_CLOSED", M.recoveryClosed);
        const { accountId } = row;
        if (!accountId || (await tx.ownerOf(row.lost)) !== accountId) {
          throw new AccountError(409, "RECOVERY_NO_ACCOUNT", M.recoveryNoAccount);
        }
        if (now() < row.readyAt) throw new AccountError(409, "RECOVERY_NOT_READY", M.recoveryNotReady);
        if (row.signedInDuringHold && !signInChecked) {
          throw new AccountError(409, "RECOVERY_SIGN_IN_CHECK", M.recoverySignIn);
        }
        const newOwner = await tx.ownerOf(row.newContact);
        if (newOwner && newOwner !== accountId) throw new AccountError(409, "CONTACT_IN_USE", M.contactInUse);

        await tx.removeContact(row.lost);
        await tx.putContact(row.newContact, accountId);
        await tx.revokeSessions(accountId);
        for (const other of await pendingFor(tx, accountId))
          if (other.reference !== reference) await closeRecovery(tx, other, "rejected", reviewer);
        await closeRecovery(tx, row, "approved", reviewer);
        return row;
      });
      await sendResult(closed, true);
    },
  };
}
