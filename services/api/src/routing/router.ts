import { Router, type Response } from "express";
import type { ZodError } from "zod";
import {
  MESSAGES,
  routeRequestSchema,
  type ApiError,
  type ApiErrorCode,
  type InvalidRequestDetails,
  type RouteResponse,
} from "@truckbeez/shared";
import { DEFAULT_ROUTE_LIMITS } from "../config.js";
import { greatCircleKm } from "./distance.js";
import { hazmatSafetyAssumptions } from "./hazmat.js";
import { redact, type Secret } from "../secrets.js";
import { RoutingProviderError, type RoutingProvider } from "./types.js";

export type RouteLogger = Pick<Console, "warn" | "error">;

export const sendError = (res: Response, status: number, code: ApiErrorCode, message: string, details?: unknown) => {
  const body: ApiError = { error: { code, message, ...(details === undefined ? {} : { details }) } };
  res.status(status).json(body);
};

/**
 * BR-77: like zod's `flatten()`, but keyed by the full path ("truck.heightM") rather than the
 * top-level key ("truck"), so a client can highlight the exact field. Values are never echoed:
 * zod's message for a bad enum value quotes it, so that one is reworded.
 */
export function invalidRequestDetails(error: ZodError): InvalidRequestDetails {
  const details: InvalidRequestDetails = { formErrors: [], fieldErrors: {} };
  for (const issue of error.issues) {
    const message = issue.code === "invalid_enum_value" ? `Must be one of: ${issue.options.join(", ")}` : issue.message;
    if (issue.path.length === 0) details.formErrors.push(message);
    else (details.fieldErrors[issue.path.join(".")] ??= []).push(message);
  }
  return details;
}

/** `POST /api/route`: UC-03 plan a truck-safe route, UC-04 no truck-safe route available. */
export function createRouteRouter(
  provider: RoutingProvider,
  logger: RouteLogger = console,
  /** Redacted from every log line as defence in depth (PR #15 review F4). */
  secrets: readonly (Secret | undefined)[] = [],
  /** BR-75: refuse trips longer than this before spending a HERE call on them. */
  { maxDistanceKm }: { maxDistanceKm: number } = { maxDistanceKm: DEFAULT_ROUTE_LIMITS.maxDistanceKm }
): Router {
  const router = Router();

  router.post("/", async (req, res) => {
    const parsed = routeRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      sendError(res, 400, "INVALID_REQUEST", MESSAGES.invalidRequest, invalidRequestDetails(parsed.error));
      return;
    }

    const distanceKm = greatCircleKm(parsed.data.origin, parsed.data.destination);
    if (distanceKm > maxDistanceKm) {
      sendError(res, 400, "ROUTE_TOO_LONG", MESSAGES.routeTooLong, { maxDistanceKm, distanceKm: Math.round(distanceKm) });
      return;
    }

    try {
      const result = await provider.route(parsed.data);
      // Reported on success and on 422: an assumption may be why the route is longer, or missing.
      const safetyAssumptions = hazmatSafetyAssumptions(parsed.data.truck);
      if (result.kind === "no_safe_route") {
        // 422 with no geometry at all: the app must have nothing to draw.
        sendError(res, 422, "NO_SAFE_ROUTE", MESSAGES.noSafeRoute, { reasons: result.reasons, safetyAssumptions });
        return;
      }
      const body: RouteResponse = { ...result.route, safetyAssumptions };
      res.json(body);
    } catch (error) {
      if (error instanceof RoutingProviderError) {
        // Provider error messages never contain the key or the HERE response body.
        logger.warn(JSON.stringify({ msg: "routing provider error", provider: provider.name, detail: redact(error.message, secrets) }));
        sendError(res, 502, "ROUTING_PROVIDER_ERROR", MESSAGES.routingProviderError);
        return;
      }
      logger.error(JSON.stringify({ msg: "unexpected routing error", provider: provider.name }));
      sendError(res, 500, "INTERNAL_ERROR", "Something went wrong");
    }
  });

  return router;
}
