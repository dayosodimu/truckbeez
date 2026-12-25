import type { LatLng } from "@truckbeez/shared";
import { z } from "zod";
import { greatCircleKm } from "../../../src/routing/distance.js";
import { decodeFlexiblePolyline } from "../../../src/routing/flexiblePolyline.js";
import { buildHereRouteUrl, isCriticalNotice, parseHereResponse } from "../../../src/routing/hereProvider.js";
import { redact, type Secret } from "../../../src/secrets.js";
import { MAX_REQUESTS, routeRequestFor, type PlannedRequest } from "./cases.js";

/**
 * Builds the live requests from TruckBeez's own request builder, so step B is exactly what the
 * API sends, and reads the parts of HERE's answer the app drops: which stretches are tunnels,
 * and what each notice says is forbidden.
 */

/** Added to the app's request: a handle to re-check the route, and the details of each stretch of road. */
const EXTRA_RETURN = "routeHandle";
const SPANS = "notices,names,routeNumbers,streetAttributes";

/** `departureTime` has no zone, so HERE reads it as local time at the start of the trip. */
export function buildLiveUrl(planned: PlannedRequest, key: string, departureTime: string, handle?: string): URL {
  const url = buildHereRouteUrl(routeRequestFor(planned), key);
  const params = url.searchParams;
  params.set("return", `${params.get("return")},${EXTRA_RETURN}`);
  params.set("spans", SPANS);
  params.set("departureTime", departureTime);

  if (planned.step === "D") params.delete("vehicle[tunnelCategory]");
  if (planned.step === "C") {
    if (!handle) throw new Error("Step C needs the route handle from step A");
    url.pathname += `/${encodeURIComponent(handle)}`;
    params.delete("origin");
    params.delete("destination");
  }
  return url;
}

/** The request without its key, for the report. A route handle is long and opaque, so it's shortened too. */
export function urlWithoutKey(url: URL): string {
  const copy = new URL(url);
  copy.searchParams.delete("apiKey");
  copy.pathname = copy.pathname.replace(/^(\/v8\/routes\/).+$/, "$1ROUTE-HANDLE");
  return decodeURIComponent(copy.toString());
}

// ---------- reading an answer ----------

const localized = z.array(z.object({ value: z.string() })).optional();

const noticeSchema = z.object({
  title: z.string().optional(),
  code: z.string().optional(),
  severity: z.string().optional(),
  details: z
    .array(
      z.object({
        forbiddenHazardousGoods: z.union([z.string(), z.array(z.string())]).optional(),
        tunnelCategory: z.string().optional(),
      })
    )
    .optional(),
});
export type LiveNotice = z.infer<typeof noticeSchema>;

const answerSchema = z.object({
  notices: z.array(noticeSchema).optional(),
  routes: z
    .array(
      z.object({
        routeHandle: z.string().optional(),
        sections: z.array(
          z.object({
            polyline: z.string(),
            notices: z.array(noticeSchema).optional(),
            spans: z
              .array(
                z.object({
                  offset: z.number().int().min(0).optional(),
                  names: localized,
                  routeNumbers: localized,
                  streetAttributes: z.array(z.string()).optional(),
                  /** Indexes into the section's notices. */
                  notices: z.array(z.number().int()).optional(),
                })
              )
              .optional(),
          })
        ),
      })
    )
    .optional(),
});

/** A piece of the route with one set of road details. */
export interface Stretch {
  roadNumbers: string[];
  names: string[];
  tunnel: boolean;
  points: LatLng[];
  notices: LiveNotice[];
}

export interface RouteFacts {
  /** What the TruckBeez API would do with this answer: show a route, or "no safe route". */
  appOutcome: "route" | "no_safe_route";
  hasRoute: boolean;
  handle?: string;
  stretches: Stretch[];
  notices: LiveNotice[];
  criticalNotices: LiveNotice[];
}

/**
 * Throws when a route comes back without road details. Reading that as "no tunnel used" would
 * turn a broken answer into a pass.
 */
export function readAnswer(body: unknown): RouteFacts {
  const parsed = answerSchema.safeParse(body);
  if (!parsed.success) {
    throw new Error(`answer has an unexpected shape at ${parsed.error.issues[0].path.join(".") || "the top level"}`);
  }
  const { routes = [], notices: topNotices = [] } = parsed.data;
  const route = routes[0];

  const stretches = (route?.sections ?? []).flatMap((section) => {
    const line = decodeFlexiblePolyline(section.polyline);
    const spans = section.spans ?? [];
    return spans.map((span, i): Stretch => {
      const start = span.offset ?? 0;
      const end = spans[i + 1]?.offset ?? line.length - 1;
      return {
        roadNumbers: (span.routeNumbers ?? []).map((n) => n.value),
        names: (span.names ?? []).map((n) => n.value),
        tunnel: (span.streetAttributes ?? []).includes("tunnel"),
        points: line.slice(start, end + 1),
        notices: (span.notices ?? []).flatMap((index) => section.notices?.[index] ?? []),
      };
    });
  });
  if (route && !stretches.some((s) => s.roadNumbers.length > 0 || s.names.length > 0)) {
    throw new Error("route has no road details, so its tunnels can't be checked");
  }

  const notices = [...topNotices, ...(route?.sections ?? []).flatMap((s) => s.notices ?? [])];
  return {
    appOutcome: parseHereResponse(body).kind === "ok" ? "route" : "no_safe_route",
    hasRoute: Boolean(route),
    handle: route?.routeHandle,
    stretches,
    notices,
    criticalNotices: notices.filter(isCriticalNotice),
  };
}

