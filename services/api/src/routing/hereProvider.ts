import type { RouteInstruction, RouteRequest } from "@truckbeez/shared";
import { z } from "zod";
import { decodeFlexiblePolyline } from "./flexiblePolyline.js";
import { effectiveTunnelCategory, toHereHazardousGoods } from "./hazmat.js";
import {
  RoutingProviderError,
  type RevealableSecret,
  type RouteResult,
  type RoutingProvider,
} from "./types.js";

/**
 * HERE Routing API v8, truck mode (ADR-0001). `buildHereRouteUrl` and `parseHereResponse`
 * are pure, so every safety rule is unit-tested (test/routing.test.ts, @routing-safety).
 */

export const HERE_ROUTES_URL = "https://router.hereapi.com/v8/routes";
const DEFAULT_TIMEOUT_MS = 10_000;

/**
 * The parts of a HERE response this module reads, checked before anything uses them (BR-71).
 * Fields we don't read are ignored, so HERE can add new ones without breaking routing.
 */
const hereNoticeSchema = z.object({
  title: z.string().optional(),
  code: z.string().optional(),
  severity: z.string().optional(),
});

const hereActionSchema = z.object({
  action: z.string().optional(),
  instruction: z.string().optional(),
  duration: z.number().optional(),
  length: z.number().optional(),
});

const hereSectionSchema = z.object({
  polyline: z.string().optional(),
  summary: z.object({ duration: z.number().optional(), length: z.number().optional() }).optional(),
  actions: z.array(hereActionSchema).optional(),
  notices: z.array(hereNoticeSchema).optional(),
});

const hereRoutesResponseSchema = z.object({
  routes: z.array(z.object({ sections: z.array(hereSectionSchema).optional() })).optional(),
  notices: z.array(hereNoticeSchema).optional(),
});

export type HereNotice = z.infer<typeof hereNoticeSchema>;
export type HereSection = z.infer<typeof hereSectionSchema>;
export type HereRoutesResponse = z.infer<typeof hereRoutesResponseSchema>;

/**
 * Where the response went wrong, for the log. Built from the path and type names only, never
 * from zod's message, which can quote the value: HERE's body must not reach a log line.
 */
const describeIssue = (issue: z.ZodIssue): string => {
  const problem = issue.code === "invalid_type" ? `expected ${issue.expected}, received ${issue.received}` : issue.code;
  return `${issue.path.join(".") || "body"}: ${problem}`;
};

/**
 * Rounds up to a whole unit. The value is first snapped to 6 decimals so floating-point
 * noise (4.11 * 100 = 411.00000000000006) doesn't add a phantom unit (BR-47).
 */
export const ceilWhole = (value: number): number => Math.ceil(Math.round(value * 1e6) / 1e6);

const metresToCentimetres = (metres: number): string => String(ceilWhole(metres * 100));

/**
 * Builds the HERE request. Dimensions and weight are rounded UP so the engine never sees
 * a smaller or lighter truck than the real one.
 */
export function buildHereRouteUrl(request: RouteRequest, apiKey: string): URL {
  const { origin, destination, truck } = request;
  const url = new URL(HERE_ROUTES_URL);
  const params = url.searchParams;

  params.set("transportMode", "truck");
  params.set("origin", `${origin.lat},${origin.lng}`);
  params.set("destination", `${destination.lat},${destination.lng}`);
  params.set("return", "polyline,summary,actions,instructions");
  params.set("vehicle[height]", metresToCentimetres(truck.heightM));
  params.set("vehicle[width]", metresToCentimetres(truck.widthM));
  params.set("vehicle[length]", metresToCentimetres(truck.lengthM));
  params.set("vehicle[grossWeight]", String(ceilWhole(truck.grossWeightKg)));
  params.set("vehicle[axleCount]", String(truck.axleCount));

  const goods = toHereHazardousGoods(truck);
  if (goods.length > 0) {
    params.set("vehicle[shippedHazardousGoods]", goods.join(","));
  }
  // A hazmat load with no declared category is sent as B, the strictest (BR-73): leaving it
  // out would let HERE route the load through tunnels with no ADR restriction at all.
  const tunnelCategory = effectiveTunnelCategory(truck);
  if (tunnelCategory) {
    params.set("vehicle[tunnelCategory]", tunnelCategory);
  }

  params.set("apiKey", apiKey);
  return url;
}

