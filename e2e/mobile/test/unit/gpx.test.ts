import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { adbGeoFixArgs, simctlStartArgs } from "../../src/support/geo.js";
import { distanceM, loadGpx, parseGpx, resample, trackLengthM } from "../../src/support/gpx.js";
import { TEST_ID, testIdSelector } from "../../src/support/selectors.js";
import { TID } from "../../src/testIds.js";
import { classifyAnrTitle } from "../../src/support/systemDialogs.js";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "android" || name === "ios" || name === "__tests__") continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...sourceFiles(p));
    else if (/\.tsx?$/.test(name)) out.push(readFileSync(p, "utf8"));
  }
  return out;
}

const fixture = new URL("../../fixtures/gpx/nj-short-loop.gpx", import.meta.url);

describe("parseGpx", () => {
  it("reads track points with elevation and time", () => {
    const pts = parseGpx(`<gpx><trk><trkseg>
      <trkpt lat="40.1" lon="-74.2"><ele>12.5</ele><time>2026-11-07T10:00:00Z</time></trkpt>
      <trkpt lat='40.2' lon='-74.3'/>
    </trkseg></trk></gpx>`);
    assert.deepEqual(pts, [
      { lat: 40.1, lng: -74.2, ele: 12.5, time: Date.parse("2026-11-07T10:00:00Z") },
      { lat: 40.2, lng: -74.3 },
    ]);
  });

  it("prefers trkpt over wpt, falls back to rtept", () => {
    assert.equal(parseGpx(`<wpt lat="1" lon="1"/><trkpt lat="2" lon="2"/>`)[0].lat, 2);
    assert.equal(parseGpx(`<wpt lat="1" lon="1"/><rtept lat="3" lon="3"/>`)[0].lat, 3);
  });

  it("rejects empty and out-of-range tracks", () => {
    assert.throws(() => parseGpx("<gpx/>"), /no trkpt/);
    assert.throws(() => parseGpx(`<trkpt lat="91" lon="0"/>`), /Invalid GPX point/);
  });

  it("loads the smoke fixture", () => {
    const pts = loadGpx(fixture);
    assert.equal(pts.length, 6);
    const len = trackLengthM(pts);
    assert.ok(len > 1500 && len < 3000, `fixture length ${len} m`);
  });
});

describe("resample", () => {
  const line = [
    { lat: 40.0, lng: -74.0 },
    { lat: 40.0 + 1000 / 111_195, lng: -74.0 }, // ~1 km due north
  ];

  it("spaces fixes by speed × interval and keeps both ends", () => {
    const fixes = resample(line, { speedKph: 36 }); // 10 m/s → 10 m per fix
    assert.ok(fixes.length >= 100 && fixes.length <= 102, `got ${fixes.length}`);
    assert.deepEqual([fixes[0].lat, fixes[0].lng], [line[0].lat, line[0].lng]);
    const last = fixes[fixes.length - 1];
    assert.deepEqual([last.lat, last.lng], [line[1].lat, line[1].lng]);
    for (let i = 1; i < fixes.length - 1; i++) {
      assert.ok(Math.abs(distanceM(fixes[i - 1], fixes[i]) - 10) < 0.05);
    }
    assert.equal(fixes[1].atMs, 1000);
  });

  it("sets speed and a northward bearing", () => {
    const [f] = resample(line, { speedKph: 90 });
    assert.equal(f.speedMps, 25);
    assert.ok(f.bearing < 0.5 || f.bearing > 359.5);
  });

  it("carries distance across segment joins", () => {
    const pts = loadGpx(fixture);
    const fixes = resample(pts, { speedKph: 72 }); // 20 m per fix
    for (let i = 1; i < fixes.length - 1; i++) {
      assert.ok(Math.abs(distanceM(fixes[i - 1], fixes[i]) - 20) < 1, `step ${i}`);
    }
  });

  it("rejects a non-positive speed", () => {
    assert.throws(() => resample(line, { speedKph: 0 }), /speedKph/);
  });
});

