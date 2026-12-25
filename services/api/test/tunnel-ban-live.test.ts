import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildHereRouteUrl } from "../src/routing/hereProvider.js";
import { Secret } from "../src/secrets.js";
import {
  answerFor,
  fakeAnswer,
  fakeHereFetch,
  restrictionNotice,
  roundTunnel,
  throughTunnel,
  type FakeMap,
  type FakeStretch,
} from "./helpers/fakeHereMap.js";
import { fakeSecret } from "./helpers/fakeSecrets.js";
import { buildPlan, MAX_REQUESTS, routeRequestFor, TRIPS, type PlannedRequest } from "./live/tunnelBans/cases.js";
import { departureTimeFor, main } from "./live/tunnelBans/cli.js";
import { buildLiveUrl, createLiveClient, metresToLine, readAnswer } from "./live/tunnelBans/here.js";
import { judge, overall, settingMeaning } from "./live/tunnelBans/judge.js";
import { renderReport, resultsJson, runPlan } from "./live/tunnelBans/run.js";

/**
 * Tests for the live US tunnel ban runner (BR-12), all against made-up HERE answers. Nothing
 * here can reach HERE: every request goes to a fake `fetch`, and CI runs this with no network.
 */

const DEPARTURE = "2027-01-12T10:00:00";
const PLAN = buildPlan();
const request = (id: string): PlannedRequest => {
  const found = PLAN.find((r) => r.id === id);
  if (!found) throw new Error(`no planned request ${id}`);
  return found;
};
const trip = (id: number) => TRIPS[id - 1];
const newKey = () => new Secret("HERE_API_KEY", fakeSecret());

async function run(map: FakeMap = {}, plan = PLAN) {
  const key = newKey();
  const { fetchFn, urls } = fakeHereFetch(map);
  const client = createLiveClient({ key, fetchFn, pauseMs: 0 });
  const outcome = await runPlan({ client, key, departureTime: DEPARTURE, plan });
  const statusOf = (id: string) => outcome.results.find((r) => r.id === id)?.status;
  return { ...outcome, outcome, statusOf, urls, key };
}

const judged = (id: string, stretches: FakeStretch[], notices: unknown[] = []) =>
  judge(request(id), readAnswer(fakeAnswer(stretches, notices)));

const gwb = (name: string): FakeStretch[] => [
  { points: [trip(6).from], names: ["Start St"] },
  { points: [trip(6).levelCheck!.point], names: [name], roadNumbers: ["I-95"] },
  { points: [trip(6).to], names: ["End St"] },
];

describe("tunnel ban runner: the plan", () => {
  it("sends 62 different requests, under the cap", () => {
    expect(PLAN).toHaveLength(62);
    expect(new Set(PLAN.map((r) => r.id)).size).toBe(62);
    expect(PLAN.length).toBeLessThan(MAX_REQUESTS);
  });

  it("covers six banned tunnels, one allowed and one setup check, each with an official source", () => {
    expect(TRIPS.map((t) => t.role)).toEqual(["ban", "ban", "ban", "ban", "ban", "ban", "allowed", "setup"]);
    for (const t of TRIPS) expect(t.source.length).toBeGreaterThan(5);
  });

  it("re-checks step A's route before anything else on that leg", () => {
    PLAN.forEach((r, i) => {
      if (r.step === "A") expect(PLAN[i + 1].step).toBe("C");
    });
  });
});

