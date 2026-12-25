import type { Contact } from "@truckbeez/shared";
import type { AccountRow, AccountStore, AccountTx, ChallengeRow, RecoveryRow, SessionRow, TicketRow } from "./store.js";

const key = (c: Contact) => `${c.channel}:${c.to}`;

const emptyState = () => ({
  accounts: new Map<string, AccountRow>(),
  contacts: new Map<string, { contact: Contact; accountId: string }>(),
  challenges: new Map<string, ChallengeRow>(),
  tickets: new Map<string, TicketRow>(),
  sessions: new Map<string, SessionRow>(),
  recoveries: new Map<string, RecoveryRow>(),
  sends: new Map<string, number[]>(),
});

/** Tests and local development only: everything is lost on restart. */
export function createMemoryAccountStore(): AccountStore {
  let state = emptyState();
  let queue: Promise<unknown> = Promise.resolve();

  const txOn = (s: typeof state): AccountTx => ({
    getAccount: async (id) => structuredClone(s.accounts.get(id)),
    putAccount: async (row) => void s.accounts.set(row.id, structuredClone(row)),
    ownerOf: async (c) => s.contacts.get(key(c))?.accountId,
    contactsOf: async (id) => [...s.contacts.values()].filter((v) => v.accountId === id).map((v) => ({ ...v.contact })),
    putContact: async (contact, accountId) => void s.contacts.set(key(contact), { contact, accountId }),
    removeContact: async (c) => void s.contacts.delete(key(c)),
    getChallenge: async (id) => structuredClone(s.challenges.get(id)),
    putChallenge: async (row) => void s.challenges.set(row.id, structuredClone(row)),
    deleteChallenge: async (id) => void s.challenges.delete(id),
    getTicket: async (hash) => structuredClone(s.tickets.get(hash)),
    putTicket: async (row) => void s.tickets.set(row.hash, structuredClone(row)),
    deleteTicket: async (hash) => void s.tickets.delete(hash),
    getSession: async (hash) => structuredClone(s.sessions.get(hash)),
    putSession: async (row) => void s.sessions.set(row.hash, structuredClone(row)),
    revokeSessions: async (id) => {
      for (const [hash, row] of s.sessions) if (row.accountId === id) s.sessions.delete(hash);
    },
    getRecovery: async (ref) => structuredClone(s.recoveries.get(ref)),
    putRecovery: async (row) => void s.recoveries.set(row.reference, structuredClone(row)),
    findRecoveryByCancelHash: async (hash) => structuredClone([...s.recoveries.values()].find((r) => r.cancelHash === hash)),
    pendingRecoveries: async (id) => structuredClone([...s.recoveries.values()].filter((r) => r.accountId === id && r.status === "pending")),
    listRecoveries: async () => structuredClone([...s.recoveries.values()].sort((a, b) => a.createdAt - b.createdAt)),
    countSends: async (c, since) => (s.sends.get(key(c)) ?? []).filter((t) => t > since).length,
    recordSend: async (c, at) => void s.sends.set(key(c), [...(s.sends.get(key(c)) ?? []), at]),
  });

  return {
    transaction(work) {
      const run = queue.then(async () => {
        const draft = structuredClone(state);
        const result = await work(txOn(draft));
        state = draft; // only reached when nothing threw
        return result;
      });
      queue = run.catch(() => undefined);
      return run;
    },
  };
}