const noticeText = (notice: HereNotice): string => notice.title ?? notice.code ?? "Unknown restriction";

/**
 * Anything not explicitly `info` is critical. HERE adds critical notice codes over time and
 * recommends discarding routes that carry them, so an unknown or missing severity fails safe.
 */
export const isCriticalNotice = (notice: HereNotice): boolean => notice.severity !== "info";

/**
 * Turns a HERE response into a RouteResult.
 * HERE v8 still returns a route when no compliant one exists, flagged only by critical
 * notices (top level or in any section). Those routes are NEVER passed on: they become
 * `no_safe_route` with no geometry (UC-04). A response that cannot be read throws
 * RoutingProviderError (502), never a partial route.
 */
export function parseHereResponse(rawBody: unknown): RouteResult {
  const parsed = hereRoutesResponseSchema.safeParse(rawBody);
  if (!parsed.success) {
    throw new RoutingProviderError(`HERE response could not be read: ${describeIssue(parsed.error.issues[0])}`);
  }
  const body = parsed.data;
  const route = body.routes?.[0];
  const sections = route?.sections ?? [];

  if (!route || sections.length === 0) {
    return { kind: "no_safe_route", reasons: (body.notices ?? []).map(noticeText) };
  }

  const critical = [...(body.notices ?? []), ...sections.flatMap((s) => s.notices ?? [])].filter(isCriticalNotice);
  if (critical.length > 0) {
    return { kind: "no_safe_route", reasons: [...new Set(critical.map(noticeText))] };
  }

  let geometry;
  try {
    geometry = sections.flatMap((section) => {
      if (!section.polyline) throw new Error("route section has no polyline");
      return decodeFlexiblePolyline(section.polyline);
    });
  } catch (error) {
    throw new RoutingProviderError(`HERE response could not be read: ${(error as Error).message}`);
  }

  const instructions: RouteInstruction[] = sections.flatMap((section) =>
    (section.actions ?? []).flatMap((action) =>
      action.instruction
        ? [{ text: action.instruction, distanceM: action.length ?? 0, durationS: action.duration ?? 0 }]
        : []
    )
  );

  return {
    kind: "ok",
    route: {
      geometry,
      distanceM: sections.reduce((total, s) => total + (s.summary?.length ?? 0), 0),
      durationS: sections.reduce((total, s) => total + (s.summary?.duration ?? 0), 0),
      instructions,
      avoidedRestrictions: [],
      isDemo: false,
    },
  };
}

export interface HereProviderOptions {
  apiKey: RevealableSecret;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
}

export function createHereProvider({
  apiKey,
  fetchFn = fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
}: HereProviderOptions): RoutingProvider {
  return {
    name: "here",
    async route(request) {
      let response: Response;
      try {
        response = await fetchFn(buildHereRouteUrl(request, apiKey.reveal()), {
          headers: { Accept: "application/json" },
          // The key is in the URL, so a redirect would hand it to the new host (PR #15 review F5).
          redirect: "error",
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (error) {
        // Only the error name: fetch error messages and causes can include the URL, which holds the key.
        throw new RoutingProviderError(`HERE request failed: ${(error as Error).name}`);
      }

      if (!response.ok) {
        // The body is not read or passed on: HERE error bodies can echo the request URL.
        throw new RoutingProviderError(`HERE responded with HTTP ${response.status}`, response.status);
      }

      let body: unknown;
      try {
        body = await response.json();
      } catch {
        throw new RoutingProviderError("HERE returned a response that is not JSON");
      }
      return parseHereResponse(body);
    },
  };
}
