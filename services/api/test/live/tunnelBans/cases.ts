import type { LatLng, RouteRequest, TruckProfile } from "@truckbeez/shared";

/**
 * The cases for the live US tunnel ban test (BR-12): does HERE keep hazmat trucks out of the
 * US tunnels that ban them? Every ban names its official source. The rules were read on
 * Dec 25, 2026; check a source again before trusting a case that is months old.
 * How to run it, and what it costs: docs/qa/tunnel-ban-live-test.md.
 */

export interface Tunnel {
  name: string;
  /** Road numbers HERE may show for the tunnel, in any format: compared without spaces or hyphens. */
  roadNumbers: readonly string[];
  namePattern: RegExp;
  /** A point inside the tunnel (from Wikipedia): the second check. Watched tunnels go by road number and name only. */
  point?: LatLng;
  /** False when nobody has read the tunnel's hazmat rule yet: using it needs a person to look, not an automatic fail. */
  ruleChecked?: boolean;
}

/** A bridge where the legal level can't be told from the route line. */
export interface LevelCheck {
  name: string;
  point: LatLng;
  allowedLevel: RegExp;
  bannedLevel: RegExp;
}

export type Expectation = "banned" | "allowed";
export type LoadId = "poisonGas" | "gasoline" | "class9" | "categoryBOnly";

export interface Trip {
  id: number;
  name: string;
  from: LatLng;
  to: LatLng;
  tunnel: Tunnel;
  /** Nearby tunnels with a hazmat ban, which a detour must not use either. */
  watched: readonly Tunnel[];
  levelCheck?: LevelCheck;
  mainLoad: LoadId;
  /** Extra loads, checked one way only. */
  secondLoads: readonly LoadId[];
  expect: Partial<Record<LoadId, Expectation>>;
  /** ban: a US tunnel with a ban. allowed: a US tunnel without one. setup: proves the test itself works. */
  role: "ban" | "allowed" | "setup";
  rule: string;
  source: string;
  /** What to check on the day, before trusting the result. */
  beforeRunning?: string;
}

const M_PER_FT = 0.3048;

/**
 * 12 ft high, 8 ft wide, 65 ft long, 80,000 lb, 5 axles. Lower than every height limit at these
 * tunnels, so a detour can only be about the load.
 */
export const TEST_TRUCK: Omit<TruckProfile, "hazmatClasses"> = {
  heightM: 12 * M_PER_FT,
  widthM: 8 * M_PER_FT,
  lengthM: 65 * M_PER_FT,
  grossWeightKg: 36287.39,
  axleCount: 5,
};

type HazmatPart = Pick<TruckProfile, "hazmatClasses" | "hazmatDivisions" | "tunnelCategory">;

export const LOADS: Record<LoadId, { label: string; hazmat: HazmatPart }> = {
  poisonGas: { label: "poison gas (2.3)", hazmat: { hazmatClasses: [2], hazmatDivisions: ["2.3"] } },
  // TruckBeez never asks whether a load is bulk, so every class 3 load is treated as bulk ("restrict more").
  gasoline: { label: "bulk gasoline (class 3)", hazmat: { hazmatClasses: [3] } },
  class9: { label: "class 9 goods", hazmat: { hazmatClasses: [9] } },
  categoryBOnly: { label: "tunnel category B only", hazmat: { hazmatClasses: [], tunnelCategory: "B" } },
};

const VIRGINIA = "Virginia 24VAC30-61, amended Feb 25, 2026";