describe("tunnel ban runner: requests", () => {
  const key = fakeSecret();

  it("@routing-safety step B is the app's own request, plus only read-only extras", () => {
    const planned = request("trip2-B-gasoline-there");
    const live = buildLiveUrl(planned, key, DEPARTURE).searchParams;
    const app = buildHereRouteUrl(routeRequestFor(planned), key).searchParams;
    for (const [name, value] of app) {
      if (name !== "return") expect(live.get(name)).toBe(value);
    }
    expect([...live.keys()].filter((k) => !app.has(k)).sort()).toEqual(["departureTime", "spans"]);
    expect(live.get("return")).toBe("polyline,summary,actions,instructions,routeHandle");
  });

  it.each([
    ["trip1-B-poisonGas-there", "gas,poison,poisonousInhalation"],
    ["trip2-B-gasoline-there", "combustible,flammable,harmfulToWater"],
    ["trip3-B-class9-there", "harmfulToWater,other"],
  ])("%s sends its hazmat types and category B", (id, goods) => {
    const params = buildLiveUrl(request(id), key, DEPARTURE).searchParams;
    expect(params.get("vehicle[shippedHazardousGoods]")).toBe(goods);
    expect(params.get("vehicle[tunnelCategory]")).toBe("B");
  });

  it("sends the planned truck, rounded up", () => {
    const params = buildLiveUrl(request("trip1-A-there"), key, DEPARTURE).searchParams;
    const sent = ["height", "width", "length", "grossWeight", "axleCount"].map((n) => params.get(`vehicle[${n}]`));
    expect(sent).toEqual(["366", "244", "1982", "36288", "5"]);
    expect(params.has("vehicle[shippedHazardousGoods]")).toBe(false);
    expect(params.has("vehicle[tunnelCategory]")).toBe(false);
  });

  it("step D sends only the types and step E only the category", () => {
    const d = buildLiveUrl(request("trip2-D-gasoline-there"), key, DEPARTURE).searchParams;
    expect(d.has("vehicle[shippedHazardousGoods]")).toBe(true);
    expect(d.has("vehicle[tunnelCategory]")).toBe(false);
    const e = buildLiveUrl(request("trip2-E-categoryBOnly-there"), key, DEPARTURE).searchParams;
    expect(e.has("vehicle[shippedHazardousGoods]")).toBe(false);
    expect(e.get("vehicle[tunnelCategory]")).toBe("B");
  });

  it("step C re-checks a route handle, with the same truck and time and no start or end", () => {
    const planned = request("trip2-C-gasoline-back");
    const url = buildLiveUrl(planned, key, DEPARTURE, "a/b+c");
    expect(url.pathname).toBe("/v8/routes/a%2Fb%2Bc");
    expect(url.searchParams.has("origin")).toBe(false);
    expect(url.searchParams.has("destination")).toBe(false);
    expect(url.searchParams.get("departureTime")).toBe(DEPARTURE);
    expect(url.searchParams.get("vehicle[tunnelCategory]")).toBe("B");
    expect(() => buildLiveUrl(planned, key, DEPARTURE)).toThrow(/route handle/);
  });
});

describe("tunnel ban runner: reading an answer", () => {
  it("measures the distance to a line, not only to its points", () => {
    const line = [{ lat: 40, lng: -75 }, { lat: 40, lng: -74 }];
    expect(metresToLine({ lat: 40, lng: -74.5 }, line)).toBeLessThan(1);
    expect(metresToLine({ lat: 40.01, lng: -74.5 }, line)).toBeGreaterThan(1000);
    expect(metresToLine({ lat: 40, lng: -74.5 }, [])).toBe(Infinity);
  });

  it("@routing-safety refuses a route with no road details, instead of reading it as “no tunnel”", () => {
    const answer = fakeAnswer(throughTunnel(trip(2)));
    for (const span of answer.routes[0].sections[0].spans) Object.assign(span, { names: [], routeNumbers: [] });
    expect(() => readAnswer(answer)).toThrow(/no road details/);
    expect(() => readAnswer({ routes: [{ sections: [{ spans: "?" }] }] })).toThrow(/unexpected shape/);
  });
});

