import type { LatLng } from "@truckbeez/shared";
import { TRIPS, type Direction, type Trip } from "../live/tunnelBans/cases.js";

/**
 * A made-up HERE for the tunnel ban runner: it answers any request from the plan with a route
 * through the tunnel or round it, depending on which bans its pretend map holds. No network.
 */

export interface FakeStretch {
  points: LatLng[];
  roadNumbers?: string[];
  names?: string[];
  tunnel?: boolean;
  /** Indexes into the section's notices. */
  notices?: number[];
}

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

function encodeValue(value: number): string {
  let rest = value;
  let out = "";
  while (rest >= 32) {
    out += ALPHABET[(rest % 32) + 32];
    rest = Math.floor(rest / 32);
  }
  return out + ALPHABET[rest];
}

/** Flexible polyline, 5 decimals, 2D: the reverse of src/routing/flexiblePolyline.ts. */
export function encodeFlexiblePolyline(points: readonly LatLng[]): string {
  const signed = (n: number) => encodeValue(n < 0 ? -n * 2 - 1 : n * 2);
  let [lat, lng] = [0, 0];
  let out = encodeValue(1) + encodeValue(5);
  for (const p of points) {
    const next = [Math.round(p.lat * 1e5), Math.round(p.lng * 1e5)];
    out += signed(next[0] - lat) + signed(next[1] - lng);
    [lat, lng] = next;
  }
  return out;
}

export function fakeAnswer(stretches: readonly FakeStretch[], notices: unknown[] = [], routeHandle?: string) {
  const line: LatLng[] = [];
  const spans = stretches.map((s) => {
    const offset = line.length;
    line.push(...s.points);
    return {
      offset,
      names: (s.names ?? []).map((value) => ({ value, language: "en" })),
      routeNumbers: (s.roadNumbers ?? []).map((value) => ({ value, language: "en" })),
      streetAttributes: s.tunnel ? ["tunnel", "motorway"] : ["motorway"],
      ...(s.notices ? { notices: s.notices } : {}),
    };
  });
  return {
    routes: [
      {
        id: "made-up",
        ...(routeHandle ? { routeHandle } : {}),
        sections: [
          { polyline: encodeFlexiblePolyline(line), summary: { duration: 600, length: 9000 }, actions: [], notices, spans },
        ],
      },
    ],
  };
}

export const restrictionNotice = (detail: Record<string, unknown>) => ({
  title: "Violated vehicle restriction.",
  code: "violatedVehicleRestriction",
  severity: "critical",
  details: [{ type: "restriction", cause: "Route violates vehicle restriction", ...detail }],
});

export type BanKind = "goods" | "category" | "none";

export interface FakeMap {
  /** How the map holds each trip's ban. Default: US bans by goods, the UK one by category, none on the allowed trip. */
  ban?: (trip: Trip) => BanKind;
  /** The detour a banned truck gets. Default: a road well away from every tunnel. */
  detour?: (trip: Trip) => FakeStretch[] | undefined;
  /** Changes the route a truck with no hazmat gets. */
  normalRoute?: (trip: Trip) => FakeStretch[] | undefined;
}

const defaultBan = (trip: Trip): BanKind => (trip.role === "ban" ? "goods" : trip.role === "setup" ? "category" : "none");

/** What the pretend bans forbid. Class 9 alone stays allowed at Hampton Roads, as in Virginia's rule. */
const forbiddenGoods = (trip: Trip) => (trip.id === 1 ? ["flammable", "poison", "poisonousInhalation"] : ["any"]);

export const throughTunnel = (trip: Trip): FakeStretch[] => {
  const point = trip.tunnel.point!;
  return [
    { points: [trip.from], names: ["Start St"] },
    {
      points: [
        { lat: point.lat - 0.004, lng: point.lng },
        { lat: point.lat + 0.004, lng: point.lng },
      ],
      roadNumbers: [trip.tunnel.roadNumbers[0]],
      tunnel: true,
    },
    { points: [trip.to], names: ["End St"] },
  ];
};

export const roundTunnel = (trip: Trip): FakeStretch[] => [
  { points: [trip.from], names: ["Start St"] },
  { points: [{ lat: trip.from.lat + 0.3, lng: trip.from.lng + 0.5 }], roadNumbers: ["US-999"] },
  { points: [trip.to], names: ["End St"] },
];

const samePlace = (a: LatLng, text: string | null) => text === `${a.lat},${a.lng}`;

export function answerFor(url: URL, map: FakeMap = {}): unknown {
  const params = url.searchParams;
  const handle = decodeURIComponent(url.pathname.split("/v8/routes/")[1] ?? "");
  const [trip, direction]: [Trip | undefined, Direction] = handle
    ? [TRIPS.find((t) => handle.startsWith(`handle/${t.id}/`)), handle.endsWith("back") ? "back" : "there"]
    : [
        TRIPS.find((t) => samePlace(t.from, params.get("origin")) || samePlace(t.to, params.get("origin"))),
        TRIPS.some((t) => samePlace(t.from, params.get("origin"))) ? "there" : "back",
      ];
  if (!trip) throw new Error("the made-up map doesn't know this trip");

  const goods = params.get("vehicle[shippedHazardousGoods]")?.split(",") ?? [];
  const kind = (map.ban ?? defaultBan)(trip);
  const forbidden = forbiddenGoods(trip);
  const banned =
    (kind === "goods" && goods.some((g) => forbidden[0] === "any" || forbidden.includes(g))) ||
    (kind === "category" && params.get("vehicle[tunnelCategory]") === "B");

  const newHandle = `handle/${trip.id}/${direction}`;
  const normal = map.normalRoute?.(trip) ?? throughTunnel(trip);
  if (!banned) return fakeAnswer(normal, [], newHandle);
  if (!handle) return fakeAnswer(map.detour?.(trip) ?? roundTunnel(trip), [], newHandle);
  const detail = kind === "goods" ? { forbiddenHazardousGoods: forbidden[0] === "any" ? "any" : forbidden } : { tunnelCategory: "C" };
  return fakeAnswer(
    normal.map((s) => (s.tunnel ? { ...s, notices: [0] } : s)),
    [restrictionNotice(detail)]
  );
}

/** A `fetch` that answers from the pretend map and records what it was asked. */
export function fakeHereFetch(map: FakeMap = {}): { fetchFn: typeof fetch; urls: URL[] } {
  const urls: URL[] = [];
  const fetchFn = (async (input: URL | string) => {
    const url = new URL(input);
    urls.push(url);
    return new Response(JSON.stringify(answerFor(url, map)), { status: 200 });
  }) as unknown as typeof fetch;
  return { fetchFn, urls };
}
