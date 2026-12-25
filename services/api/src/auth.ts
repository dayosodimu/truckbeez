/**
 * BR-82: signed-in drivers only on POST /api/route.
 *
 * Provider-agnostic: the API verifies a standard OIDC-style access token (a JWT) from one
 * configured issuer, checked against that issuer's public keys (JWKS). Amazon Cognito, an
 * in-house auth service or any OIDC provider all issue these, so the identity-provider choice
 * (BR-3) doesn't change this code.
 *
 * What is checked, and why:
 * - Only asymmetric algorithms (RS256, ES256). HS256 would make the public key a shared
 *   secret, and `none` would accept unsigned tokens.
 * - `iss` and `aud` must match the config, so a token minted for another app is refused.
 * - `exp` (and `nbf`) with 30 s of clock tolerance; `sub` must be present, because it is the
 *   key for the per-user rate limit.
 * The token itself is never logged or echoed.
 */
import type { Request, RequestHandler } from "express";
import { createRemoteJWKSet, errors, jwtVerify, type JWTVerifyGetKey } from "jose";
import { MESSAGES } from "@truckbeez/shared";
import { sendError } from "./routing/router.js";

export interface AuthConfig {
  issuer: string;
  audience: string;
  /** The issuer's public signing keys. Fetched and cached; rotated keys are picked up on a miss. */
  jwksUrl: string;
}

export interface AuthenticatedDriver {
  /** The provider's stable user ID (`sub`). */
  userId: string;
}

export const ALLOWED_ALGORITHMS = ["RS256", "ES256"];
export const CLOCK_TOLERANCE_S = 30;

/** Where the middleware puts the signed-in driver. */
export function driverOf(req: Request): AuthenticatedDriver | undefined {
  return (req as Request & { driver?: AuthenticatedDriver }).driver;
}

export interface RequireDriverOptions {
  /** Defaults to the remote JWKS at config.jwksUrl. Tests pass a local key set. */
  keys?: JWTVerifyGetKey;
  /** For tests: a fixed clock. */
  currentDate?: Date;
}

/** 401 unless the request carries a valid access token from the configured issuer. */
export function requireDriver(config: AuthConfig, options: RequireDriverOptions = {}): RequestHandler {
  const keys = options.keys ?? createRemoteJWKSet(new URL(config.jwksUrl), { timeoutDuration: 5_000 });

  return async (req, res, next) => {
    const token = bearerToken(req.headers.authorization);
    if (!token) {
      unauthorized(res, "AUTH_REQUIRED", MESSAGES.authRequired);
      return;
    }
    try {
      const { payload } = await jwtVerify(token, keys, {
        issuer: config.issuer,
        audience: config.audience,
        algorithms: ALLOWED_ALGORITHMS,
        clockTolerance: CLOCK_TOLERANCE_S,
        requiredClaims: ["exp", "sub"],
        ...(options.currentDate ? { currentDate: options.currentDate } : {}),
      });
      if (typeof payload.sub !== "string" || payload.sub.length === 0 || payload.sub.length > 255) {
        unauthorized(res, "INVALID_TOKEN", MESSAGES.invalidToken);
        return;
      }
      (req as Request & { driver?: AuthenticatedDriver }).driver = { userId: payload.sub };
      next();
    } catch (err) {
      if (err instanceof errors.JWTExpired) {
        unauthorized(res, "TOKEN_EXPIRED", MESSAGES.tokenExpired);
        return;
      }
      if (err instanceof errors.JOSEError) {
        // Covers bad signatures, wrong issuer/audience, disallowed algorithms, unknown keys and
        // a JWKS that can't be fetched. A key-fetch outage refuses the request (fail closed).
        unauthorized(res, "INVALID_TOKEN", MESSAGES.invalidToken);
        return;
      }
      next(err);
    }
  };
}

function bearerToken(header: string | undefined): string | undefined {
  if (!header) return undefined;
  const match = /^Bearer[ ]+([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*)[ ]*$/i.exec(header);
  return match?.[1];
}

function unauthorized(res: Parameters<RequestHandler>[1], code: "AUTH_REQUIRED" | "INVALID_TOKEN" | "TOKEN_EXPIRED", message: string) {
  const error = code === "AUTH_REQUIRED" ? "" : `, error="invalid_token"`;
  res.set("WWW-Authenticate", `Bearer realm="truckbeez"${error}`);
  sendError(res, 401, code, message);
}
