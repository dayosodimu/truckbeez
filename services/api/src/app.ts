import express, { type ErrorRequestHandler, type Express } from "express";
import { driverOf, requireDriver, type RequireDriverOptions } from "./auth.js";
import type { Config } from "./config.js";
import { createRateLimiter } from "./rateLimit.js";
import { createRoutingProvider, type RoutingProvider } from "./routing/index.js";
import { createRouteRouter, sendError, type RouteLogger } from "./routing/router.js";
import { redact } from "./secrets.js";

export interface AppDeps {
  /** Defaults to HERE when HERE_API_KEY is set, else the demo route (development/unit only). */
  routingProvider?: RoutingProvider;
  logger?: RouteLogger;
  /** Token verification overrides (tests use a local key set instead of the issuer's JWKS). */
  auth?: RequireDriverOptions;
}

export function createApp(config: Config, deps: AppDeps = {}): Express {
  const routingProvider = deps.routingProvider ?? createRoutingProvider(config);
  const app = express();
  app.disable("x-powered-by");
  // req.ip (used by the rate limit) comes from X-Forwarded-For only for the proxies we run.
  if (config.trustProxyHops > 0) app.set("trust proxy", config.trustProxyHops);

  // BR-75: counted before the body is parsed, so a flood is turned away as cheaply as possible.
  const { rateLimitMax, rateLimitWindowSeconds, maxDistanceKm, userRateLimitMax, userRateLimitWindowSeconds } =
    config.routeLimits;
  app.use("/api/route", createRateLimiter({ max: rateLimitMax, windowMs: rateLimitWindowSeconds * 1000 }));

  // BR-82: a signed-in driver, then a limit per driver (from any address), still before the
  // body is parsed and long before HERE is called.
  if (config.auth) {
    app.use("/api/route", requireDriver(config.auth, deps.auth));
    app.use(
      "/api/route",
      createRateLimiter({
        max: userRateLimitMax,
        windowMs: userRateLimitWindowSeconds * 1000,
        key: (req) => `user:${driverOf(req)!.userId}`,
      })
    );
  }

  app.use(express.json({ limit: "100kb" }));

  // Liveness: the process is up. Used by the container HEALTHCHECK.
  app.get("/healthz", (_req, res) => {
    res.json({ status: "ok" });
  });

  // Readiness/version: used by deploy scripts to confirm the right build is live.
  app.get("/version", (_req, res) => {
    res.json({ service: "api", version: config.version, env: config.appEnv });
  });

  // Truck-safe routing (UC-03 / UC-04, ADR-0001).
  app.use(
    "/api/route",
    createRouteRouter(routingProvider, deps.logger, Object.values(config.secrets), { maxDistanceKm })
  );

  app.use((_req, res) => {
    sendError(res, 404, "NOT_FOUND", "Not found.");
  });

  app.use(safeErrorHandler(config));
  return app;
}

/**
 * Clients get a generic message and never a stack trace, upstream response body or
 * config value. The server log keeps the detail, with every known secret redacted.
 */
export function safeErrorHandler(
  config: Config,
  log: (line: string) => void = (line) => console.error(line)
): ErrorRequestHandler {
  const secrets = Object.values(config.secrets);
  return (err, _req, res, _next) => {
    const status = typeof err?.status === "number" && err.status >= 400 && err.status < 500 ? err.status : 500;
    // body-parser errors (err.type such as "entity.parse.failed") put the request body in
    // err.message, e.g. Node's JSON.parse quotes it. Log only the type (BR-52 L3).
    const bodyParserType = typeof err?.type === "string" && typeof err?.status === "number" ? err.type : undefined;
    if (bodyParserType) {
      log(JSON.stringify({ msg: "request failed", status, type: bodyParserType }));
    } else {
      const detail = err instanceof Error ? `${err.name}: ${err.message}\n${err.stack ?? ""}` : String(err);
      log(JSON.stringify({ msg: "request failed", status, error: redact(detail, secrets) }));
    }
    // Same envelope as every other failure, so clients handle all errors one way (BR-72).
    if (status === 500) sendError(res, status, "INTERNAL_ERROR", "Something went wrong.");
    else sendError(res, status, "INVALID_REQUEST", "Bad request.");
  };
}
