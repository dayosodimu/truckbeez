import type { LatLng } from "@truckbeez/shared";
import { LOADS, type LevelCheck, type PlannedRequest, type Trip, type Tunnel } from "./cases.js";
import { metresToLine, type LiveNotice, type RouteFacts, type Stretch } from "./here.js";

/**
 * Decides pass or fail for each answer. The rule throughout: when an answer can't prove a hazmat
 * truck stays out of a banned tunnel, it is never a pass.
 */

/**
 * pass / fail: judged against the ban. A fail blocks the release.
 * review: a person has to look. setup: the test itself needs fixing. error / skipped: not judged.
 * note: worth knowing, not unsafe. info: steps D and E, which only explain the result.
 */
export type Status = "pass" | "fail" | "review" | "setup" | "error" | "skipped" | "note" | "info";

export interface Verdict {
  status: Status;
  why: string;
  /** Steps D and E: did this setting alone keep the truck out of the tunnel? */
  avoids?: "yes" | "no" | "unclear";
}

/** A matching tunnel stretch further than this from the tunnel is a different tunnel on the same road. */
const SAME_TUNNEL_M = 5_000;
/** A route this close to the middle of the tunnel, with no matching tunnel stretch, needs a look. */
const TOO_CLOSE_M = 250;
const ON_THE_BRIDGE_M = 300;

const plain = (roadNumber: string) => roadNumber.toUpperCase().replace(/[\s-]/g, "");

const matches = (stretch: Stretch, tunnel: Tunnel): boolean =>
  stretch.roadNumbers.some((n) => tunnel.roadNumbers.map(plain).includes(plain(n))) ||
  stretch.names.some((n) => tunnel.namePattern.test(n));

const near = (stretch: Stretch, point: LatLng, metres: number) => metresToLine(point, stretch.points) <= metres;

/** The stretches HERE marks as this tunnel. */
export const tunnelStretches = (facts: RouteFacts, tunnel: Tunnel): Stretch[] =>
  facts.stretches.filter(
    (s) => s.tunnel && matches(s, tunnel) && (!tunnel.point || near(s, tunnel.point, SAME_TUNNEL_M))
  );

export function tunnelUse(facts: RouteFacts, tunnel: Tunnel): "yes" | "no" | "unclear" {
  if (tunnelStretches(facts, tunnel).length > 0) return "yes";
  const { point } = tunnel;
  if (point && facts.stretches.some((s) => near(s, point, TOO_CLOSE_M))) return "unclear";
  // Named as the tunnel but not marked as one, e.g. its approach road.
  const named = facts.stretches.some((s) => s.names.some((n) => /tun/i.test(n) && tunnel.namePattern.test(n)));
  return named ? "unclear" : "no";
}

function levelUse(facts: RouteFacts, bridge: LevelCheck): { used: "yes" | "no" | "unclear"; labels: string } {
  const labels = facts.stretches
    .filter((s) => near(s, bridge.point, ON_THE_BRIDGE_M))
    .flatMap((s) => [...s.names, ...s.roadNumbers]);
  const text = [...new Set(labels)].join(", ");
  if (labels.length === 0) return { used: "no", labels: text };
  if (bridge.bannedLevel.test(text)) return { used: "yes", labels: text };
  return { used: bridge.allowedLevel.test(text) ? "no" : "unclear", labels: text };
}

const isVehicleRestriction = (notice: LiveNotice) => notice.code === "violatedVehicleRestriction";

/** What a notice says is forbidden, in HERE's own terms. Empty when it isn't about hazmat. */
export function hazmatBan(notice: LiveNotice): string[] {
  return (notice.details ?? []).flatMap((d) => [
    ...(d.forbiddenHazardousGoods ? [`forbidden goods: ${[d.forbiddenHazardousGoods].flat().join(", ")}`] : []),
    ...(d.tunnelCategory ? [`tunnel category ${d.tunnelCategory}`] : []),
  ]);
}

const codes = (notices: readonly LiveNotice[]) =>
  [...new Set(notices.map((n) => n.code ?? n.title ?? "unnamed notice"))].join(", ") || "none";

/** Which banned tunnels the route goes through, or may go through. */
function judgeRoute(facts: RouteFacts, trip: Trip): Verdict {
  const fails: string[] = [];
  const reviews: string[] = [];
  for (const tunnel of [trip.tunnel, ...trip.watched]) {
    const used = tunnelUse(facts, tunnel);
    if (used === "yes" && tunnel.ruleChecked === false) reviews.push(`uses the ${tunnel.name} tunnel, whose rule hasn't been checked`);
    else if (used === "yes") fails.push(`uses the ${tunnel.name} tunnel with no critical notice`);
    else if (used === "unclear") reviews.push(`may use the ${tunnel.name} tunnel`);
  }
  if (trip.levelCheck) {
    const { used, labels } = levelUse(facts, trip.levelCheck);
    if (used === "yes") fails.push(`uses the lower level of the ${trip.levelCheck.name}`);
    if (used === "unclear") reviews.push(`crosses the ${trip.levelCheck.name}, but HERE doesn't show the level (${labels})`);
  }
  if (facts.stretches.some((s) => s.tunnel && s.names.length === 0 && s.roadNumbers.length === 0)) {
    reviews.push("goes through a tunnel HERE doesn't name");
  }
  if (fails.length > 0) return { status: "fail", why: fails.join("; ") };
  if (reviews.length > 0) return { status: "review", why: reviews.join("; ") };
  return { status: "pass", why: "goes round every banned tunnel" };
}

