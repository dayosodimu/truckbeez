import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { createHereProvider } from "../src/routing/hereProvider.js";
import { RoutingProviderError, type RoutingProvider } from "../src/routing/index.js";
import {
  compliantRoute,
  DRY_VAN,
  fakeHereKey,
  fetchReturning,
  jsonResponse,
  routeRequest,
  violatingRoute,
} from "./helpers/here.js";
import { fakeSecret } from "./helpers/fakeSecrets.js";

const config = loadConfig({ APP_ENV: "unit", APP_VERSION: "test-sha" });
const quietLogger = () => ({ warn: vi.fn(), error: vi.fn() });

const appWithHere = (body: unknown, logger = quietLogger()) =>
  createApp(config, {
    routingProvider: createHereProvider({ apiKey: fakeHereKey(), fetchFn: fetchReturning(jsonResponse(body)) }),
    logger,
  });

const appWithFetch = (fetchFn: typeof fetch) =>
  createApp(config, { routingProvider: createHereProvider({ apiKey: fakeHereKey(), fetchFn }), logger: quietLogger() });

const failingProvider = (error: Error): RoutingProvider => ({
  name: "here",
  route: async () => {
    throw error;
  },
});

describe("HERE key protection (PR #15 review F4, F5)", () => {
  it("@routing-safety refuses redirects, so the key in the URL never reaches another host", async () => {
    const fetchFn = vi.fn(fetchReturning(jsonResponse(compliantRoute())));
    await request(appWithFetch(fetchFn as unknown as typeof fetch)).post("/api/route").send(routeRequest());
    expect(fetchFn).toHaveBeenCalledOnce();
    expect(fetchFn.mock.calls[0][1]).toMatchObject({ redirect: "error" });
  });

  it("redacts the configured HERE key from provider-error log lines", async () => {
    const key = fakeSecret();
    const keyedConfig = loadConfig({ APP_ENV: "unit", HERE_API_KEY: key });
    const logger = quietLogger();
    const app = createApp(keyedConfig, {
      routingProvider: failingProvider(new RoutingProviderError(`upstream said ?apiKey=${key} and ${key}`)),
      logger,
    });
    const res = await request(app).post("/api/route").send(routeRequest());
    expect(res.status).toBe(502);
    const logged = JSON.stringify(logger.warn.mock.calls);
    expect(logged).toContain("routing provider error");
    expect(logged).not.toContain(key);
  });
});

