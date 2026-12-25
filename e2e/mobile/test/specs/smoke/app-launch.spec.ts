import { MapScreen } from "../../../src/screens/MapScreen.js";
import { ProfileScreen } from "../../../src/screens/ProfileScreen.js";
import { setLocation } from "../../../src/support/geo.js";
import { loadGpx } from "../../../src/support/gpx.js";

const START = loadGpx(new URL("../../../fixtures/gpx/nj-short-loop.gpx", import.meta.url))[0];

/**
 * TB-PLT-01: fresh install → location permission (auto-granted by the capabilities)
 * → the map layer with the map, the truck chip and the route panel.
 * Needs no API: a fresh install has no truck details, so no route is requested.
 */
describe("App launch @smoke", () => {
  before(async () => {
    // A known, stationary position, so the app sees "parked" and offers trip entry.
    await setLocation(START);
  });

  it("@smoke TB-PLT-01 shows the map, the truck chip and the route panel after launch", async () => {
    await MapScreen.waitForMap();
    await expect(MapScreen.profileChip).toBeDisplayed();
    await expect(MapScreen.panel).toBeDisplayed();
    await expect(MapScreen.errorSheet).not.toBeDisplayed();
    await expect(MapScreen.errorBanner).not.toBeDisplayed();
  });

  it("@smoke BR-29 asks for truck details before any route on a fresh install", async () => {
    await expect(MapScreen.needsProfile).toBeDisplayed();
    await expect(MapScreen.setTruck).toBeDisplayed();
    // No route request without a truck profile (BR-29 §9).
    await expect(MapScreen.submit).not.toBeDisplayed();
    await expect(MapScreen.routeLine).not.toBeDisplayed();
  });

  it("@smoke BR-29 opens the truck details editor while parked, and goes back to the map", async () => {
    await MapScreen.setTruck.click();
    await ProfileScreen.waitUntilShown();
    await expect(ProfileScreen.save).toBeDisplayed();
    await expect(ProfileScreen.movingLock).not.toBeDisplayed();
    await ProfileScreen.back.click();
    await ProfileScreen.root.waitForDisplayed({ reverse: true });
    await MapScreen.waitForMap();
  });
});
