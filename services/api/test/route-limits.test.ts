/**
 * BR-75: POST /api/route spends HERE budget on every call, so it is rate limited per client
 * address and refuses trips longer than a straight-line cap before HERE is called.
 *
 * Traceability: BR-75, threat model T14 (docs/security/threat-model-fleet.md),
 * docs/sdlc/06-api-specification.md (429 RATE_LIMITED with Retry-After).
 * 401 without a token and the per-user limit (BR-82) are in route-auth.test.ts.
 */
import express from "express";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import type { LatLng } from "@truckbeez/shared";
import { createApp } from "../src/app.js";
import { DEFAULT_ROUTE_LIMITS, loadConfig } from "../src/config.js";
import { clientKey, createRateLimiter } from "../src/rateLimit.js";
import { greatCircleKm } from "../src/routing/distance.js";
import { createHereProvider } from "../src/routing/hereProvider.js";
import { compliantRoute, DRY_VAN, fakeHereKey, jsonResponse, NEWARK, PHILADELPHIA, routeRequest } from "./helpers/here.js";
import { authEnv } from "./helpers/auth.js";
import { fakeSecret, fakeUrl } from "./helpers/fakeSecrets.js";

const SEATTLE: LatLng = { lat: 47.6062, lng: -122.3321 };
const HONOLULU: LatLng = { lat: 21.3069, lng: -157.8583 };

/** An app on a fake HERE, plus the fetch spy to count HERE calls. */
function appWithHere(env: Record<string, string> = {}) {
  const fetchFn = vi.fn(async () => jsonResponse(compliantRoute()));
  const app = createApp(loadConfig({ APP_ENV: "unit", APP_VERSION: "test-sha", ...env }), {
    routingProvider: createHereProvider({ apiKey: fakeHereKey(), fetchFn: fetchFn as unknown as typeof fetch }),
    logger: { warn: vi.fn(), error: vi.fn() },
  });
  return { app, fetchFn };
}

const postRoute = (app: express.Express, body: object = routeRequest(), forwardedFor?: string) => {
  const req = request(app).post("/api/route");
  if (forwardedFor) req.set("X-Forwarded-For", forwardedFor);
  return req.send(body);
};

describe("BR-75 rate limit on POST /api/route", () => {
  it("defaults to 20 route requests a minute, as the API spec says", () => {
    expect(DEFAULT_ROUTE_LIMITS).toMatchObject({ rateLimitMax: 20, rateLimitWindowSeconds: 60 });
    expect(loadConfig({ APP_ENV: "unit" }).routeLimits).toEqual(DEFAULT_ROUTE_LIMITS);
  });

  it("answers 429 RATE_LIMITED with Retry-After once a client goes over the limit, and never calls HERE for it", async () => {
    const { app, fetchFn } = appWithHere({ ROUTE_RATE_LIMIT_MAX: "3" });
    for (let i = 0; i < 3; i++) {
      expect((await postRoute(app)).status).toBe(200);
    }
    const res = await postRoute(app);
    expect(res.status).toBe(429);
    expect(res.body).toEqual({ error: { code: "RATE_LIMITED", message: expect.any(String) } });
    const retryAfter = Number(res.headers["retry-after"]);
    expect(Number.isInteger(retryAfter)).toBe(true);
    expect(retryAfter).toBeGreaterThanOrEqual(1);
    expect(retryAfter).toBeLessThanOrEqual(60);
    expect(fetchFn).toHaveBeenCalledTimes(3);
  });

  it("counts invalid requests too, so malformed floods are limited as well", async () => {
    const { app } = appWithHere({ ROUTE_RATE_LIMIT_MAX: "2" });
    expect((await postRoute(app, {})).status).toBe(400);
    expect((await postRoute(app, {})).status).toBe(400);
    expect((await postRoute(app)).status).toBe(429);
  });

  it("leaves other endpoints alone", async () => {
    const { app } = appWithHere({ ROUTE_RATE_LIMIT_MAX: "1" });
    await postRoute(app);
    expect((await postRoute(app)).status).toBe(429);
    expect((await request(app).get("/healthz")).status).toBe(200);
  });

  it("limits each client address separately behind a trusted proxy", async () => {
    const { app } = appWithHere({ ROUTE_RATE_LIMIT_MAX: "1", TRUST_PROXY_HOPS: "1" });
    expect((await postRoute(app, routeRequest(), "203.0.113.7")).status).toBe(200);
    expect((await postRoute(app, routeRequest(), "203.0.113.7")).status).toBe(429);
    expect((await postRoute(app, routeRequest(), "198.51.100.9")).status).toBe(200);
  });

  it("ignores X-Forwarded-For when no proxy is trusted, so a client can't dodge the limit by forging it", async () => {
    const { app } = appWithHere({ ROUTE_RATE_LIMIT_MAX: "1" });
    expect((await postRoute(app, routeRequest(), "203.0.113.7")).status).toBe(200);
    expect((await postRoute(app, routeRequest(), "198.51.100.9")).status).toBe(429);
  });

  it("only trusts the entries its own proxies added, not addresses the client put in front of them", async () => {
    // Load balancer then nginx: the LB appends the client (203.0.113.7) and nginx appends the
    // LB (192.0.2.1). Whatever the client sent itself sits further left and is ignored.
    const { app } = appWithHere({ ROUTE_RATE_LIMIT_MAX: "1", TRUST_PROXY_HOPS: "2" });
    expect((await postRoute(app, routeRequest(), "10.0.0.1, 203.0.113.7, 192.0.2.1")).status).toBe(200);
    expect((await postRoute(app, routeRequest(), "10.0.0.2, 203.0.113.7, 192.0.2.1")).status).toBe(429);
  });
});

