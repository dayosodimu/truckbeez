import { z } from "zod";

/**
 * API contracts for `POST /api/route` (UC-03, UC-04).
 *
 * ADR-0003 step A keeps these inside the API; step B moves this file unchanged to
 * `packages/shared` so the mobile app validates the same schemas.
 *
 * Units are metric on the wire (metres, kilograms); the app converts for display.
 */

/** UN hazard classes 1–9. */
export const HAZMAT_CLASS_LABELS = {
  1: "Explosives",
  2: "Gases",
  3: "Flammable liquids",
  4: "Flammable solids",
  5: "Oxidizers & organic peroxides",
  6: "Toxic & infectious substances",
  7: "Radioactive material",
  8: "Corrosives",
  9: "Miscellaneous dangerous goods",
} as const;

export type HazmatClass = keyof typeof HAZMAT_CLASS_LABELS;

export const HAZMAT_CLASSES = Object.keys(HAZMAT_CLASS_LABELS).map(Number) as HazmatClass[];

/** An unknown class is rejected, never dropped: dropping it would route the truck as if it carried nothing. */
export const hazmatClassSchema = z
  .number()
  .int()
  .min(1)
  .max(9)
  .transform((n) => n as HazmatClass);

/**
 * UN divisions the server can use to refine classes 2 and 6 (BR-59, ADR-0003 S1/S2).
 * Other divisions (1.x, 4.x, 5.x) don't change the HERE categories, so they aren't accepted:
 * an unexpected value is a 400, never silently ignored.
 */
export const HAZMAT_DIVISIONS = ["2.1", "2.2", "2.3", "6.1", "6.2"] as const;
export const hazmatDivisionSchema = z.enum(HAZMAT_DIVISIONS);
export type HazmatDivision = z.infer<typeof hazmatDivisionSchema>;

/** ADR tunnel restriction code. B is the most restrictive, E the least. */
export const TUNNEL_CATEGORIES = ["B", "C", "D", "E"] as const;
export const tunnelCategorySchema = z.enum(TUNNEL_CATEGORIES);
export type TunnelCategory = z.infer<typeof tunnelCategorySchema>;

/**
 * Sent with every route request. `strict()` rejects unknown keys, so a client sending the
 * old `hazmat: [...]` or `heightCm` fields gets a 400 instead of a non-hazmat route.
 * `hazmatClasses` is required (send `[]` for none): a missing field must not mean "no hazmat".
 */
export const truckProfileSchema = z
  .object({
    heightM: z.number().positive().max(6),
    widthM: z.number().positive().max(5),
    lengthM: z.number().positive().max(50),
    grossWeightKg: z.number().positive().max(200_000),
    axleCount: z.number().int().min(2).max(20),
    hazmatClasses: z
      .array(hazmatClassSchema)
      .max(9)
      .refine((classes) => new Set(classes).size === classes.length, {
        message: "Hazmat classes must not repeat",
      }),
    /**
     * Optional. A hazmat load without it is routed as category B, the strictest, and the
     * response says so with a TUNNEL_CATEGORY_ASSUMED safety assumption (BR-73).
     */
    tunnelCategory: tunnelCategorySchema.optional(),
    /**
     * Optional (BR-59). Omit when unknown: classes 2 and 6 are then routed as inhalation
     * hazards and the response says so. Each division's class must be in `hazmatClasses`.
     */
    hazmatDivisions: z
      .array(hazmatDivisionSchema)
      .max(HAZMAT_DIVISIONS.length)
      .refine((divisions) => new Set(divisions).size === divisions.length, {
        message: "Hazmat divisions must not repeat",
      })
      .optional(),
    /**
     * Optional (BR-59): the shipping papers say "Inhalation Hazard" (PIH/TIH, 49 CFR 171.8).
     * `true` always sends HERE's poisonousInhalation; `false` only drops it for a declared 6.1.
     */
    inhalationHazard: z.boolean().optional(),
  })
  .strict()
  .superRefine((truck, ctx) => {
    for (const division of truck.hazmatDivisions ?? []) {
      if (!truck.hazmatClasses.includes(Number(division.split(".")[0]) as HazmatClass)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["hazmatDivisions"],
          message: `Division ${division} needs its class in hazmatClasses`,
        });
      }
    }
    if (truck.inhalationHazard !== undefined && truck.hazmatClasses.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["inhalationHazard"],
        message: "inhalationHazard needs at least one hazmat class",
      });
    }
    if (truck.inhalationHazard === false && truck.hazmatDivisions?.includes("2.3")) {
      // 2.3 is a toxic-by-inhalation gas by definition: the profile contradicts itself.
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["inhalationHazard"],
        message: "Division 2.3 is always an inhalation hazard",
      });
    }
  });

