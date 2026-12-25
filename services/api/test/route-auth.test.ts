/**
 * BR-82: POST /api/route needs a signed-in driver, and each driver has a rate limit of their
 * own on top of the per-address one (BR-75).
 *
 * Traceability: BR-82 (split from BR-75), threat model T14 (denial of wallet on HERE),
 * docs/sdlc/04-system-architecture.md (JWT, per-user and per-IP limits),
 * docs/sdlc/06-api-specification.md (401 TOKEN_EXPIRED: refresh once, then sign out).
 */
import { SignJWT, generateKeyPair } from "jose";
import request from "supertest";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { createHereProvider } from "../src/routing/hereProvider.js";
import { authEnv, fakeIssuer, TEST_AUDIENCE, TEST_ISSUER, type FakeIssuer } from "./helpers/auth.js";
import { fakeSecret, fakeUrl } from "./helpers/fakeSecrets.js";
import { compliantRoute, fakeHereKey, jsonResponse, routeRequest } from "./helpers/here.js";

let issuer: FakeIssuer;
beforeAll(async () => {
  issuer = await fakeIssuer();
});

function appWithAuth(env: Record<string, string> = {}, logger = { warn: vi.fn(), error: vi.fn() }) {
  const fetchFn = vi.fn(async () => jsonResponse(compliantRoute()));
  const app = createApp(loadConfig({ APP_ENV: "unit", ...authEnv(), ...env }), {
    routingProvider: createHereProvider({ apiKey: fakeHereKey(), fetchFn: fetchFn as unknown as typeof fetch }),
    logger,
    auth: { keys: issuer.keys },
  });
  return { app, fetchFn, logger };
}

const post = (app: ReturnType<typeof appWithAuth>["app"], token?: string, ip?: string) => {
  const req = request(app).post("/api/route");
  if (token !== undefined) req.set("Authorization", `Bearer ${token}`);
  if (ip) req.set("X-Forwarded-For", ip);
  return req.send(routeRequest());
};

