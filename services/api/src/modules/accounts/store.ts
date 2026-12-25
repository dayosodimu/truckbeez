import type { Contact, TruckProfile } from "@truckbeez/shared";

/** What the account service needs from storage: PostgreSQL, or memory for unit tests. */

export interface AccountRow {
  id: string;
  truck: TruckProfile | null;
  /** Set once this account was joined into another. It can't be opened any more. */
  joinedInto?: string;
}

export interface ChallengeRow {
  id: string;
  /** A code only works for the action it was sent for. */
  purpose: "signIn" | "join" | "recovery";
  contact: Contact;
  codeHash: string;
  attempts: number;
  expiresAt: number;
  /** join: the signed-in account that asked. */
  accountId?: string;
  /** recovery: the contact the driver lost. */
  lost?: Contact;
}

export type TicketRow = { hash: string; expiresAt: number } & (
  | { kind: "signup"; contact: Contact }
  | { kind: "join"; contact: Contact; accountId: string; otherId: string; trucks: string }
);

export interface SessionRow {
  hash: string;
  accountId: string;
  expiresAt: number;
}

export interface RecoveryRow {
  reference: string;
  lost: Contact;
  newContact: Contact;
  /** Undefined when no account matched. Support sees that; the person asking never does. */
  accountId?: string;
  cancelHash: string;
  createdAt: number;
  readyAt: number;
  status: "pending" | "approved" | "rejected" | "cancelled";
  signedInDuringHold: boolean;
  noticesFailed: boolean;
  reviewer?: string;
  closedAt?: number;
}

export interface AccountTx {
  getAccount(id: string): Promise<AccountRow | undefined>;
  putAccount(row: AccountRow): Promise<void>;
  ownerOf(contact: Contact): Promise<string | undefined>;
  contactsOf(accountId: string): Promise<Contact[]>;
  putContact(contact: Contact, accountId: string): Promise<void>;
  removeContact(contact: Contact): Promise<void>;
  getChallenge(id: string): Promise<ChallengeRow | undefined>;
  putChallenge(row: ChallengeRow): Promise<void>;
  deleteChallenge(id: string): Promise<void>;
  getTicket(hash: string): Promise<TicketRow | undefined>;
  putTicket(row: TicketRow): Promise<void>;
  deleteTicket(hash: string): Promise<void>;
  getSession(hash: string): Promise<SessionRow | undefined>;
  putSession(row: SessionRow): Promise<void>;
  revokeSessions(accountId: string): Promise<void>;
  getRecovery(reference: string): Promise<RecoveryRow | undefined>;
  putRecovery(row: RecoveryRow): Promise<void>;
  findRecoveryByCancelHash(hash: string): Promise<RecoveryRow | undefined>;
  pendingRecoveries(accountId: string): Promise<RecoveryRow[]>;
  /** Oldest first. */
  listRecoveries(): Promise<RecoveryRow[]>;
  /** Codes sent to this contact since `since`, to cap messages per phone or email. */
  countSends(contact: Contact, since: number): Promise<number>;
  recordSend(contact: Contact, at: number): Promise<void>;
}

export interface AccountStore {
  /**
   * All or nothing, as if one at a time: a join must never be half done. A throw undoes every
   * write. `work` may run more than once, so it must have no effects outside `tx`.
   */
  transaction<T>(work: (tx: AccountTx) => Promise<T>): Promise<T>;
}
