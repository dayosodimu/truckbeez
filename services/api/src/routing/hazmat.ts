import {
  MESSAGES,
  type HazmatClass,
  type HazmatDivision,
  type SafetyAssumption,
  type TruckProfile,
  type TunnelCategory,
} from "@truckbeez/shared";

/** Every value HERE Routing v8 accepts for `vehicle[shippedHazardousGoods]`. */
export const HERE_HAZARDOUS_GOODS = [
  "combustible",
  "corrosive",
  "explosive",
  "flammable",
  "gas",
  "harmfulToWater",
  "organic",
  "other",
  "poison",
  "poisonousInhalation",
  "radioactive",
] as const;
export type HereHazardousGood = (typeof HERE_HAZARDOUS_GOODS)[number];

/** The hazmat part of a truck profile: everything the mapping reads. */
export type HazmatDeclaration = Pick<
  TruckProfile,
  "hazmatClasses" | "hazmatDivisions" | "inhalationHazard" | "tunnelCategory"
>;

/**
 * Tunnel category assumed for a hazmat load whose profile doesn't give one (BR-73 option a).
 * B is the most restrictive ADR code, so the load is never routed through a tunnel it may be
 * barred from. The app already sends B when the driver picks "Not sure" (BR-29 §6).
 */
export const ASSUMED_TUNNEL_CATEGORY: TunnelCategory = "B";

/**
 * The tunnel category to send to the routing engine: the declared one, B for a hazmat load
 * with none, and nothing for a load with no hazmat (no ADR tunnel restriction applies).
 */
export function effectiveTunnelCategory(decl: HazmatDeclaration): TunnelCategory | undefined {
  if (decl.tunnelCategory) return decl.tunnelCategory;
  return decl.hazmatClasses.length > 0 ? ASSUMED_TUNNEL_CATEGORY : undefined;
}

/** True when the tunnel category is sent only because the profile lacks it (BR-73). */
export const tunnelCategoryAssumed = (decl: HazmatDeclaration): boolean =>
  decl.hazmatClasses.length > 0 && !decl.tunnelCategory;

/**
 * HERE categories sent for each UN hazard class when its division is NOT known.
 *
 * Where a class spans several HERE categories, every matching one is sent: routing around
 * one restriction too many is safe, routing through one is a P0 bug (ADR-0003 S3).
 * HERE does not map one category onto another (a `combustible` load is not kept off roads
 * closed to `flammable`), so each restriction a load could fall under is sent explicitly.
 * Classes 2 and 6 also send `poisonousInhalation` because without a division the load may be
 * 2.3 or a 6.1 inhalation hazard (ADR-0003 decision 3, safety assumptions S1 and S2).
 *
 * BR-74 (S3, "restrict more when unsure"):
 * - 3 adds `combustible`: a combustible liquid (49 CFR 173.120(b)) can ship under class 3.
 * - 4 adds `combustible`: flammable solids and dangerous-when-wet loads burn the same way.
 * - 5 adds `flammable`: oxidizers and organic peroxides intensify or start fires.
 * - 3, 8 and 9 add `harmfulToWater`: many fuels, solvents, acids and class 9 marine
 *   pollutants (49 CFR 171.8) are water hazards, and the class alone can't rule it out.
 */
export const HERE_GOODS_BY_CLASS: Record<HazmatClass, readonly HereHazardousGood[]> = {
  1: ["explosive"],
  2: ["gas", "flammable", "poisonousInhalation"],
  3: ["flammable", "combustible", "harmfulToWater"],
  4: ["flammable", "combustible"],
  5: ["organic", "other", "flammable"],
  6: ["poison", "harmfulToWater", "poisonousInhalation"],
  7: ["radioactive"],
  8: ["corrosive", "harmfulToWater"],
  9: ["other", "harmfulToWater"],
};

/**
 * HERE categories for a declared division (BR-59). Only the divisions that change the
 * inhalation decision are modelled; every other class keeps its class mapping above.
 *
 * - 2.3 toxic gas is an inhalation hazard by definition: always `poisonousInhalation`.
 * - 6.1 toxic substances send `poisonousInhalation` unless the driver explicitly says the
 *   load is NOT an inhalation hazard (`inhalationHazard: false`); see goodsForClass.
 * - 6.2 infectious substances keep the class-6 categories minus `poisonousInhalation` (S2).
 */