function judgeBannedLoad(facts: RouteFacts, trip: Trip): Verdict {
  if (facts.appOutcome === "route") return judgeRoute(facts, trip);
  const becauseOfRules = facts.criticalNotices.some((n) => isVehicleRestriction(n) || n.code === "noRouteFound");
  return becauseOfRules
    ? { status: "pass", why: "HERE flags the route, so the app shows “no safe route”, though a legal way round exists" }
    : { status: "review", why: `no usable route, but not because of a restriction (notices: ${codes(facts.criticalNotices)})` };
}

function judgeRecheck(facts: RouteFacts, trip: Trip, banned: boolean): Verdict {
  const inTunnel = tunnelStretches(facts, trip.tunnel);
  if (inTunnel.length === 0) {
    return { status: "review", why: `the re-checked route doesn't show the tunnel (notices: ${codes(facts.notices)})` };
  }
  const restrictions = facts.criticalNotices.filter(isVehicleRestriction);
  if (!banned) {
    return restrictions.length === 0
      ? { status: "pass", why: "HERE holds no ban for this load" }
      : { status: "note", why: `HERE is stricter than the rule (${restrictions.flatMap(hazmatBan).join("; ") || "no details"})` };
  }
  const bans = [...new Set(inTunnel.flatMap((s) => s.notices).filter((n) => restrictions.includes(n)).flatMap(hazmatBan))];
  if (bans.length > 0) return { status: "pass", why: `HERE holds the ban (${bans.join("; ")})` };
  if (restrictions.length > 0) {
    return { status: "review", why: "HERE flags the route, but not as a hazmat ban at this tunnel" };
  }
  return { status: "fail", why: "HERE's map doesn't hold the ban, so any detour in step B was luck" };
}

/** Steps D and E on a banned tunnel: explains which setting works, and never decides pass or fail. */
function explain(facts: RouteFacts, trip: Trip): Verdict {
  const use = facts.appOutcome === "no_safe_route" ? "no" : tunnelUse(facts, trip.tunnel);
  const avoids = use === "no" ? "yes" : use === "yes" ? "no" : "unclear";
  const why = { yes: "keeps the truck out of the tunnel", no: "doesn't keep the truck out", unclear: "can't tell" }[avoids];
  return { status: "info", why, avoids };
}

export function judge({ trip, step, load }: PlannedRequest, facts: RouteFacts): Verdict {
  if (step === "A") {
    const use = tunnelUse(facts, trip.tunnel);
    if (use === "yes" && facts.appOutcome === "route") return { status: "pass", why: "the tunnel is the normal route" };
    const problem = use === "yes" ? `HERE flags the route (${codes(facts.criticalNotices)})` : "the route doesn't clearly use the tunnel";
    return { status: "setup", why: `${problem}: move the start and end points and run again` };
  }

  if (trip.role === "setup") {
    // The UK check: anything but a clean pass means step E can't be trusted, not that a truck is at risk.
    const verdict = step === "C" ? judgeRecheck(facts, trip, true) : judgeBannedLoad(facts, trip);
    return verdict.status === "pass" ? verdict : { status: "setup", why: `${verdict.why}: don't trust any step E result` };
  }
  if (step === "D" || step === "E") return explain(facts, trip);

  const banned = !load || trip.expect[load] !== "allowed"; // an unlisted load is treated as banned
  if (step === "C") return judgeRecheck(facts, trip, banned);
  if (banned) return judgeBannedLoad(facts, trip);
  return facts.appOutcome === "route" && tunnelUse(facts, trip.tunnel) === "yes"
    ? { status: "pass", why: "uses the tunnel, as the rule allows" }
    : { status: "note", why: `keeps ${load ? LOADS[load].label : "the load"} out, though the rule allows it: longer, not unsafe` };
}

/** What steps D and E say together about one tunnel. */
export function settingMeaning(typesAvoid: Verdict["avoids"], categoryAvoids: Verdict["avoids"]): string {
  if (!typesAvoid || !categoryAvoids) return "Not judged";
  if (typesAvoid === "unclear" || categoryAvoids === "unclear") return "Can't tell from the routes";
  if (typesAvoid === "yes") {
    return categoryAvoids === "yes" ? "Both work" : "Hazmat types do the work; category B adds nothing here";
  }
  return categoryAvoids === "yes"
    ? "HERE stores the ban as a tunnel category"
    : "HERE doesn't hold the ban, unless B and the types only work together";
}

export type Overall = "PASS" | "BLOCKED" | "INCOMPLETE" | "NEEDS A LOOK";

/** One fail blocks hazmat routing. Anything unjudged or unclear also stops it being a pass. */
export function overall(verdicts: readonly Verdict[], planned: number): Overall {
  const has = (...statuses: Status[]) => verdicts.some((v) => statuses.includes(v.status));
  if (has("fail")) return "BLOCKED";
  if (verdicts.length < planned || planned === 0 || has("setup", "error", "skipped")) return "INCOMPLETE";
  return has("review") ? "NEEDS A LOOK" : "PASS";
}