describe("BR-75 rate limiter windows and memory", () => {
  /** A bare app with only the limiter, keyed by X-Forwarded-For, on a clock the test controls. */
  function limiterApp(options: { max: number; windowMs: number; maxClients?: number }) {
    let t = 1_000_000;
    const app = express();
    app.set("trust proxy", true);
    app.use(createRateLimiter({ ...options, now: () => t }));
    app.post("/", (_req, res) => res.sendStatus(204));
    const hit = (ip: string) => request(app).post("/").set("X-Forwarded-For", ip);
    return { hit, advance: (ms: number) => (t += ms) };
  }

  it("lets the client back in once its window has passed, and Retry-After counts down to it", async () => {
    const { hit, advance } = limiterApp({ max: 1, windowMs: 60_000 });
    expect((await hit("203.0.113.7")).status).toBe(204);
    advance(15_000);
    const limited = await hit("203.0.113.7");
    expect(limited.status).toBe(429);
    expect(limited.headers["retry-after"]).toBe("45");
    advance(45_000);
    expect((await hit("203.0.113.7")).status).toBe(204);
  });

  it("refuses new clients instead of growing without bound when every slot is in use, until windows expire", async () => {
    const { hit, advance } = limiterApp({ max: 5, windowMs: 60_000, maxClients: 2 });
    expect((await hit("203.0.113.1")).status).toBe(204);
    expect((await hit("203.0.113.2")).status).toBe(204);
    expect((await hit("203.0.113.3")).status).toBe(429);
    // Clients already tracked keep their allowance.
    expect((await hit("203.0.113.1")).status).toBe(204);
    advance(60_000);
    expect((await hit("203.0.113.3")).status).toBe(204);
  });
});

describe("BR-75 client address buckets", () => {
  it.each([
    ["an IPv4 address", "203.0.113.7", "203.0.113.7"],
    ["an IPv4-mapped IPv6 address", "::ffff:203.0.113.7", "203.0.113.7"],
    ["a full IPv6 address", "2001:0db8:0000:0042:0000:8a2e:0370:7334", "2001:db8:0:42::/64"],
    ["a compressed IPv6 address", "2001:db8:0:42::1", "2001:db8:0:42::/64"],
    ["an IPv6 address compressed in its prefix", "2001:db8::42:1", "2001:db8:0:0::/64"],
    ["the IPv6 loopback", "::1", "0:0:0:0::/64"],
    ["a scoped IPv6 address", "fe80::1%eth0", "fe80:0:0:0::/64"],
    ["no address", undefined, "unknown"],
  ])("buckets %s", (_case, ip, key) => {
    expect(clientKey(ip)).toBe(key);
  });

  it("puts every address in one IPv6 /64 in the same bucket, so rotating addresses doesn't reset the limit", () => {
    expect(clientKey("2001:db8:0:42::1")).toBe(clientKey("2001:db8:0:42:ffff:ffff:ffff:ffff"));
    expect(clientKey("2001:db8:0:42::1")).not.toBe(clientKey("2001:db8:0:43::1"));
  });
});

