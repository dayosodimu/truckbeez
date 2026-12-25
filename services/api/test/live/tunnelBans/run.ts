import type { Secret } from "../../../src/secrets.js";
import { buildPlan, LOADS, type PlannedRequest } from "./cases.js";
import { buildLiveUrl, LiveRequestError, readAnswer, urlWithoutKey, withoutKey, type LiveClient, type RouteFacts } from "./here.js";
import { hazmatBan, judge, overall, settingMeaning, type Overall, type Verdict } from "./judge.js";

/** Runs the plan and writes the report. The network is passed in, so every path is tested with made-up answers. */

export interface StepResult extends Verdict {
  id: string;
  planned: PlannedRequest;
  /** The request without its key. */
  request?: string;
  /** Tunnels and notices HERE gave: enough to check a verdict by hand without the full answer. */
  evidence?: { tunnels: string[]; notices: string[] };
}

export interface RunOutcome {
  overall: Overall;
  results: StepResult[];
  sent: number;
  departureTime: string;
}

export interface RunOptions {
  client: LiveClient;
  key: Secret;
  departureTime: string;
  plan?: PlannedRequest[];
  /** Called with each raw answer, already without the key. */
  onAnswer?: (id: string, answer: string) => void;
}

/** Stops a run that is only collecting errors, e.g. a key with no routing access. */
const MAX_ERRORS_IN_A_ROW = 3;

function evidenceOf(facts: RouteFacts): StepResult["evidence"] {
  const tunnels = facts.stretches
    .filter((s) => s.tunnel)
    .map((s) => [...s.roadNumbers, ...s.names].join(" ") || "unnamed tunnel");
  const notices = facts.notices.map((n) =>
    [n.severity ?? "no severity", n.code ?? n.title ?? "unnamed", ...hazmatBan(n)].join(": ")
  );
  return { tunnels: [...new Set(tunnels)], notices: [...new Set(notices)] };
}

export async function runPlan({ client, key, departureTime, plan = buildPlan(), onAnswer }: RunOptions): Promise<RunOutcome> {
  const results: StepResult[] = [];
  /** Step A's route handle for each trip and direction that proved the tunnel is the normal route. */
  const handles = new Map<string, string | undefined>();
  let stopped: string | undefined;
  let errorsInARow = 0;

  for (const planned of plan) {
    const { id, trip, step, direction } = planned;
    const leg = `${trip.id}-${direction}`;
    const add = (verdict: Verdict, rest: Partial<StepResult> = {}) => results.push({ id, planned, ...verdict, ...rest });

    if (stopped) {
      add({ status: "skipped", why: stopped });
      continue;
    }
    if (step !== "A" && !handles.has(leg)) {
      add({ status: "skipped", why: "step A didn't prove that the tunnel is the normal route" });
      continue;
    }
    const handle = handles.get(leg);
    if (step === "C" && !handle) {
      add({ status: "error", why: "HERE gave no route handle in step A, so its route can't be re-checked" });
      continue;
    }

    const url = buildLiveUrl(planned, key.reveal(), departureTime, handle);
    const request = withoutKey(urlWithoutKey(url), key);
    try {
      const body = await client.send(url);
      onAnswer?.(id, withoutKey(JSON.stringify(body, null, 2), key));
      const facts = readAnswer(body);
      const verdict = judge(planned, facts);
      if (step === "A" && verdict.status === "pass") handles.set(leg, facts.handle);
      add(verdict, { request, evidence: evidenceOf(facts) });
      errorsInARow = 0;
    } catch (error) {
      const why = withoutKey((error as Error).message, key);
      add({ status: "error", why }, { request });
      errorsInARow += 1;
      if (error instanceof LiveRequestError && error.stopRun) stopped = `run stopped: ${why}`;
      else if (errorsInARow >= MAX_ERRORS_IN_A_ROW) stopped = `run stopped after ${MAX_ERRORS_IN_A_ROW} errors in a row`;
    }
  }

  return { overall: overall(results, plan.length), results, sent: client.sent, departureTime };
}

// ---------- report ----------

const HEADLINES: Record<Overall, string> = {
  PASS: "HERE kept the test loads out of every banned tunnel tested, and holds each ban.",
  BLOCKED: "HERE failed at least one ban. Keep hazmat routing out of the release until a rerun passes.",
  INCOMPLETE: "Part of the test couldn't be judged, so this is not a pass.",
  "NEEDS A LOOK": "Nothing failed, but a person has to check the rows marked review before this counts as a pass.",
};

const LABELS: Record<Verdict["status"], string> = {
  pass: "Pass",
  fail: "**FAIL**",
  review: "Review",
  setup: "Fix the test",
  error: "Error",
  skipped: "Not run",
  note: "Note",
  info: "Info",
};

/** Text from HERE goes into a table, so it can't be allowed to break out of its cell. */
const cell = (text: string) => text.replace(/[\r\n]+/g, " ").replace(/[|<>`]/g, " ");

export function renderReport({ overall: verdict, results, sent, departureTime }: RunOutcome): string {
  const trips = [...new Map(results.map((r) => [r.planned.trip.id, r.planned.trip])).values()];
  const avoids = (tripId: number, step: "D" | "E") =>
    results.find((r) => r.planned.trip.id === tripId && r.planned.step === step)?.avoids;

  const lines = [
    `# US tunnel ban test: ${verdict}`,
    "",
    HEADLINES[verdict],
    "",
    `${sent} requests sent to HERE, for a departure at ${departureTime} local time. This proves HERE only for these tunnels.`,
    "",
    "## Results",
    "",
    "| Trip | Step | Load | Direction | Result | Why |",
    "|---|---|---|---|---|---|",
    ...results.map(({ planned: { trip, step, direction, load }, status, why }) =>
      [
        "",
        `${trip.id}. ${trip.tunnel.name}`,
        step,
        load ? LOADS[load].label : "no hazmat",
        direction,
        LABELS[status],
        cell(why),
        "",
      ].join(" | ").trim()
    ),
    "",
    "## Which setting does the work",
    "",
    "| Tunnel | Hazmat types alone keep it out | Category B alone keeps it out | Meaning |",
    "|---|---|---|---|",
    ...trips
      .filter((t) => t.role === "ban")
      .map((t) => {
        const [types, category] = [avoids(t.id, "D"), avoids(t.id, "E")];
        return `| ${t.tunnel.name} | ${types ?? "not judged"} | ${category ?? "not judged"} | ${settingMeaning(types, category)} |`;
      }),
    "",
    "## Check before trusting this",
    "",
    ...trips.flatMap((t) => (t.beforeRunning ? [`- **${t.tunnel.name}:** ${t.beforeRunning}`] : [])),
    "- **Closures:** if a tunnel was closed on the day, run its trip again another day.",
    "",
    "## Rules tested",
    "",
    ...trips.map((t) => `- **${t.tunnel.name}:** ${t.rule} Source: ${t.source}.`),
    "",
  ];
  return lines.join("\n");
}

/** The results as data, without geometry or full answers. */
export const resultsJson = ({ overall: verdict, results, sent, departureTime }: RunOutcome): string =>
  JSON.stringify(
    {
      overall: verdict,
      sent,
      departureTime,
      results: results.map(({ id, status, why, avoids, request, evidence }) => ({ id, status, why, avoids, request, evidence })),
    },
    null,
    2
  );
