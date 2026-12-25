// Runtime configuration comes only from environment variables, so the same
// image runs unchanged in staging, preprod and prod. Secrets are injected at
// deploy time from the environment's secret store, never baked into the image,
// and are held as `Secret` objects that redact themselves (see src/secrets.ts
// and docs/secrets.md).

import type { AuthConfig } from "./auth.js";
import { readSecret, type ReadSecretOptions, type Secret } from "./secrets.js";

export type AppEnv = "unit" | "staging" | "preprod" | "prod" | "development";

export interface Secrets {
  databaseUrl?: Secret;
  redisUrl?: Secret;
  /** HERE Routing v8 (ADR-0001). Server-side only: never sent to the app. */
  hereApiKey?: Secret;
  stripeSecretKey?: Secret;
  stripeWebhookSecret?: Secret;
}

/** BR-75: limits on POST /api/route, which spends HERE budget on every call. */
export interface RouteLimits {
  /** Route requests one client address may make per window. */
  rateLimitMax: number;
  rateLimitWindowSeconds: number;
  /** Route requests one signed-in driver may make per window (BR-82), from any address. */
  userRateLimitMax: number;
  userRateLimitWindowSeconds: number;
  /** Straight-line distance between origin and destination above which a route is refused. */
  maxDistanceKm: number;
}

export interface Config {
  appEnv: AppEnv;
  port: number;
  version: string;
  stripeMode: "test" | "live";
  secrets: Secrets;
  routeLimits: RouteLimits;
  /**
   * BR-82: the token issuer for driver sign-in. Required in staging, preprod and prod, where
   * POST /api/route needs a signed-in driver. Unset in development and unit, where the route
   * stays open so the app works before sign-in is built.
   */
  auth?: AuthConfig;
  /**
   * Proxies in front of the API whose X-Forwarded-For entry is trusted (Express "trust proxy").
   * 0 means req.ip is the TCP peer. Deployed environments sit behind a load balancer and the
   * nginx edge (docs/deployment.md, deploy/nginx/edge.conf), so they default to 2. If the
   * hosting differs, set TRUST_PROXY_HOPS to match: too few and every client shares one
   * rate-limit bucket; too many and a client can forge its address.
   */
  trustProxyHops: number;
}

/** 20 route calculations a minute (docs/sdlc/06-api-specification.md). */
export const DEFAULT_ROUTE_LIMITS: RouteLimits = {
  rateLimitMax: 20,
  rateLimitWindowSeconds: 60,
  userRateLimitMax: 20,
  userRateLimitWindowSeconds: 60,
  // Covers any trip inside the contiguous US (its longest straight line is under 4,700 km).
  maxDistanceKm: 5000,
};

const VALID_ENVS: AppEnv[] = ["unit", "staging", "preprod", "prod", "development"];
const DEPLOYED_ENVS: AppEnv[] = ["staging", "preprod", "prod"];

/** Every secret the API reads. docs/secrets.md lists where each one is stored. */
export const SECRET_NAMES = {
  databaseUrl: "DATABASE_URL",
  redisUrl: "REDIS_URL",
  hereApiKey: "HERE_API_KEY",
  stripeSecretKey: "STRIPE_SECRET_KEY",
  stripeWebhookSecret: "STRIPE_WEBHOOK_SECRET",
} as const satisfies Record<keyof Secrets, string>;