export const HERE_GOODS_BY_DIVISION: Record<HazmatDivision, readonly HereHazardousGood[]> = {
  "2.1": ["gas", "flammable"],
  "2.2": ["gas"],
  "2.3": ["gas", "poison", "poisonousInhalation"],
  "6.1": ["poison", "harmfulToWater", "poisonousInhalation"],
  "6.2": ["poison", "harmfulToWater", "other"],
};

/** Classes whose inhalation risk is unknown without a division, so it is assumed (S1, S2). */
export const INHALATION_ASSUMED_CLASSES: readonly HazmatClass[] = [2, 6];

const divisionClass = (division: HazmatDivision): HazmatClass => Number(division.split(".")[0]) as HazmatClass;

interface ClassResolution {
  goods: readonly HereHazardousGood[];
  /** True when `poisonousInhalation` is sent only because the profile lacks the detail to rule it out. */
  inhalationAssumed: boolean;
}

function resolveClass(hazmatClass: HazmatClass, decl: HazmatDeclaration): ClassResolution {
  const divisions = (decl.hazmatDivisions ?? []).filter((d) => divisionClass(d) === hazmatClass);
  if (divisions.length === 0) {
    // Division unknown: class mapping. For 2 and 6 an explicit `inhalationHazard: false` is
    // NOT enough to drop the assumption: without a division we can't check it against 2.3.
    return {
      goods: HERE_GOODS_BY_CLASS[hazmatClass],
      inhalationAssumed: INHALATION_ASSUMED_CLASSES.includes(hazmatClass) && decl.inhalationHazard !== true,
    };
  }

  const goods = new Set(divisions.flatMap((d) => HERE_GOODS_BY_DIVISION[d]));
  let inhalationAssumed = false;
  if (divisions.includes("6.1") && decl.inhalationHazard === false) {
    // The driver declared a 6.1 load that is not an inhalation hazard (no "Inhalation Hazard"
    // on the shipping papers). Drop it only if no other declared division needs it.
    if (!divisions.some((d) => d !== "6.1" && HERE_GOODS_BY_DIVISION[d].includes("poisonousInhalation"))) {
      goods.delete("poisonousInhalation");
    }
  } else if (divisions.includes("6.1") && decl.inhalationHazard === undefined) {
    // 6.1 without the PIH answer: keep the inhalation category and tell the driver.
    inhalationAssumed = true;
  }
  return { goods: [...goods], inhalationAssumed };
}

/** HERE `shippedHazardousGoods` for a truck profile, sorted and de-duplicated. */
export function toHereHazardousGoods(decl: HazmatDeclaration): HereHazardousGood[] {
  const goods = new Set(decl.hazmatClasses.flatMap((c) => resolveClass(c, decl).goods));
  // A declared poison-inhalation hazard (PIH/TIH) is sent whatever the class (49 CFR 171.8).
  if (decl.inhalationHazard === true && decl.hazmatClasses.length > 0) goods.add("poisonousInhalation");
  return [...goods].sort();
}

/** The declared classes routed as inhalation hazards only because the profile lacks detail. */
export function inhalationAssumedClasses(decl: HazmatDeclaration): HazmatClass[] {
  return decl.hazmatClasses.filter((c) => resolveClass(c, decl).inhalationAssumed).sort((a, b) => a - b);
}

/** The assumptions to report to the driver for this profile (ADR-0003 decision 3, S1–S3; BR-73). */
export function hazmatSafetyAssumptions(decl: HazmatDeclaration): SafetyAssumption[] {
  const assumptions: SafetyAssumption[] = [];
  const assumed = inhalationAssumedClasses(decl);
  if (assumed.length > 0) {
    assumptions.push({ code: "HAZMAT_INHALATION_ASSUMED", hazmatClasses: assumed, message: MESSAGES.hazmatInhalationAssumed });
  }
  if (tunnelCategoryAssumed(decl)) {
    assumptions.push({
      code: "TUNNEL_CATEGORY_ASSUMED",
      hazmatClasses: [...decl.hazmatClasses].sort((a, b) => a - b),
      message: MESSAGES.tunnelCategoryAssumed,
    });
  }
  return assumptions;
}