/** Shortest distance from a point to a line, in metres. Flat-earth maths is fine at these distances. */
export function metresToLine(point: LatLng, line: readonly LatLng[]): number {
  if (line.length === 0) return Infinity;
  if (line.length === 1) return greatCircleKm(point, line[0]) * 1000;
  const lngScale = Math.cos((point.lat * Math.PI) / 180);
  let best = Infinity;
  for (let i = 1; i < line.length; i += 1) {
    const [a, b] = [line[i - 1], line[i]];
    const [ax, ay] = [(a.lng - point.lng) * lngScale, a.lat - point.lat];
    const [dx, dy] = [(b.lng - a.lng) * lngScale, b.lat - a.lat];
    const lengthSquared = dx * dx + dy * dy;
    const t = lengthSquared === 0 ? 0 : Math.min(1, Math.max(0, -(ax * dx + ay * dy) / lengthSquared));
    const nearest = { lat: a.lat + t * (b.lat - a.lat), lng: a.lng + t * (b.lng - a.lng) };
    best = Math.min(best, greatCircleKm(point, nearest) * 1000);
  }
  return best;
}

// ---------- sending ----------

/** Removes the key, plain or URL-encoded, from anything about to be shown or saved. */
export const withoutKey = (text: string, key: Secret): string =>
  redact(text.split(encodeURIComponent(key.reveal())).join("[redacted]"), [key]);

export class LiveRequestError extends Error {
  constructor(
    message: string,
    /** True when no other request can succeed either, e.g. HERE refused the key. */
    readonly stopRun = false
  ) {
    super(message);
    this.name = "LiveRequestError";
  }
}

export interface LiveClient {
  readonly sent: number;
  send(url: URL): Promise<unknown>;
}

export interface LiveClientOptions {
  key: Secret;
  fetchFn: typeof fetch;
  maxRequests?: number;
  pauseMs?: number;
  timeoutMs?: number;
}

const errorBodySchema = z.object({ title: z.string().optional(), code: z.string().optional(), cause: z.string().optional() });

/** Sends one request at a time, retries once when HERE is busy or unreachable, and never passes the cap. */
export function createLiveClient({
  key,
  fetchFn,
  maxRequests = MAX_REQUESTS,
  pauseMs = 300,
  timeoutMs = 30_000,
}: LiveClientOptions): LiveClient {
  let sent = 0;
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  const attempt = async (url: URL): Promise<{ response?: Response; failure?: string }> => {
    if (sent >= maxRequests) throw new LiveRequestError(`stopped at the cap of ${maxRequests} requests`, true);
    sent += 1;
    try {
      const response = await fetchFn(url, {
        headers: { Accept: "application/json" },
        redirect: "error", // the key is in the URL, so never follow it to another host
        signal: AbortSignal.timeout(timeoutMs),
      });
      return { response };
    } catch (error) {
      // Only the name: fetch errors can quote the URL, which holds the key.
      return { failure: (error as Error).name };
    }
  };

  return {
    get sent() {
      return sent;
    },
    async send(url) {
      let result = await attempt(url);
      const busy = !result.response || result.response.status === 429 || result.response.status >= 500;
      if (busy) {
        await pause(pauseMs * 10);
        result = await attempt(url);
      }
      await pause(pauseMs);

      const { response, failure } = result;
      if (!response) throw new LiveRequestError(`HERE couldn't be reached (${failure})`);
      if (response.status === 401) throw new LiveRequestError("HERE refused the key (HTTP 401)", true);
      if (!response.ok) {
        const parsed = errorBodySchema.safeParse(await response.json().catch(() => undefined));
        const { title, code, cause } = parsed.success ? parsed.data : {};
        const detail = [title, code, cause].filter(Boolean).join(", ");
        throw new LiveRequestError(withoutKey(`HTTP ${response.status}${detail ? `: ${detail}` : ""}`, key));
      }
      try {
        return await response.json();
      } catch {
        throw new LiveRequestError("HERE's answer isn't JSON");
      }
    },
  };
}