export const TRIPS: readonly Trip[] = [
  {
    id: 1,
    name: "Norfolk to Hampton, VA",
    from: { lat: 36.917, lng: -76.262 },
    to: { lat: 37.04, lng: -76.39 },
    tunnel: {
      name: "Hampton Roads",
      roadNumbers: ["I-64"],
      namePattern: /hampton roads/i,
      point: { lat: 36.987, lng: -76.306 },
    },
    watched: [
      { name: "Monitor-Merrimac", roadNumbers: ["I-664"], namePattern: /monitor|merrimac/i },
      { name: "Downtown", roadNumbers: ["I-264"], namePattern: /downtown tun/i },
      { name: "Midtown", roadNumbers: ["US-58"], namePattern: /midtown tun/i },
    ],
    mainLoad: "poisonGas",
    secondLoads: ["gasoline", "class9"],
    expect: { poisonGas: "banned", gasoline: "banned", class9: "allowed" },
    role: "ban",
    rule: "Poison gas is banned; flammable liquid only in containers up to 119 gallons; class 9 isn't restricted.",
    source: VIRGINIA,
  },
  {
    id: 2,
    name: "Across Baltimore, MD",
    from: { lat: 39.236, lng: -76.69 },
    to: { lat: 39.345, lng: -76.49 },
    tunnel: {
      name: "Fort McHenry",
      roadNumbers: ["I-95"],
      namePattern: /mc ?henry/i,
      point: { lat: 39.261, lng: -76.577 },
    },
    watched: [{ name: "Baltimore Harbor", roadNumbers: ["I-895"], namePattern: /harbor tun/i }],
    mainLoad: "gasoline",
    secondLoads: ["poisonGas"],
    expect: { gasoline: "banned", poisonGas: "banned" },
    role: "ban",
    rule: "Poison gas, flammable liquid and most other classes are banned.",
    source: "COMAR 11.07.01.04",
  },
  {
    id: 3,
    name: "Mobile to Spanish Fort, AL",
    from: { lat: 30.672, lng: -88.052 },
    to: { lat: 30.66, lng: -87.91 },
    tunnel: {
      name: "Wallace",
      roadNumbers: ["I-10"],
      namePattern: /wallace/i,
      point: { lat: 30.69, lng: -88.036 },
    },
    watched: [{ name: "Bankhead", roadNumbers: ["US-98"], namePattern: /bankhead/i, ruleChecked: false }],
    mainLoad: "gasoline",
    secondLoads: ["class9"],
    expect: { gasoline: "banned", class9: "banned" },
    role: "ban",
    rule: "All hazmat is banned.",
    source: "FMCSA route registry, Alabama (2018 sheet)",
    beforeRunning: "The newest federal sheet found is from 2018: check with the state DOT that the ban still stands.",
  },
  {
    id: 4,
    name: "Across downtown Seattle, WA",
    from: { lat: 47.572, lng: -122.334 },
    to: { lat: 47.661, lng: -122.347 },
    tunnel: {
      name: "SR 99",
      roadNumbers: ["SR-99", "WA-99"],
      namePattern: /(sr|wa|hwy|route)[ -]?99/i,
      point: { lat: 47.61, lng: -122.345 },
    },
    watched: [],
    mainLoad: "gasoline",
    secondLoads: [],
    expect: { gasoline: "banned" },
    role: "ban",
    rule: "Hazmat is banned for the full 2.49 miles.",
    source: "FMCSA route registry, Washington (May 2026)",
  },
  {
    id: 5,
    name: "Georgetown to Silverthorne, CO",
    from: { lat: 39.719, lng: -105.695 },
    to: { lat: 39.629, lng: -106.071 },
    tunnel: {
      name: "Eisenhower-Johnson",
      roadNumbers: ["I-70"],
      namePattern: /eisenhower|johnson/i,
      point: { lat: 39.679, lng: -105.92 },
    },
    watched: [],
    mainLoad: "gasoline",
    secondLoads: [],
    expect: { gasoline: "banned" },
    role: "ban",
    rule: "Hazmat must use Loveland Pass (US 6) while the pass is open.",
    source: "Colorado carrier guidebook, Aug 2026",
    beforeRunning: "Check that Loveland Pass is open: when it's closed, Colorado escorts some hazmat through the tunnel.",
  },
  {
    id: 6,
    name: "North Bergen, NJ to Manhattan, NY",
    from: { lat: 40.785, lng: -74.05 },
    to: { lat: 40.755, lng: -74.001 },
    tunnel: {
      name: "Lincoln",
      roadNumbers: ["NJ-495", "NY-495", "I-495"],
      namePattern: /lincoln/i,
      point: { lat: 40.763, lng: -74.011 },
    },
    watched: [{ name: "Holland", roadNumbers: ["I-78", "NJ-139"], namePattern: /holland/i }],
    levelCheck: {
      name: "George Washington Bridge",
      point: { lat: 40.852, lng: -73.953 },
      allowedLevel: /upper/i,
      bannedLevel: /lower/i,
    },
    mainLoad: "gasoline",
    secondLoads: [],
    expect: { gasoline: "banned" },
    role: "ban",
    rule: "Classes 1 to 9 are banned, apart from small trade quantities. The bridge's upper level is the legal way.",
    source: "Port Authority traffic rules, Feb 2026",
  },
  {
    id: 7,
    name: "Wytheville to Bland, VA",
    from: { lat: 36.965, lng: -81.08 },
    to: { lat: 37.102, lng: -81.116 },
    tunnel: {
      name: "Big Walker Mountain",
      roadNumbers: ["I-77"],
      namePattern: /walker/i,
      point: { lat: 37.039, lng: -81.131 },
    },
    watched: [],
    mainLoad: "gasoline",
    secondLoads: [],
    expect: { gasoline: "allowed" },
    role: "allowed",
    rule: "The state sets no hazmat restriction here.",
    source: VIRGINIA,
  },
  {
    id: 8,
    name: "Dartford to Thurrock, UK, northbound",
    from: { lat: 51.437, lng: 0.243 },
    to: { lat: 51.487, lng: 0.28 },
    tunnel: {
      name: "Dartford",
      roadNumbers: ["A282", "M25"],
      namePattern: /dartford/i,
      point: { lat: 51.465, lng: 0.259 },
    },
    watched: [],
    mainLoad: "categoryBOnly",
    secondLoads: [],
    expect: { categoryBOnly: "banned" },
    role: "setup",
    rule: "Tunnel category C, so a category B load must stay out. Shows whether the category setting works at all.",
    source: "UK government list of ADR tunnel categories, Apr 2025",
  },
];