describe("device command builders", () => {
  const [fix] = resample(loadGpx(fixture), { speedKph: 90 });

  it("builds adb emu geo fix as lon lat alt sats knots", () => {
    assert.deepEqual(adbGeoFixArgs(fix), ["emu", "geo", "fix", "-74.137900", "40.705600", "3", "12", "48.6"]);
  });

  it("builds simctl location start with speed in m/s", () => {
    const args = simctlStartArgs("booted", [fix], 90);
    assert.deepEqual(args.slice(0, 6), ["simctl", "location", "booted", "start", "--speed=25.00", "--interval=1"]);
    assert.equal(args[6], "40.705600,-74.137900");
  });
});

describe("testIdSelector", () => {
  it("uses accessibility id on iOS and a resource-id match on Android", () => {
    assert.equal(testIdSelector("route.panel", "ios"), "~route.panel");
    assert.equal(
      testIdSelector("route.panel", "android"),
      'android=new UiSelector().resourceIdMatches("^(.+:id/)?route\\\\.panel$")',
    );
  });

  it("escapes regex characters so a preset id matches only itself", () => {
    const sel = testIdSelector("truckProfile.height.preset.13-6", "android");
    const pattern = sel.match(/resourceIdMatches\("(.*)"\)/)![1].replace(/\\\\/g, "\\");
    const re = new RegExp(pattern);
    assert.ok(re.test("truckProfile.height.preset.13-6"));
    assert.ok(re.test("com.beesroute.truckbeez:id/truckProfile.height.preset.13-6"));
    assert.ok(!re.test("truckProfileXheightXpresetX13-6"));
    assert.ok(!re.test("truckProfile.height.preset.13-60"));
  });

  it("accepts the app's dot.case ids and rejects anything else", () => {
    for (const id of ["app.mapLayer", "truckProfile.hazmat.class.3", "routeError.action.retry"]) {
      assert.doesNotThrow(() => testIdSelector(id, "ios"), id);
    }
    for (const id of ["Map Screen", "map-screen", "route..panel", "route.panel."]) {
      assert.throws(() => testIdSelector(id, "ios"), /dot\.case/, id);
    }
  });
});

describe("TID registry", () => {
  it("lists only valid ids", () => {
    const ids: string[] = [];
    const walk = (o: unknown) => {
      for (const v of Object.values(o as Record<string, unknown>)) {
        if (typeof v === "string") ids.push(v);
        else if (typeof v === "function") ids.push((v as (x: never) => string)("1" as never));
        else if (v && typeof v === "object") walk(v);
      }
    };
    walk(TID);
    assert.ok(ids.length > 40);
    for (const id of ids) assert.match(id, TEST_ID, id);
  });

  it("every id the suite selects is in the app's testID inventory (apps/mobile/TESTIDS.md) or the app source", () => {
    const root = new URL("../../../../apps/mobile/", import.meta.url);
    const src = [readFileSync(new URL("TESTIDS.md", root), "utf8"), ...sourceFiles(fileURLToPath(root))].join("\n");
    const fixed: string[] = [];
    const walk = (o: unknown) => {
      for (const v of Object.values(o as Record<string, unknown>)) {
        if (typeof v === "string") fixed.push(v);
        else if (v && typeof v === "object") walk(v);
      }
    };
    walk(TID);
    const missing = fixed.filter((id) => !src.includes(id));
    assert.deepEqual(missing, [], "testIDs the app doesn't have: update apps/mobile in the same PR");
  });
});

describe("classifyAnrTitle", () => {
  it("dismisses other apps' ANR dialogs and fails on ours", () => {
    assert.deepEqual(classifyAnrTitle("Pixel Launcher isn't responding"), { kind: "other-app", title: "Pixel Launcher isn't responding" });
    assert.deepEqual(classifyAnrTitle("System UI isn’t responding"), { kind: "other-app", title: "System UI isn’t responding" });
    assert.equal(classifyAnrTitle("TruckBeez isn't responding").kind, "app-under-test");
    assert.equal(classifyAnrTitle("truckbeez isn't responding").kind, "app-under-test");
  });

  it("ignores every other dialog", () => {
    for (const t of [undefined, "", "Allow TruckBeez to access this device's location?", "Update available"]) {
      assert.equal(classifyAnrTitle(t).kind, "none", String(t));
    }
  });
});