describe("BR-75 distance cap on POST /api/route", () => {
  it("measures great-circle distance in kilometres", () => {
    expect(greatCircleKm(NEWARK, PHILADELPHIA)).toBeCloseTo(121, 0);
    expect(greatCircleKm(NEWARK, NEWARK)).toBe(0);
    // Half the Earth's circumference, between antipodes.
    expect(greatCircleKm({ lat: 0, lng: 0 }, { lat: 0, lng: 180 })).toBeCloseTo(20_015, 0);
  });

  it("routes a coast-to-coast trip under the default 5,000 km cap", async () => {
    const { app, fetchFn } = appWithHere();
    const res = await postRoute(app, { origin: NEWARK, destination: SEATTLE, truck: DRY_VAN });
    expect(res.status).toBe(200);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("answers 400 ROUTE_TOO_LONG above the cap and never calls HERE", async () => {
    const { app, fetchFn } = appWithHere();
    const res = await postRoute(app, { origin: NEWARK, destination: HONOLULU, truck: DRY_VAN });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({
      error: { code: "ROUTE_TOO_LONG", message: expect.any(String), details: { maxDistanceKm: 5000, distanceKm: 7968 } },
    });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("uses the configured cap", async () => {
    const { app, fetchFn } = appWithHere({ ROUTE_MAX_DISTANCE_KM: "100" });
    const res = await postRoute(app, routeRequest());
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("ROUTE_TOO_LONG");
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("still validates the request before measuring it", async () => {
    const { app } = appWithHere({ ROUTE_MAX_DISTANCE_KM: "1" });
    const res = await postRoute(app, { origin: { lat: 91, lng: 0 }, destination: NEWARK, truck: DRY_VAN });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("INVALID_REQUEST");
  });
});

describe("BR-75 route limit config", () => {
  const deployed = (appEnv: string, extra: Record<string, string> = {}) => ({
    APP_ENV: appEnv,
    DATABASE_URL: fakeUrl("postgres"),
    REDIS_URL: fakeUrl("rediss"),
    HERE_API_KEY: fakeSecret(),
    ...authEnv(),
    ...extra,
  });

  it("reads the limits from the environment", () => {
    const config = loadConfig({
      APP_ENV: "unit",
      ROUTE_RATE_LIMIT_MAX: "30",
      ROUTE_RATE_LIMIT_WINDOW_SECONDS: "120",
      ROUTE_MAX_DISTANCE_KM: "4000",
    });
    expect(config.routeLimits).toEqual({
      rateLimitMax: 30,
      rateLimitWindowSeconds: 120,
      maxDistanceKm: 4000,
      userRateLimitMax: 20,
      userRateLimitWindowSeconds: 60,
    });
  });

  it.each(["ROUTE_RATE_LIMIT_MAX", "ROUTE_RATE_LIMIT_WINDOW_SECONDS", "ROUTE_MAX_DISTANCE_KM"])(
    "refuses to start with %s set to 0, a negative, a fraction or text, so a limit can't be switched off",
    (name) => {
      for (const value of ["0", "-1", "1.5", "lots"]) {
        expect(() => loadConfig({ APP_ENV: "unit", [name]: value })).toThrow(new RegExp(`Invalid ${name}`));
      }
    }
  );

  it("trusts no proxy outside deployed environments", () => {
    expect(loadConfig({ APP_ENV: "unit" }).trustProxyHops).toBe(0);
    expect(loadConfig({ APP_ENV: "development" }).trustProxyHops).toBe(0);
  });

  it.each(["staging", "preprod", "prod"])(
    "trusts the load balancer and the nginx edge by default when APP_ENV=%s",
    (appEnv) => {
      expect(loadConfig(deployed(appEnv)).trustProxyHops).toBe(2);
    }
  );

  it("takes TRUST_PROXY_HOPS for other hosting, and refuses anything else", () => {
    expect(loadConfig(deployed("prod", { TRUST_PROXY_HOPS: "1" })).trustProxyHops).toBe(1);
    expect(() => loadConfig({ APP_ENV: "unit", TRUST_PROXY_HOPS: "yes" })).toThrow(/Invalid TRUST_PROXY_HOPS/);
  });
});
