# Live test: US tunnel bans (BR-12)

Checks whether HERE keeps hazmat trucks out of the US tunnels that ban them. Every other routing test uses made-up HERE answers, so this is the only one that shows what HERE really does.

**It runs only when a person starts it.** Opening, updating or merging a pull request never sends anything to HERE, even with the key saved. The code is in `services/api/test/live/tunnelBans/`.

## What it sends

62 requests across 8 trips, with a hard stop at 100 including retries. HERE lists the first 5,000 truck requests a month as free.

| Trip | Tunnel | Expected |
|---|---|---|
| 1 | Hampton Roads, I-64, VA | Banned for poison gas and bulk gasoline, allowed for class 9 |
| 2 | Fort McHenry, I-95, MD | Banned |
| 3 | Wallace, I-10, AL | Banned |
| 4 | SR 99, Seattle, WA | Banned |
| 5 | Eisenhower-Johnson, I-70, CO | Banned while Loveland Pass is open |
| 6 | Lincoln, NJ to NY | Banned |
| 7 | Big Walker Mountain, I-77, VA | Allowed |
| 8 | Dartford, UK | Category B must stay out: proves the category setting works |

| Step | Sent | Question |
|---|---|---|
| A | No hazmat | Is the tunnel the normal route? If not, the rest of that trip isn't run |
| B | The load, exactly as the API sends it | Does the route stay out of the tunnel and the banned ones nearby? |
| C | Step A's route, checked again with step B's truck | Does HERE's map hold the ban? |
| D | Hazmat types only | Do the types do the work? |
| E | Tunnel category B only | Does category B do anything in the US? |

The official source for each ban is in `cases.ts`.

## Save the HERE key (once)

1. In GitHub, open the repository's **Settings**, then **Secrets and variables**, then **Actions**.
2. Choose **New repository secret**.
3. Name it `HERE_API_KEY`, paste the key from your HERE account as the value, and choose **Add secret**.

Paste the key only there, never in a chat, an issue or a file (`docs/secrets.md`).

## Run it

1. Check that Loveland Pass (US 6, Colorado) is open, and that none of the tunnels is closed.
2. In GitHub, open **Actions**, then **tunnel-ban-live**, then **Run workflow**. The workflow appears there once it's on `main`.
3. Keep the branch on `main`. Type `SEND` in the confirm box. Leave it empty to list the requests and send nothing.
4. Choose **Run workflow**. The report shows on the run's page, and as the `tunnel-ban-report` download.

The repository is public, so the report is too. It holds verdicts, road names and HERE's notices, never the key or HERE's full answers.

To run it on your own computer, with `HERE_API_KEY` set in your environment:

```bash
npm ci && npm run build:shared
cd services/api
npx tsx test/live/tunnelBans/cli.ts                        # lists the requests, sends nothing
npx tsx test/live/tunnelBans/cli.ts --live --save-answers  # sends them, keeps HERE's answers in reports/ (not in git)
```

## Read the result

| Result | Meaning |
|---|---|
| PASS | Every banned load stayed out, and HERE's map holds each ban |
| BLOCKED | At least one ban failed. Keep hazmat routing out of the release until a rerun passes |
| INCOMPLETE | Something wasn't judged: a missed tunnel, an error, or the UK check failed |
| NEEDS A LOOK | Nothing failed, but the rows marked Review need a person |

Only PASS makes the workflow green.

- **Trip 6 will probably need a look.** HERE may not say which level of the George Washington Bridge it uses. The upper level is legal and the lower one isn't.
- **A pass covers only these tunnels.** Run it again before each release that changes hazmat routing, and once the new Hampton Roads tunnels open.

## If HERE fails a ban

1. Keep hazmat routing out of the release.
2. Add our own list of banned tunnels on the server, ask HERE to avoid them, and reject any route that still uses one.
3. Run this test again, then add the other US tunnels with bans.