/**
 * A: no hazmat, so the tunnel should be the normal route.
 * B: the load exactly as TruckBeez sends it.
 * C: step A's route, checked again with step B's truck, so HERE names the ban it holds.
 * D: hazmat types only. E: tunnel category B only.
 */
export type Step = "A" | "B" | "C" | "D" | "E";
export type Direction = "there" | "back";

export interface PlannedRequest {
  id: string;
  trip: Trip;
  step: Step;
  direction: Direction;
  /** Undefined for step A, which carries no hazmat. */
  load?: LoadId;
}

/** Hard stop for one run, retries included. */
export const MAX_REQUESTS = 100;

/** Every request of one run, in order. Step C comes straight after step A: HERE can expire a route handle at any time. */
export function buildPlan(trips: readonly Trip[] = TRIPS): PlannedRequest[] {
  return trips.flatMap((trip) => {
    const request = (step: Step, direction: Direction, load?: LoadId): PlannedRequest => ({
      id: ["trip" + trip.id, step, load, direction].filter(Boolean).join("-"),
      trip,
      step,
      direction,
      load,
    });
    if (trip.role === "setup") {
      return [request("A", "there"), request("C", "there", trip.mainLoad), request("E", "there", "categoryBOnly")];
    }
    if (trip.role === "allowed") {
      return [request("A", "there"), request("C", "there", trip.mainLoad), request("B", "there", trip.mainLoad)];
    }
    return [
      request("A", "there"),
      request("C", "there", trip.mainLoad),
      ...trip.secondLoads.map((load) => request("C", "there", load)),
      request("B", "there", trip.mainLoad),
      ...trip.secondLoads.map((load) => request("B", "there", load)),
      request("D", "there", trip.mainLoad),
      request("E", "there", "categoryBOnly"),
      request("A", "back"),
      request("C", "back", trip.mainLoad),
      request("B", "back", trip.mainLoad),
    ];
  });
}

/** The TruckBeez route request behind a planned request, as the API would receive it from the app. */
export function routeRequestFor({ trip, direction, load }: PlannedRequest): RouteRequest {
  const [origin, destination] = direction === "there" ? [trip.from, trip.to] : [trip.to, trip.from];
  const hazmat: HazmatPart = load ? LOADS[load].hazmat : { hazmatClasses: [] };
  return { origin, destination, truck: { ...TEST_TRUCK, ...hazmat } };
}