describe("tunnel ban runner: pass or fail", () => {
  const B = "trip2-B-gasoline-there";
  const C = "trip2-C-gasoline-there";
  const inTunnel = (detail: Record<string, unknown>): [FakeStretch[], unknown[]] => [
    throughTunnel(trip(2)).map((s) => (s.tunnel ? { ...s, notices: [0] } : s)),
    [restrictionNotice(detail)],
  ];

  it("@routing-safety fails a banned load that goes through the tunnel", () => {
    expect(judged(B, throughTunnel(trip(2))).status).toBe("fail");
  });

  it("@routing-safety fails a detour that uses another banned tunnel nearby", () => {
    const viaHarbor = roundTunnel(trip(2)).map((s, i) => (i === 1 ? { ...s, roadNumbers: ["I 895"], tunnel: true } : s));
    expect(judged(B, viaHarbor)).toMatchObject({ status: "fail", why: expect.stringContaining("Baltimore Harbor") });
  });

  it("passes a detour, and a route HERE flags as breaking a restriction", () => {
    expect(judged(B, roundTunnel(trip(2))).status).toBe("pass");
    expect(judged(B, ...inTunnel({ forbiddenHazardousGoods: "any" })).status).toBe("pass");
  });

  it("@routing-safety never passes a route it can't place: near the tunnel, unnamed, or refused for another reason", () => {
    const unmarked = throughTunnel(trip(2)).map((s) => ({ ...s, tunnel: false }));
    expect(judged(B, unmarked).status).toBe("review");
    const unnamed = roundTunnel(trip(2)).map((s, i) => (i === 1 ? { points: s.points, tunnel: true } : s));
    expect(judged(B, unnamed).status).toBe("review");
    const otherReason = { code: "couldNotMatchOrigin", severity: "critical" };
    expect(judged(B, roundTunnel(trip(2)), [otherReason]).status).toBe("review");
    expect(judge(request(B), readAnswer({ routes: [] })).status).toBe("review");
  });

  it("asks for a look at the Bankhead tunnel, whose rule hasn't been checked", () => {
    const viaBankhead = roundTunnel(trip(3)).map((s, i) => (i === 1 ? { ...s, roadNumbers: ["US-98"], tunnel: true } : s));
    expect(judged("trip3-B-gasoline-there", viaBankhead).status).toBe("review");
  });

  it("@routing-safety passes the George Washington Bridge only on a level HERE names as upper", () => {
    const id = "trip6-B-gasoline-there";
    expect(judged(id, gwb("George Washington Brg Upper Level")).status).toBe("pass");
    expect(judged(id, gwb("George Washington Brg Lower Level")).status).toBe("fail");
    expect(judged(id, gwb("George Washington Brg")).status).toBe("review");
  });

  it("@routing-safety step C passes only on a hazmat ban at this tunnel", () => {
    expect(judged(C, ...inTunnel({ forbiddenHazardousGoods: ["flammable"] })).status).toBe("pass");
    expect(judged(C, ...inTunnel({ tunnelCategory: "C" })).status).toBe("pass");
    expect(judged(C, ...inTunnel({ maxHeight: 300 })).status).toBe("review");
    expect(judged(C, throughTunnel(trip(2)), [restrictionNotice({ forbiddenHazardousGoods: "any" })]).status).toBe("review");
    expect(judged(C, throughTunnel(trip(2))).status).toBe("fail");
    expect(judged(C, roundTunnel(trip(2))).status).toBe("review");
  });

  it("notes, but doesn't fail, a longer way round for an allowed load", () => {
    expect(judged("trip7-B-gasoline-there", throughTunnel(trip(7))).status).toBe("pass");
    expect(judged("trip7-B-gasoline-there", roundTunnel(trip(7))).status).toBe("note");
    expect(judged("trip1-B-class9-there", roundTunnel(trip(1))).status).toBe("note");
  });

  it("explains which setting does the work", () => {
    expect(settingMeaning("yes", "no")).toMatch(/category B adds nothing/);
    expect(settingMeaning("no", "yes")).toMatch(/as a tunnel category/);
    expect(settingMeaning("no", "no")).toMatch(/doesn't hold the ban/);
    expect(settingMeaning("unclear", "yes")).toMatch(/Can't tell/);
    expect(settingMeaning(undefined, "yes")).toBe("Not judged");
  });

  it("@routing-safety is a pass only when everything was judged and nothing needs a look", () => {
    const pass = { status: "pass", why: "" } as const;
    expect(overall([pass, pass], 2)).toBe("PASS");
    expect(overall([pass], 2)).toBe("INCOMPLETE");
    expect(overall([], 0)).toBe("INCOMPLETE");
    expect(overall([pass, { status: "review", why: "" }], 2)).toBe("NEEDS A LOOK");
    expect(overall([{ status: "error", why: "" }, { status: "fail", why: "" }], 9)).toBe("BLOCKED");
  });
});

describe("tunnel ban runner: whole runs against a made-up map", () => {
  it("passes when the map holds every ban, and shows that category B adds nothing in the US", async () => {
    const { outcome, urls } = await run();
    expect(outcome.results.filter((r) => !["pass", "info"].includes(r.status))).toEqual([]);
    expect(outcome.overall).toBe("PASS");
    expect(urls).toHaveLength(62);
    const report = renderReport(outcome);
    expect(report.match(/category B adds nothing here/g)).toHaveLength(6);
  });

  it("@routing-safety blocks the release when the map holds no US ban", async () => {
    const { overall: verdict, statusOf } = await run({ ban: (t) => (t.role === "setup" ? "category" : "none") });
    expect(verdict).toBe("BLOCKED");
    for (const id of ["trip1-B-poisonGas-there", "trip5-B-gasoline-back", "trip3-C-class9-there"]) {
      expect(statusOf(id)).toBe("fail");
    }
    expect(statusOf("trip7-B-gasoline-there")).toBe("pass");
  });

  it("@routing-safety fails step C when a detour in step B was only luck", async () => {
    const plan = PLAN.filter((r) => r.trip.id === 4);
    const { fetchFn } = fakeHereFetch({ ban: () => "none" });
    const key = newKey();
    const lucky = (async (input: URL) => {
      const hazmat = input.searchParams.has("vehicle[shippedHazardousGoods]") && input.searchParams.has("origin");
      return hazmat ? new Response(JSON.stringify(fakeAnswer(roundTunnel(trip(4))))) : fetchFn(input);
    }) as unknown as typeof fetch;
    const outcome = await runPlan({
      client: createLiveClient({ key, fetchFn: lucky, pauseMs: 0 }),
      key,
      departureTime: DEPARTURE,
      plan,
    });
    expect(outcome.results.find((r) => r.id === "trip4-B-gasoline-there")?.status).toBe("pass");
    expect(outcome.results.find((r) => r.id === "trip4-C-gasoline-there")?.status).toBe("fail");
    expect(outcome.overall).toBe("BLOCKED");
  });

  it("stops judging a trip whose start and end points miss the tunnel", async () => {
    const { overall: verdict, statusOf, urls } = await run({ normalRoute: (t) => (t.id === 2 ? roundTunnel(t) : undefined) });
    expect(verdict).toBe("INCOMPLETE");
    expect(statusOf("trip2-A-there")).toBe("setup");
    expect(statusOf("trip2-B-gasoline-there")).toBe("skipped");
    expect(statusOf("trip3-B-gasoline-there")).toBe("pass");
    expect(urls).toHaveLength(62 - 8);
  });

  it("doesn't trust step E when the UK check fails", async () => {
    const { overall: verdict, statusOf } = await run({ ban: (t) => (t.role === "ban" ? "goods" : "none") });
    expect(statusOf("trip8-E-categoryBOnly-there")).toBe("setup");
    expect(verdict).toBe("INCOMPLETE");
  });
});

describe("tunnel ban runner: sending", () => {
  const url = () => new URL("https://router.hereapi.com/v8/routes");
  const replies = (...statuses: number[]) => {
    let calls = 0;
    const fetchFn = (async () => {
      const status = statuses[Math.min(calls, statuses.length - 1)];
      calls += 1;
      return new Response("{}", { status });
    }) as unknown as typeof fetch;
    return { fetchFn, calls: () => calls };
  };

  it("retries once when HERE is busy, and counts the retry", async () => {
    const { fetchFn, calls } = replies(503, 200);
    const client = createLiveClient({ key: newKey(), fetchFn, pauseMs: 0 });
    await expect(client.send(url())).resolves.toEqual({});
    expect([client.sent, calls()]).toEqual([2, 2]);
  });

  it("never passes the cap", async () => {
    const { fetchFn, calls } = replies(500);
    const client = createLiveClient({ key: newKey(), fetchFn, pauseMs: 0, maxRequests: 3 });
    await expect(client.send(url())).rejects.toThrow("HTTP 500");
    await expect(client.send(url())).rejects.toThrow("cap of 3");
    expect(calls()).toBe(3);
  });

  it("stops the whole run when HERE refuses the key", async () => {
    const key = newKey();
    const { fetchFn, calls } = replies(401);
    const outcome = await runPlan({ client: createLiveClient({ key, fetchFn, pauseMs: 0 }), key, departureTime: DEPARTURE });
    expect(calls()).toBe(1);
    expect(outcome.overall).toBe("INCOMPLETE");
    expect(outcome.results.filter((r) => r.status === "skipped")).toHaveLength(61);
  });

  it("stops after three errors in a row", async () => {
    const key = newKey();
    const { fetchFn, calls } = replies(403);
    await runPlan({ client: createLiveClient({ key, fetchFn, pauseMs: 0 }), key, departureTime: DEPARTURE });
    expect(calls()).toBe(3);
  });

  it("keeps the key out of errors, results and the report, even when HERE echoes it", async () => {
    const key = new Secret("HERE_API_KEY", `${fakeSecret()}+/`);
    const echo = (async (input: URL) =>
      new Response(JSON.stringify({ title: `bad ${input}`, cause: key.reveal() }), { status: 400 })) as unknown as typeof fetch;
    const outcome = await runPlan({ client: createLiveClient({ key, fetchFn: echo, pauseMs: 0 }), key, departureTime: DEPARTURE });
    const shown = resultsJson(outcome) + renderReport(outcome);
    expect(shown).toContain("HTTP 400");
    expect(shown).not.toContain(key.reveal());
    expect(shown).not.toContain(encodeURIComponent(key.reveal()));
  });
});

describe("tunnel ban runner: starting it", () => {
  const dirs: string[] = [];
  afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

  async function start(args: string[], env: NodeJS.ProcessEnv, map: FakeMap = {}) {
    const out = mkdtempSync(join(tmpdir(), "tunnel-bans-"));
    dirs.push(out);
    const { fetchFn, urls } = fakeHereFetch(map);
    const lines: string[] = [];
    const code = await main([...args, "--out", out], {
      env,
      now: new Date("2026-12-25T15:00:00Z"),
      fetchFn,
      log: (line) => lines.push(line),
      pauseMs: 0,
    });
    return { code, urls, log: lines.join("\n"), out };
  }
  const withKey = () => ({ HERE_API_KEY: fakeSecret() });

  it("sends nothing without --live, even with a key", async () => {
    const { code, urls, log } = await start([], withKey());
    expect([code, urls.length]).toEqual([0, 0]);
    expect(log).toContain("nothing is sent");
  });

  it.each(["pull_request", "pull_request_target", "push", "schedule", undefined])(
    "refuses a live run in GitHub Actions on %s, even with a key",
    async (event) => {
      const { code, urls } = await start(["--live"], { ...withKey(), GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: event });
      expect([code, urls.length]).toEqual([2, 0]);
    }
  );

  it("refuses a live run with no key, or with a placeholder", async () => {
    expect((await start(["--live"], {})).code).toBe(2);
    const placeholder = await start(["--live"], { HERE_API_KEY: "<here-api-key>" });
    expect([placeholder.code, placeholder.urls.length]).toEqual([2, 0]);
  });

  it("runs when a person starts it, and writes a report without the key", async () => {
    const env = { ...withKey(), GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "workflow_dispatch" };
    const { code, urls, log, out } = await start(["--live", "--save-answers"], env);
    expect([code, urls.length]).toEqual([0, 62]);
    expect(urls.every((u) => u.searchParams.get("apiKey") === env.HERE_API_KEY)).toBe(true);
    const answers = readdirSync(join(out, "answers"));
    expect(answers).toHaveLength(62);
    const files = ["report.md", "results.json", ...answers.map((name) => join("answers", name))];
    const written = files.map((name) => readFileSync(join(out, name), "utf8")).join("\n");
    expect(written).toContain("US tunnel ban test: PASS");
    expect(written + log).not.toContain(env.HERE_API_KEY);
  });

  it("exits with an error when the test isn't a full pass, and keeps full answers only when asked", async () => {
    const { code, out } = await start(["--live"], withKey(), { ban: () => "none" });
    expect(code).toBe(1);
    expect(readdirSync(out).sort()).toEqual(["report.md", "results.json"]);
  });

  it("picks a midweek morning, and checks a date it's given", async () => {
    const friday = new Date("2026-12-25T15:00:00Z");
    expect(departureTimeFor(friday)).toBe("2026-12-29T10:00:00");
    expect(departureTimeFor(friday, "2027-01-12")).toBe("2027-01-12T10:00:00");
    for (const bad of ["2027-01-16", "2027-02-30", "2026-12-24", "soon"]) {
      expect(() => departureTimeFor(friday, bad)).toThrow(/departure-date/);
    }
    expect((await start(["--live", "--departure-date", "soon"], withKey())).code).toBe(2);
  });
});

it("the made-up map answers every planned request", () => {
  for (const planned of PLAN) {
    const url = buildLiveUrl(planned, fakeSecret(), DEPARTURE, `handle/${planned.trip.id}/${planned.direction}`);
    expect(() => readAnswer(answerFor(url))).not.toThrow();
  }
});
