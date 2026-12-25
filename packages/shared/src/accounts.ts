import { z } from "zod";
import { truckProfileSchema, type TruckProfile } from "./route.js";

/**
 * API contracts for driver accounts (FR-M-01, BR-3): code sign-in by phone or email, joining
 * two accounts into one, and recovering an account whose phone or email is lost.
 *
 * Owner decision, Dec 25, 2026: however a driver signs in, they get one and the same account.
 */

/** US numbers only at launch, stored as E.164 ("+12125550142"). */
const phoneSchema = z.string().regex(/^\+1[2-9]\d{2}[2-9]\d{6}$/, "Enter a US phone number with 10 digits.");
const emailSchema = z.string().trim().toLowerCase().max(254).email("Enter an email like name@example.com.");

export const contactSchema = z.discriminatedUnion("channel", [
  z.object({ channel: z.literal("phone"), to: phoneSchema }).strict(),
  z.object({ channel: z.literal("email"), to: emailSchema }).strict(),
]);
export type Contact = z.infer<typeof contactSchema>;

export const CODE_TTL_SECONDS = 600;

/** Ids and tokens we made: UUIDs and base64url. Nothing else can match, so nothing else gets through. */
const idSchema = z.string().regex(/^[\w-]{1,100}$/);
const codeSchema = z.string().regex(/^\d{6}$/, "Enter the 6-digit code.");

/** `POST /api/auth/code/request` and `POST /api/me/join/request`. */
export const codeRequestSchema = contactSchema;
/** `POST /api/auth/code/verify`, `POST /api/me/join/verify` and `POST /api/auth/recovery/submit`. */
export const codeVerifySchema = z.object({ challengeId: idSchema, code: codeSchema }).strict();
export const signupSchema = z.object({ signupToken: idSchema }).strict();
export const truckUpdateSchema = z.object({ truck: truckProfileSchema }).strict();

/** Which account's truck details survive a join: the signed-in one, or the one being joined. */
export const keepTruckSchema = z.enum(["this", "other"]);
export type KeepTruck = z.infer<typeof keepTruckSchema>;
export const joinConfirmSchema = z.object({ joinToken: idSchema, keepTruck: keepTruckSchema.optional() }).strict();

export const recoveryStartSchema = z.object({ lost: contactSchema, newContact: contactSchema }).strict();
export const recoveryCancelSchema = z.object({ cancelToken: idSchema }).strict();
export const recoveryDecisionSchema = z
  .object({
    /** The support person, for the record. */
    reviewer: z.string().trim().regex(/^\P{Cc}{1,100}$/u),
    /** Needed when someone signed in to the account during the hold: check who before approving. */
    signInChecked: z.boolean().optional(),
  })
  .strict();

export interface Account {
  id: string;
  /** Every verified way in. */
  contacts: Contact[];
  truck: TruckProfile | null;
}

export interface CodeSent {
  challengeId: string;
  expiresInSeconds: number;
}

export type SignInResult =
  | { status: "signedIn"; token: string; account: Account }
  /** No account has this contact yet: ask "New to TruckBeez?" before creating one (screen 01h). */
  | { status: "new"; signupToken: string };

export type JoinResult =
  /** Nobody else used this contact, so it was added to the signed-in account. */
  | { status: "linked"; account: Account }
  /** The contact opens another account. Nothing changes until the driver confirms (screen 01j). */
  | {
      status: "confirm";
      joinToken: string;
      thisTruck: TruckProfile | null;
      otherTruck: TruckProfile | null;
      /** True when both have truck details and they differ, so `keepTruck` is required. */
      truckChoiceRequired: boolean;
    };

/** The same answer whether or not an account matched, so it can't be used to look drivers up. */
export interface RecoveryReceived {
  reference: string;
  holdHours: number;
}

export const ACCOUNT_MESSAGES = {
  invalidRequest: "Check the details and try again.",
  rateLimited: "Too many tries. Wait a few minutes and try again.",
  codeWrong: "That code doesn't match. Check it, or send a new one.",
  codeExpired: "That code has expired. Send a new one.",
  codeNotSent: "We couldn't send the code. Try again.",
  unauthorized: "Log in to continue.",
  alreadyLinked: "That's already on your account.",
  truckChoiceRequired: "Pick which truck details to keep.",
  joinStale: "Something changed on one of the accounts. Start again to see the latest details.",
  sameContact: "Use a phone or email that's different from the one you lost.",
  notFound: "Not found.",
  recoveryNotReady: "The waiting time isn't over yet.",
  recoveryClosed: "This request is already closed.",
  recoveryNoAccount: "No account matches the lost phone or email.",
  recoverySignIn: "Someone signed in during the wait. Check who before approving.",
  contactInUse: "The new phone or email already opens another account.",
} as const;