describe("BR-82 sign-in on POST /api/route", () => {
  it("routes for a signed-in driver", async () => {
    const { app, fetchFn } = appWithAuth();
    const res = await post(app, await issuer.token());
    expect(res.status).toBe(200);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("answers 401 AUTH_REQUIRED without a token, and never calls HERE", async () => {
    const { app, fetchFn } = appWithAuth();
    const res = await post(app);
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: { code: "AUTH_REQUIRED", message: expect.any(String) } });
    expect(res.headers["www-authenticate"]).toBe('Bearer realm="truckbeez"');
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it.each([
    ["a non-Bearer scheme", "Basic dXNlcjpwYXNz"],
    ["an empty Bearer value", "Bearer "],
    ["a value that isn't a JWT", "Bearer not-a-token"],
  ])("treats %s as no token (401 AUTH_REQUIRED)", async (_label, header) => {
    const { app } = appWithAuth();
    const res = await request(app).post("/api/route").set("Authorization", header).send(routeRequest());
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe("AUTH_REQUIRED");
  });

  it("answers 401 TOKEN_EXPIRED for an expired token, so the app refreshes once", async () => {
    const { app } = appWithAuth();
    const res = await post(app, await issuer.token({ sub: "driver-1" }, { expiresIn: Math.floor(Date.now() / 1000) - 120 }));
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe("TOKEN_EXPIRED");
    expect(res.headers["www-authenticate"]).toContain('error="invalid_token"');
  });

  it("accepts a token that expired within the 30 s clock tolerance", async () => {
    const { app } = appWithAuth();
    const res = await post(app, await issuer.token({ sub: "driver-1" }, { expiresIn: Math.floor(Date.now() / 1000) - 10 }));
    expect(res.status).toBe(200);
  });

  it.each([
    ["signed by a key the issuer doesn't publish", () => issuer.foreignToken()],
    ["from another issuer", () => issuer.token({ sub: "driver-1" }, { issuer: "https://evil.invalid/" })],
    ["for another app (audience)", () => issuer.token({ sub: "driver-1" }, { audience: "some-other-app" })],
    ["with no subject", () => issuer.token({})],
    ["with no expiry", () => issuer.token({ sub: "driver-1" }, { expiresIn: undefined as unknown as number })],
  ])("answers 401 INVALID_TOKEN for a token %s, and never calls HERE", async (_label, make) => {
    const { app, fetchFn } = appWithAuth();
    const res = await post(app, await make());
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe("INVALID_TOKEN");
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("refuses symmetric (HS256) and unsigned tokens, even with the right claims", async () => {
    const { app } = appWithAuth();
    const hs = await new SignJWT({ sub: "driver-1" })
      .setProtectedHeader({ alg: "HS256" })
      .setIssuer(TEST_ISSUER)
      .setAudience(TEST_AUDIENCE)
      .setExpirationTime("15m")
      .sign(new TextEncoder().encode(fakeSecret()));
    const unsignedPayload = Buffer.from(
      JSON.stringify({ sub: "driver-1", iss: TEST_ISSUER, aud: TEST_AUDIENCE, exp: Math.floor(Date.now() / 1000) + 600 })
    ).toString("base64url");
    const unsigned = `${Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url")}.${unsignedPayload}.`;
    for (const token of [hs, unsigned]) {
      const res = await post(app, token);
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe("INVALID_TOKEN");
    }
  });

  it("refuses an RS256 token from the wrong key even though RS256 is allowed", async () => {
    const { app } = appWithAuth();
    const rsa = await generateKeyPair("RS256");
    const token = await new SignJWT({ sub: "driver-1" })
      .setProtectedHeader({ alg: "RS256", kid: "test-key" })
      .setIssuer(TEST_ISSUER)
      .setAudience(TEST_AUDIENCE)
      .setExpirationTime("15m")
      .sign(rsa.privateKey);
    expect((await post(app, token)).body.error.code).toBe("INVALID_TOKEN");
  });

  it("never echoes or logs the token", async () => {
    const { app, logger } = appWithAuth();
    const token = await issuer.foreignToken();
    const res = await post(app, token);
    expect(JSON.stringify(res.body)).not.toContain(token);
    expect(JSON.stringify(res.headers)).not.toContain(token);
    expect(JSON.stringify([...logger.warn.mock.calls, ...logger.error.mock.calls])).not.toContain(token.slice(0, 20));
  });

  it("leaves the health endpoints open", async () => {
    const { app } = appWithAuth();
    expect((await request(app).get("/healthz")).status).toBe(200);
    expect((await request(app).get("/version")).status).toBe(200);
  });
});

describe("BR-82 per-driver rate limit", () => {
  it("answers 429 after the per-driver limit, from any address, and never calls HERE for it", async () => {
    const { app, fetchFn } = appWithAuth({ ROUTE_USER_RATE_LIMIT_MAX: "2", ROUTE_RATE_LIMIT_MAX: "100", TRUST_PROXY_HOPS: "1" });
    const token = await issuer.token({ sub: "driver-a" });
    expect((await post(app, token, "198.51.100.1")).status).toBe(200);
    expect((await post(app, token, "198.51.100.2")).status).toBe(200);
    const res = await post(app, token, "198.51.100.3");
    expect(res.status).toBe(429);
    expect(res.body.error.code).toBe("RATE_LIMITED");
    expect(Number(res.headers["retry-after"])).toBeGreaterThanOrEqual(1);
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it("counts each driver separately, so drivers behind one depot address don't share a limit", async () => {
    const { app } = appWithAuth({ ROUTE_USER_RATE_LIMIT_MAX: "1", ROUTE_RATE_LIMIT_MAX: "100" });
    expect((await post(app, await issuer.token({ sub: "driver-a" }))).status).toBe(200);
    expect((await post(app, await issuer.token({ sub: "driver-b" }))).status).toBe(200);
    expect((await post(app, await issuer.token({ sub: "driver-a" }))).status).toBe(429);
  });

  it("keeps the per-address limit in front of sign-in, so a token flood is cut off before verification", async () => {
    const { app } = appWithAuth({ ROUTE_RATE_LIMIT_MAX: "1" });
    expect((await post(app)).status).toBe(401);
    expect((await post(app)).status).toBe(429);
  });

  it("does not count unauthenticated requests against a driver", async () => {
    const { app } = appWithAuth({ ROUTE_USER_RATE_LIMIT_MAX: "1", ROUTE_RATE_LIMIT_MAX: "100" });
    for (let i = 0; i < 3; i++) expect((await post(app)).status).toBe(401);
    expect((await post(app, await issuer.token({ sub: "driver-a" }))).status).toBe(200);
  });
});

describe("BR-82 sign-in config", () => {
  const deployed = (appEnv: string, extra: Record<string, string> = {}) => ({
    APP_ENV: appEnv,
    DATABASE_URL: fakeUrl("postgres"),
    REDIS_URL: fakeUrl("rediss"),
    HERE_API_KEY: fakeSecret(),
    ...extra,
  });

  it.each(["staging", "preprod", "prod"])("refuses to start APP_ENV=%s without an issuer (fail closed)", (appEnv) => {
    expect(() => loadConfig(deployed(appEnv))).toThrow(/AUTH_ISSUER, AUTH_AUDIENCE and AUTH_JWKS_URL are required/);
    expect(loadConfig(deployed(appEnv, authEnv())).auth).toEqual({
      issuer: authEnv().AUTH_ISSUER,
      audience: authEnv().AUTH_AUDIENCE,
      jwksUrl: authEnv().AUTH_JWKS_URL,
    });
  });

  it("leaves the route open in development and unit when no issuer is set", async () => {
    expect(loadConfig({ APP_ENV: "unit" }).auth).toBeUndefined();
    expect(loadConfig({ APP_ENV: "development" }).auth).toBeUndefined();
  });

  it.each([
    [{ AUTH_ISSUER: "https://a.invalid/" }, /AUTH_AUDIENCE and AUTH_JWKS_URL/],
    [{ AUTH_ISSUER: "https://a.invalid/", AUTH_AUDIENCE: "app" }, /AUTH_JWKS_URL/],
  ])("refuses a half-configured issuer %j", (env, error) => {
    expect(() => loadConfig({ APP_ENV: "unit", ...env })).toThrow(error);
  });

  it("requires https in deployed environments, and allows http://localhost only in development and unit", () => {
    const local = { AUTH_ISSUER: "http://localhost:9000/", AUTH_AUDIENCE: "app", AUTH_JWKS_URL: "http://localhost:9000/jwks" };
    expect(loadConfig({ APP_ENV: "development", ...local }).auth?.issuer).toBe(local.AUTH_ISSUER);
    expect(() => loadConfig(deployed("staging", local))).toThrow(/must be an https:\/\/ URL/);
    expect(() =>
      loadConfig({ APP_ENV: "unit", AUTH_ISSUER: "http://auth.example.com/", AUTH_AUDIENCE: "app", AUTH_JWKS_URL: "https://x.invalid/" })
    ).toThrow(/AUTH_ISSUER must be an https/);
  });

  it.each(["ROUTE_USER_RATE_LIMIT_MAX", "ROUTE_USER_RATE_LIMIT_WINDOW_SECONDS"])(
    "refuses %s set to 0, so the per-driver limit can't be switched off",
    (name) => {
      expect(() => loadConfig({ APP_ENV: "unit", [name]: "0" })).toThrow(new RegExp(name));
    }
  );
});
