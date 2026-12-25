import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { readSecret, type Secret } from "../../../src/secrets.js";
import { buildPlan, LOADS, MAX_REQUESTS } from "./cases.js";
import { createLiveClient, withoutKey } from "./here.js";
import { renderReport, resultsJson, runPlan } from "./run.js";

/**
 * Entry point for the live US tunnel ban test. It sends nothing unless it gets `--live`, and in
 * GitHub Actions it also refuses any run a person didn't start by hand, so a pull request or a
 * merge can never call HERE. See docs/qa/tunnel-ban-live-test.md.
 */

const USAGE = "usage: cli.ts [--live] [--departure-date YYYY-MM-DD] [--out DIR] [--save-answers]";
const DAY_MS = 86_400_000;

/** The date for every request: 10:00 local on a Tuesday, Wednesday or Thursday, so all steps can be compared. */
export function departureTimeFor(now: Date, wanted?: string): string {
  const isoDay = (date: Date) => date.toISOString().slice(0, 10);
  if (wanted) {
    const date = new Date(`${wanted}T00:00:00Z`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(wanted) || Number.isNaN(date.getTime()) || isoDay(date) !== wanted) {
      throw new Error("--departure-date must be a real date like 2027-01-12");
    }
    if ([0, 6].includes(date.getUTCDay())) throw new Error("--departure-date must be a weekday");
    if (wanted <= isoDay(now)) throw new Error("--departure-date must be after today");
    return `${wanted}T10:00:00`;
  }
  let date = new Date(now.getTime() + DAY_MS);
  while (![2, 3, 4].includes(date.getUTCDay())) date = new Date(date.getTime() + DAY_MS);
  return `${isoDay(date)}T10:00:00`;
}

export interface CliDeps {
  env: NodeJS.ProcessEnv;
  now: Date;
  fetchFn: typeof fetch;
  log: (line: string) => void;
  pauseMs?: number;
}

/** Exit code: 0 for a full pass or a dry run, 1 for anything else that ran, 2 when it refused to start. */
export async function main(argv: string[], { env, now, fetchFn, log, pauseMs }: CliDeps): Promise<number> {
  let options;
  let departureTime: string;
  try {
    options = parseArgs({
      args: argv,
      options: {
        live: { type: "boolean", default: false },
        "save-answers": { type: "boolean", default: false },
        "departure-date": { type: "string" },
        out: { type: "string", default: "reports/tunnel-bans" },
      },
    }).values;
    departureTime = departureTimeFor(now, options["departure-date"] || undefined);
  } catch (error) {
    log(`${(error as Error).message}\n${USAGE}`);
    return 2;
  }

  const plan = buildPlan();
  if (!options.live) {
    log(`Dry run: nothing is sent. A live run sends these ${plan.length} requests (cap ${MAX_REQUESTS}), departing ${departureTime}:`);
    for (const { id, load } of plan) log(`  ${id}: ${load ? LOADS[load].label : "no hazmat"}`);
    return 0;
  }

  if (env.GITHUB_ACTIONS && env.GITHUB_EVENT_NAME !== "workflow_dispatch") {
    log("Refused: in GitHub Actions the live test only runs when a person starts it by hand.");
    return 2;
  }
  let key: Secret | undefined;
  try {
    key = readSecret(env, "HERE_API_KEY", { rejectPlaceholders: true });
  } catch (error) {
    log(`Refused: ${(error as Error).message}`); // names the variable, never the value
    return 2;
  }
  if (!key) {
    log("Refused: HERE_API_KEY is not set, so nothing was sent.");
    return 2;
  }

  const { out, "save-answers": saveAnswers } = options;
  const secret = key;
  const save = (name: string, text: string) => writeFileSync(join(out, name), withoutKey(text, secret));
  mkdirSync(saveAnswers ? join(out, "answers") : out, { recursive: true });

  const outcome = await runPlan({
    client: createLiveClient({ key, fetchFn, pauseMs }),
    key,
    departureTime,
    plan,
    onAnswer: saveAnswers ? (id, answer) => save(join("answers", `${id}.json`), answer) : undefined,
  });

  const report = withoutKey(renderReport(outcome), key);
  save("report.md", report);
  save("results.json", resultsJson(outcome));
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, report);
  log(report);
  return outcome.overall === "PASS" ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2), {
    env: process.env,
    now: new Date(),
    fetchFn: fetch,
    log: (line) => console.info(line),
  });
}