export type TruckProfile = z.infer<typeof truckProfileSchema>;

export const latLngSchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
});
export type LatLng = z.infer<typeof latLngSchema>;

/** Body of `POST /api/route`. The full truck profile is required on every request. */
export const routeRequestSchema = z.object({
  origin: latLngSchema,
  destination: latLngSchema,
  truck: truckProfileSchema,
});
export type RouteRequest = z.infer<typeof routeRequestSchema>;

export interface RouteInstruction {
  text: string;
  distanceM: number;
  durationS: number;
}

/**
 * A conservative assumption the server made because the truck profile lacks detail.
 * Shown to the driver with the route (or with "no safe route") so a longer route, or no
 * route, is never a silent surprise. Removed per code as the profile gains the detail.
 */
export type SafetyAssumptionCode = "HAZMAT_INHALATION_ASSUMED" | "TUNNEL_CATEGORY_ASSUMED";

export interface SafetyAssumption {
  code: SafetyAssumptionCode;
  /** The declared classes the assumption applies to. */
  hazmatClasses: HazmatClass[];
  /** Driver-facing, plain language. */
  message: string;
}

/** Success body of `POST /api/route`. */
export interface RouteResponse {
  geometry: LatLng[];
  distanceM: number;
  durationS: number;
  instructions: RouteInstruction[];
  /** Restrictions the route avoided, for the "Low bridge on Main St avoided" notice (UC-03 step 8). */
  avoidedRestrictions: string[];
  /** True for the straight-line development route, which ignores every restriction. */
  isDemo: boolean;
  /** Conservative assumptions applied to this request. Empty when none were needed. */
  safetyAssumptions: SafetyAssumption[];
}

export type ApiErrorCode =
  | "INVALID_REQUEST"
  | "NO_SAFE_ROUTE"
  | "ROUTING_PROVIDER_ERROR"
  | "NOT_FOUND"
  | "INTERNAL_ERROR"
  /** Too many route requests from this client; back off per the Retry-After header (BR-75). */
  | "RATE_LIMITED"
  /** Origin and destination are further apart than the API will route in one request (BR-75). */
  | "ROUTE_TOO_LONG"
  /** No access token: sign in (BR-82). */
  | "AUTH_REQUIRED"
  /** The access token is not valid for this API: sign in again (BR-82). */
  | "INVALID_TOKEN"
  /** The access token has expired: refresh once, then sign in (BR-82, API spec 401). */
  | "TOKEN_EXPIRED";

export interface ApiError {
  error: {
    code: ApiErrorCode;
    message: string;
    details?: unknown;
  };
}

/** `details` of an INVALID_REQUEST from `POST /api/route`. Never contains the rejected values. */
export interface InvalidRequestDetails {
  /** Problems with the request body as a whole, e.g. it isn't an object. */
  formErrors: string[];
  /** Messages by the field's full dotted path, e.g. `truck.heightM` or `truck.hazmatClasses.0`. */
  fieldErrors: Record<string, string[]>;
}

/** Driver-facing messages, worded as in UC-03 and UC-04. */
export const MESSAGES = {
  invalidRequest: "Couldn't plan a route. Check your truck details.",
  noSafeRoute: "No truck-safe route found for this vehicle.",
  routingProviderError: "Couldn't reach the routing service. Try again.",
  rateLimited: "Too many route requests. Wait a minute and try again.",
  routeTooLong: "That trip is too long to plan as one route. Pick a closer destination.",
  authRequired: "Sign in to plan a route.",
  invalidToken: "Your sign-in isn't valid. Sign in again.",
  tokenExpired: "Your sign-in has expired. Sign in again.",
  demoRouteSuffix: "(demo route)",
  hazmatInhalationAssumed:
    "Your gas or toxic load is routed as an inhalation hazard because your truck profile doesn't say its hazmat division or whether it's an inhalation hazard. Some roads and tunnels may be avoided.",
  tunnelCategoryAssumed:
    "Your hazmat load is routed with the strictest tunnel rules (category B) because your truck profile doesn't say its tunnel category. Some tunnels may be avoided.",
} as const;
