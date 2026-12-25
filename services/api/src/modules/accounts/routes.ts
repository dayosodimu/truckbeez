import { createHash, timingSafeEqual } from "node:crypto";
import { Router, type Request, type RequestHandler, type Response } from "express";
import type { z } from "zod";
import {
  ACCOUNT_MESSAGES as M,
  codeRequestSchema,
  codeVerifySchema,
  joinConfirmSchema,
  recoveryCancelSchema,
  recoveryDecisionSchema,
  recoveryStartSchema,
  signupSchema,
  truckUpdateSchema,
  type Account,
} from "@truckbeez/shared";
import { createRateLimiter } from "../../rateLimit.js";
import { invalidRequestDetails, sendError } from "../../routing/router.js";
import type { Secret } from "../../secrets.js";
import { AccountError, type AccountService } from "./service.js";

const REQUESTS_PER_MINUTE = 30;

const bearer = (req: Request) => /^Bearer (\S+)$/.exec(req.get("authorization") ?? "")?.[1];
const digest = (value: string) => createHash("sha256").update(value).digest();

/** FR-M-01 / BR-3. Mounted at `/api`; codes, joins and recovery are in docs/sdlc/06-api-specification.md. */
export function createAccountsRouter(accounts: AccountService, supportKey?: Secret): Router {
  const router = Router();
  const limiter = createRateLimiter({ max: REQUESTS_PER_MINUTE, windowMs: 60_000, message: M.rateLimited });
  router.use(["/auth", "/me", "/support"], limiter, (_req, res, next) => {
    res.set("Cache-Control", "no-store"); // answers carry tokens and contacts
    next();
  });

  /** Validates the body, runs the action and maps AccountError. Anything else reaches the safe error handler. */
  const handle =
    <S extends z.ZodTypeAny>(schema: S, run: (body: z.output<S>, req: Request, res: Response) => Promise<unknown>, status = 200): RequestHandler =>
    async (req, res) => {
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) {
        sendError(res, 400, "INVALID_REQUEST", M.invalidRequest, invalidRequestDetails(parsed.error));
        return;
      }
      await reply(res, () => run(parsed.data, req, res), status);
    };

  const reply = async (res: Response, run: () => Promise<unknown>, status = 200) => {
    try {
      const body = await run();
      if (body === undefined) res.status(204).end();
      else res.status(status).json(body);
    } catch (error) {
      if (!(error instanceof AccountError)) throw error;
      sendError(res, error.status, error.code, error.message);
    }
  };

  router.post("/auth/code/request", handle(codeRequestSchema, (contact) => accounts.requestSignInCode(contact), 202));
  router.post("/auth/code/verify", handle(codeVerifySchema, (b) => accounts.verifySignIn(b.challengeId, b.code)));
  router.post("/auth/signup", handle(signupSchema, (b) => accounts.signUp(b.signupToken), 201));

  router.post("/auth/recovery/start", handle(recoveryStartSchema, (b) => accounts.startRecovery(b.lost, b.newContact), 202));
  router.post("/auth/recovery/submit", handle(codeVerifySchema, (b) => accounts.submitRecovery(b.challengeId, b.code), 202));
  router.post("/auth/recovery/cancel", handle(recoveryCancelSchema, (b) => accounts.cancelRecovery(b.cancelToken)));

  router.use("/me", async (req, res, next) => {
    const token = bearer(req);
    try {
      if (!token) throw new AccountError(401, "UNAUTHORIZED", M.unauthorized);
      res.locals.account = await accounts.authenticate(token);
    } catch (error) {
      if (!(error instanceof AccountError)) throw error;
      sendError(res, error.status, error.code, error.message);
      return;
    }
    next();
  });
  const me = (res: Response) => res.locals.account as Account;

  router.get("/me", (_req, res) => void res.json(me(res)));
  router.put("/me/truck", handle(truckUpdateSchema, (b, _req, res) => accounts.saveTruck(me(res).id, b.truck)));
  router.post("/me/join/request", handle(codeRequestSchema, (contact, _req, res) => accounts.requestJoin(me(res), contact), 202));
  router.post("/me/join/verify", handle(codeVerifySchema, (b, _req, res) => accounts.verifyJoin(me(res).id, b.challengeId, b.code)));
  router.post("/me/join/confirm", handle(joinConfirmSchema, (b, _req, res) => accounts.confirmJoin(me(res).id, b.joinToken, b.keepTruck)));

  // PostgreSQL refuses some characters a URL can carry (a NUL), so only our own format gets that far.
  router.param("reference", (_req, res, next, reference: string) => {
    if (/^TB-[0-9A-F]{10}$/.test(reference)) next();
    else sendError(res, 404, "NOT_FOUND", M.notFound);
  });

  if (supportKey) {
    const expected = digest(supportKey.reveal());
    router.use("/support", (req, res, next) => {
      if (timingSafeEqual(digest(bearer(req) ?? ""), expected)) next();
      else sendError(res, 401, "UNAUTHORIZED", M.unauthorized);
    });
    router.get("/support/recoveries", (_req, res) => reply(res, () => accounts.listRecoveries()));
    router.post(
      "/support/recoveries/:reference/approve",
      handle(recoveryDecisionSchema, (b, req) => accounts.approveRecovery(String(req.params.reference), b.reviewer, b.signInChecked))
    );
    router.post(
      "/support/recoveries/:reference/reject",
      handle(recoveryDecisionSchema, (b, req) => accounts.rejectRecovery(String(req.params.reference), b.reviewer))
    );
  }
  return router;
}