describe("POST /api/route", () => {
  it("returns a compliant route", async () => {
    const res = await request(appWithHere(compliantRoute())).post("/api/route").send(routeRequest());
    expect(res.status).toBe(200);
    expect(res.body.geometry).toHaveLength(4);
    expect(res.body.isDemo).toBe(false);
  });

  it("@routing-safety returns 422 NO_SAFE_ROUTE with reasons and no geometry for a violating route", async () => {
    const notice = { title: "Violated vehicle restriction.", code: "violatedVehicleRestriction", severity: "critical" };
    const res = await request(appWithHere(violatingRoute(notice))).post("/api/route").send(routeRequest());
    expect(res.status).toBe(422);
    expect(res.body).toEqual({
      error: {
        code: "NO_SAFE_ROUTE",
        message: "No truck-safe route found for this vehicle.",
        details: { reasons: ["Violated vehicle restriction."], safetyAssumptions: [] },
      },
    });
    expect(JSON.stringify(res.body)).not.toMatch(/geometry|polyline/);
  });

  it("@routing-safety returns 422 when HERE finds no route at all", async () => {
    const res = await request(appWithHere({ routes: [], notices: [{ code: "noRouteFound" }] }))
      .post("/api/route")
      .send(routeRequest({ ...DRY_VAN, hazmatClasses: [1], tunnelCategory: "B" }));
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe("NO_SAFE_ROUTE");
  });

  it.each([
    ["no truck profile", { origin: routeRequest().origin, destination: routeRequest().destination }],
    ["hazmat class 10", routeRequest({ ...DRY_VAN, hazmatClasses: [10 as never] })],
    ["free-text hazmat", { ...routeRequest(), truck: { ...DRY_VAN, hazmat: ["flammable"] } }],
    ["tunnel category A", { ...routeRequest(), truck: { ...DRY_VAN, tunnelCategory: "A" } }],
    ["latitude out of range", { ...routeRequest(), origin: { lat: 91, lng: 0 } }],
  ])("@routing-safety rejects a request with %s (400, engine not called)", async (_name, body) => {
    const route = vi.fn();
    const app = createApp(config, { routingProvider: { name: "spy", route }, logger: quietLogger() });
    const res = await request(app).post("/api/route").send(body);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("INVALID_REQUEST");
    expect(route).not.toHaveBeenCalled();
  });

  it("returns 502 for a provider error without exposing the detail", async () => {
    const logger = quietLogger();
    const app = createApp(config, {
      routingProvider: failingProvider(new RoutingProviderError("HERE responded with HTTP 503", 503)),
      logger,
    });
    const res = await request(app).post("/api/route").send(routeRequest());
    expect(res.status).toBe(502);
    expect(res.body.error.code).toBe("ROUTING_PROVIDER_ERROR");
    expect(JSON.stringify(res.body)).not.toContain("HTTP 503");
    expect(logger.warn).toHaveBeenCalledOnce();
  });

  it("returns 500 for an unexpected error and does not log its message", async () => {
    const logger = quietLogger();
    const app = createApp(config, { routingProvider: failingProvider(new Error("boom")), logger });
    const res = await request(app).post("/api/route").send(routeRequest());
    expect(res.status).toBe(500);
    expect(res.body.error.code).toBe("INTERNAL_ERROR");
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain("boom");
  });

  it("reports no safety assumptions for a load that needs none", async () => {
    const res = await request(appWithHere(compliantRoute()))
      .post("/api/route")
      .send(routeRequest({ ...DRY_VAN, hazmatClasses: [3], tunnelCategory: "D" }));
    expect(res.status).toBe(200);
    expect(res.body.safetyAssumptions).toEqual([]);
  });

  it.each([
    [[2], [2]],
    [[6], [6]],
    [[2, 3, 6], [2, 6]],
  ])("@routing-safety tells the driver classes %j are routed as inhalation hazards", async (declared, assumed) => {
    const res = await request(appWithHere(compliantRoute()))
      .post("/api/route")
      .send(routeRequest({ ...DRY_VAN, hazmatClasses: declared as never, tunnelCategory: "B" }));
    expect(res.status).toBe(200);
    expect(res.body.safetyAssumptions).toEqual([
      { code: "HAZMAT_INHALATION_ASSUMED", hazmatClasses: assumed, message: expect.stringContaining("inhalation hazard") },
    ]);
  });

  it("@routing-safety BR-59: a declared 2.2 load is not told about an inhalation assumption", async () => {
    const res = await request(appWithHere(compliantRoute()))
      .post("/api/route")
      .send(routeRequest({ ...DRY_VAN, hazmatClasses: [2], hazmatDivisions: ["2.2"], tunnelCategory: "C" }));
    expect(res.status).toBe(200);
    expect(res.body.safetyAssumptions).toEqual([]);
  });

  it("@routing-safety BR-59: a division without its class is a 400 and HERE is never called", async () => {
    const fetchFn = vi.fn();
    const res = await request(appWithFetch(fetchFn as unknown as typeof fetch))
      .post("/api/route")
      .send(routeRequest({ ...DRY_VAN, hazmatClasses: [3], hazmatDivisions: ["2.1"] }));
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("INVALID_REQUEST");
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("@routing-safety keeps the inhalation assumption on a 422 so the driver knows why", async () => {
    const notice = { title: "Violated avoid tunnel.", code: "violatedAvoidTunnel", severity: "critical" };
    const res = await request(appWithHere(violatingRoute(notice)))
      .post("/api/route")
      .send(routeRequest({ ...DRY_VAN, hazmatClasses: [2], tunnelCategory: "C" }));
    expect(res.status).toBe(422);
    expect(res.body.error.details.safetyAssumptions[0].code).toBe("HAZMAT_INHALATION_ASSUMED");
    expect(JSON.stringify(res.body)).not.toMatch(/geometry|polyline/);
  });

  describe("@routing-safety BR-73 a hazmat load with no tunnel category", () => {
    const hereUrl = (fetchFn: { mock: { calls: unknown[][] } }) => new URL(String(fetchFn.mock.calls[0][0]));
    const tunnelAssumption = {
      code: "TUNNEL_CATEGORY_ASSUMED",
      hazmatClasses: [3, 9],
      message: expect.stringContaining("category B"),
    };

    it("@routing-safety BR-73 is routed as tunnel category B and the driver is told", async () => {
      const fetchFn = vi.fn(fetchReturning(jsonResponse(compliantRoute())));
      const res = await request(appWithFetch(fetchFn as unknown as typeof fetch))
        .post("/api/route")
        .send(routeRequest({ ...DRY_VAN, hazmatClasses: [9, 3] }));
      expect(res.status).toBe(200);
      expect(hereUrl(fetchFn).searchParams.get("vehicle[tunnelCategory]")).toBe("B");
      expect(res.body.safetyAssumptions).toEqual([tunnelAssumption]);
    });

    it("@routing-safety BR-73 keeps the tunnel assumption on a 422 so the driver knows why", async () => {
      const notice = { title: "Violated avoid tunnel.", code: "violatedAvoidTunnel", severity: "critical" };
      const res = await request(appWithHere(violatingRoute(notice)))
        .post("/api/route")
        .send(routeRequest({ ...DRY_VAN, hazmatClasses: [3, 9] }));
      expect(res.status).toBe(422);
      expect(res.body.error.details.safetyAssumptions).toEqual([tunnelAssumption]);
      expect(JSON.stringify(res.body)).not.toMatch(/geometry|polyline/);
    });

    it("@routing-safety BR-73 reports both assumptions for a class 2 load with no division or category", async () => {
      const res = await request(appWithHere(compliantRoute()))
        .post("/api/route")
        .send(routeRequest({ ...DRY_VAN, hazmatClasses: [2] }));
      expect(res.status).toBe(200);
      expect(res.body.safetyAssumptions.map((a: { code: string }) => a.code)).toEqual([
        "HAZMAT_INHALATION_ASSUMED",
        "TUNNEL_CATEGORY_ASSUMED",
      ]);
    });

    it("@routing-safety BR-73 a declared category is sent as given, with no tunnel assumption", async () => {
      const fetchFn = vi.fn(fetchReturning(jsonResponse(compliantRoute())));
      const res = await request(appWithFetch(fetchFn as unknown as typeof fetch))
        .post("/api/route")
        .send(routeRequest({ ...DRY_VAN, hazmatClasses: [3], tunnelCategory: "E" }));
      expect(res.status).toBe(200);
      expect(hereUrl(fetchFn).searchParams.get("vehicle[tunnelCategory]")).toBe("E");
      expect(res.body.safetyAssumptions).toEqual([]);
    });

    it("@routing-safety BR-73 a load with no hazmat gets no tunnel category and no assumption", async () => {
      const fetchFn = vi.fn(fetchReturning(jsonResponse(compliantRoute())));
      const res = await request(appWithFetch(fetchFn as unknown as typeof fetch)).post("/api/route").send(routeRequest());
      expect(res.status).toBe(200);
      expect(hereUrl(fetchFn).searchParams.has("vehicle[tunnelCategory]")).toBe(false);
      expect(res.body.safetyAssumptions).toEqual([]);
    });
  });

  it("serves the demo route in APP_ENV=unit when no key is configured", async () => {
    const res = await request(createApp(config)).post("/api/route").send(routeRequest());
    expect(res.status).toBe(200);
    expect(res.body.isDemo).toBe(true);
  });
});
