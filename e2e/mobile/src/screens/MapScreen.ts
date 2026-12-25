import { TID } from "../testIds.js";
import { byTestId } from "../support/selectors.js";
import { BaseScreen, WAIT } from "./BaseScreen.js";

/** The map layer and the route panel under it (apps/mobile/src/screens/MapScreen.tsx). */
class MapScreenObject extends BaseScreen {
  protected readonly rootId = TID.app.mapLayer;

  get mapView() {
    return byTestId(TID.map.view);
  }
  /** Placeholder the app shows when the build has no Google Maps key. */
  get mapUnavailable() {
    return byTestId(TID.map.unavailable);
  }
  get routeLine() {
    return byTestId(TID.map.routeLine);
  }
  get profileChip() {
    return byTestId(TID.map.profileChip);
  }
  get panel() {
    return byTestId(TID.route.panel);
  }
  get origin() {
    return byTestId(TID.route.origin);
  }
  get destination() {
    return byTestId(TID.route.destination);
  }
  get submit() {
    return byTestId(TID.route.submit);
  }
  get needsProfile() {
    return byTestId(TID.route.needsProfile);
  }
  get setTruck() {
    return byTestId(TID.route.setTruck);
  }
  get parkToPlan() {
    return byTestId(TID.route.parkToPlan);
  }
  get summary() {
    return byTestId(TID.route.summary);
  }
  get errorSheet() {
    return byTestId(TID.routeError.sheet);
  }
  get errorBanner() {
    return byTestId(TID.routeError.banner);
  }

  /**
   * The map layer is up and the map area has rendered: the real map, or the
   * "map unavailable" placeholder in a build without a Maps key.
   */
  async waitForMap(timeout: number = WAIT.launch) {
    await this.waitUntilShown(timeout);
    await browser.waitUntil(async () => (await this.mapView.isDisplayed()) || (await this.mapUnavailable.isDisplayed()), {
      timeout: WAIT.ui,
      timeoutMsg: `Neither "${TID.map.view}" nor "${TID.map.unavailable}" displayed`,
    });
    return this;
  }

  /** Trip entry is unlocked: the app has confirmed the truck is parked (BR-29 §7, NFR-10). */
  async waitUntilParked(timeout: number = WAIT.parked) {
    await this.origin.waitForDisplayed({
      timeout,
      timeoutMsg: `Trip entry still locked after ${timeout} ms (is a holdPosition() running?)`,
    });
  }

  /** Type a trip as "lat, lng" (UC-03 until destination search lands) and ask for a route. */
  async planRoute(origin: { lat: number; lng: number }, destination: { lat: number; lng: number }) {
    await this.origin.setValue(`${origin.lat}, ${origin.lng}`);
    await this.destination.setValue(`${destination.lat}, ${destination.lng}`);
    await this.submit.click();
  }

  async waitForRoute(timeout: number = WAIT.route) {
    await this.summary.waitForDisplayed({ timeout, timeoutMsg: "No route summary shown" });
  }
}

export const MapScreen = new MapScreenObject();
