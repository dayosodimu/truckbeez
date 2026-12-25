/**
 * The testIDs the E2E suite drives. The app is the source of truth: these must match
 * apps/mobile/TESTIDS.md (the ADR-0003 C7 inventory) and the BR-29 / BR-31 UX specs.
 * Update both in the same PR as any testID change.
 *
 * Format: dot.case (`area.element`, `area.element.part`), stable, never translated.
 * The PR #2 / PR #3 starter app used kebab-case (`map-screen`); that app was replaced by
 * ADR-0003 step E1, so those IDs no longer exist (BR-86).
 */
export const TID = {
  app: {
    /** Map layer root: always mounted, hidden from TalkBack while the editor or a lock covers it. */
    mapLayer: "app.mapLayer",
  },
  map: {
    view: "map.view",
    /** Shown instead of the map when the build has no Google Maps key (CI without the secret). */
    unavailable: "map.unavailable",
    routeLine: "map.routeLine",
    destination: "map.destination",
    profileChip: "map.profileChip",
  },
  route: {
    panel: "route.panel",
    origin: "route.origin",
    destination: "route.destination",
    submit: "route.submit",
    needsProfile: "route.needsProfile",
    setTruck: "route.setTruck",
    loading: "route.loading",
    summary: "route.summary",
    invalid: "route.invalid",
    safetyAssumption: (i: number) => `route.safetyAssumption.${i}`,
    parkToPlan: "route.parkToPlan",
    locationNeeded: "route.locationNeeded",
    allowLocation: "route.allowLocation",
  },
  routeError: {
    sheet: "routeError.sheet",
    sheetVariant: "routeError.sheet.variant",
    banner: "routeError.banner",
    bannerRepeat: "routeError.banner.repeat",
    title: "routeError.title",
    close: "routeError.close",
    retry: "routeError.action.retry",
    checkTruck: "routeError.action.checkTruck",
  },
  profile: {
    screen: "truckProfile.screen",
    back: "truckProfile.back",
    units: (u: Units) => `truckProfile.units.${u}`,
    /** Imperial: feet and inches inputs; metric: centimetres. */
    feet: (field: DimensionField) => `truckProfile.${field}.ft`,
    inches: (field: DimensionField) => `truckProfile.${field}.in`,
    cm: (field: DimensionField) => `truckProfile.${field}.cm`,
    weight: (u: Units) => (u === "imperial" ? "truckProfile.weight.lb" : "truckProfile.weight.kg"),
    axlesValue: "truckProfile.axles.value",
    axlesIncrement: "truckProfile.axles.increment",
    axlesDecrement: "truckProfile.axles.decrement",
    hazmatToggle: "truckProfile.hazmat.toggle",
    hazmatClass: (c: HazmatClass) => `truckProfile.hazmat.class.${c}`,
    tunnel: (t: TunnelOption) => `truckProfile.tunnel.${t}`,
    summary: "truckProfile.summary",
    save: "truckProfile.save",
    movingLock: "truckProfile.movingLock",
    movingLockOk: "truckProfile.movingLock.ok",
  },
} as const;

/**
 * Planned features with no screens yet. Not in TID so a spec can't select an element that
 * doesn't exist; IDs get added to TID (and TESTIDS.md) when the screen lands.
 *   - Road reports (BR-6, UC-06/07, v1.1): report button, report sheet, report pins.
 *   - Turn-by-turn navigation (BR-5, ADR-0002).
 *   - Fleet (ADR-0003 step D).
 */
export const PLANNED_NOT_BUILT = ["reports (BR-6)", "navigation (BR-5)", "fleet (ADR-0003 step D)"] as const;

export type Units = "imperial" | "metric";
export type DimensionField = "height" | "width" | "length";
export const HAZMAT_CLASSES = [1, 2, 3, 4, 5, 6, 7, 8, 9] as const;
export type HazmatClass = (typeof HAZMAT_CLASSES)[number];
export type TunnelOption = "B" | "C" | "D" | "E" | "notSure";