export function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
  { readFile }: Pick<ReadSecretOptions, "readFile"> = {}
): Config {
  // Fail closed (BR-52 M6): the runtime image sets NODE_ENV=production, so a container
  // started without APP_ENV must not fall back to "development", which skips the
  // placeholder checks, the DB/Redis requirement and (with routing) the HERE key.
  if (env.NODE_ENV === "production" && !DEPLOYED_ENVS.includes(env.APP_ENV as AppEnv)) {
    throw new Error(
      `APP_ENV must be set to staging, preprod or prod when NODE_ENV=production (got ${env.APP_ENV ? `"${env.APP_ENV}"` : "nothing"})`
    );
  }
  const appEnv = (env.APP_ENV ?? "development") as AppEnv;
  if (!VALID_ENVS.includes(appEnv)) {
    throw new Error(`Invalid APP_ENV "${env.APP_ENV}". Expected one of: ${VALID_ENVS.join(", ")}`);
  }

  const port = Number(env.PORT ?? 3000);
  if (!Number.isInteger(port) || port <= 0) {
    throw new Error(`Invalid PORT "${env.PORT}"`);
  }

  const deployed = DEPLOYED_ENVS.includes(appEnv);
  const secrets = Object.fromEntries(
    Object.entries(SECRET_NAMES).map(([field, name]) => [
      field,
      readSecret(env, name, { rejectPlaceholders: deployed, readFile }),
    ])
  ) as Secrets;

  // Deployed environments must have their data stores configured.
  if (deployed) {
    if (!secrets.databaseUrl) throw new Error(`DATABASE_URL is required when APP_ENV=${appEnv}`);
    if (!secrets.redisUrl) throw new Error(`REDIS_URL is required when APP_ENV=${appEnv}`);
    // The demo route ignores every truck and hazmat restriction, so deployed environments
    // must route with HERE (BR-53, non-negotiable #2). A blank value counts as missing.
    if (!secrets.hereApiKey?.reveal().trim()) {
      throw new Error(`HERE_API_KEY is required when APP_ENV=${appEnv}: the demo route is not truck-safe`);
    }
  }

  const stripeMode = env.STRIPE_MODE === "live" ? "live" : "test";
  if (env.STRIPE_MODE && !["test", "live"].includes(env.STRIPE_MODE)) {
    throw new Error(`Invalid STRIPE_MODE "${env.STRIPE_MODE}". Expected test or live`);
  }
  if (stripeMode === "live" && appEnv !== "prod") {
    throw new Error(`STRIPE_MODE=live is only allowed in prod (APP_ENV=${appEnv})`);
  }
  checkStripeKeyMode(secrets.stripeSecretKey, stripeMode);

  const routeLimits: RouteLimits = {
    rateLimitMax: positiveInteger(env, "ROUTE_RATE_LIMIT_MAX", DEFAULT_ROUTE_LIMITS.rateLimitMax),
    rateLimitWindowSeconds: positiveInteger(env, "ROUTE_RATE_LIMIT_WINDOW_SECONDS", DEFAULT_ROUTE_LIMITS.rateLimitWindowSeconds),
    maxDistanceKm: positiveInteger(env, "ROUTE_MAX_DISTANCE_KM", DEFAULT_ROUTE_LIMITS.maxDistanceKm),
    userRateLimitMax: positiveInteger(env, "ROUTE_USER_RATE_LIMIT_MAX", DEFAULT_ROUTE_LIMITS.userRateLimitMax),
    userRateLimitWindowSeconds: positiveInteger(
      env,
      "ROUTE_USER_RATE_LIMIT_WINDOW_SECONDS",
      DEFAULT_ROUTE_LIMITS.userRateLimitWindowSeconds
    ),
  };
  const auth = loadAuthConfig(env, appEnv, deployed);
  const trustProxyHops = nonNegativeInteger(env, "TRUST_PROXY_HOPS", deployed ? 2 : 0);

  return {
    appEnv,
    port,
    version: env.APP_VERSION ?? "dev",
    stripeMode,
    secrets,
    routeLimits,
    ...(auth ? { auth } : {}),
    trustProxyHops,
  };
}

/** Public values, not secrets: the issuer, the audience (client ID) and the issuer's key URL. */
export const AUTH_ENV = { issuer: "AUTH_ISSUER", audience: "AUTH_AUDIENCE", jwksUrl: "AUTH_JWKS_URL" } as const;

function loadAuthConfig(env: NodeJS.ProcessEnv, appEnv: AppEnv, deployed: boolean): AuthConfig | undefined {
  const values = Object.fromEntries(
    Object.entries(AUTH_ENV).map(([field, name]) => [field, env[name]?.trim() || undefined])
  ) as Partial<AuthConfig>;
  const set = Object.values(values).filter(Boolean).length;
  if (set === 0) {
    // Fail closed: a deployed route endpoint never runs without sign-in (BR-82).
    if (deployed) throw new Error(`AUTH_ISSUER, AUTH_AUDIENCE and AUTH_JWKS_URL are required when APP_ENV=${appEnv}`);
    return undefined;
  }
  if (set < 3) {
    const missing = Object.entries(AUTH_ENV)
      .filter(([field]) => !values[field as keyof AuthConfig])
      .map(([, name]) => name);
    throw new Error(`Driver sign-in is half configured: set ${missing.join(" and ")} too`);
  }
  for (const field of ["issuer", "jwksUrl"] as const) {
    const url = parseUrl(values[field]!);
    const local = url?.hostname === "localhost" || url?.hostname === "127.0.0.1";
    if (!url || (url.protocol !== "https:" && !(local && !deployed))) {
      throw new Error(`${AUTH_ENV[field]} must be an https:// URL${deployed ? "" : " (http://localhost is allowed outside deployed environments)"}`);
    }
  }
  return values as AuthConfig;
}

function parseUrl(value: string): URL | undefined {
  try {
    return new URL(value);
  } catch {
    return undefined;
  }
}

function positiveInteger(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const value = nonNegativeInteger(env, name, fallback);
  // 0 would switch a limit off; there is deliberately no way to do that from config.
  if (value === 0) throw new Error(`Invalid ${name} "0". Expected a whole number above 0`);
  return value;
}

function nonNegativeInteger(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  if (!/^\d+$/.test(raw)) throw new Error(`Invalid ${name} "${env[name]}". Expected a whole number`);
  return Number(raw);
}

/** A live Stripe key outside prod (or a test key in prod) is a misconfiguration, not a warning. */
function checkStripeKeyMode(key: Secret | undefined, mode: "test" | "live"): void {
  if (!key) return;
  const value = key.reveal();
  const isLiveKey = /^(sk|rk)_live_/.test(value);
  const isTestKey = /^(sk|rk)_test_/.test(value);
  if (!isLiveKey && !isTestKey) {
    throw new Error("STRIPE_SECRET_KEY is not a Stripe secret or restricted key (sk_/rk_)");
  }
  if (mode === "live" && !isLiveKey) throw new Error("STRIPE_MODE=live needs a live STRIPE_SECRET_KEY");
  if (mode === "test" && !isTestKey) throw new Error("STRIPE_MODE=test needs a test STRIPE_SECRET_KEY");
}
