import { TID, type DimensionField, type HazmatClass, type TunnelOption, type Units } from "../testIds.js";
import { byTestId } from "../support/selectors.js";
import { BaseScreen } from "./BaseScreen.js";

/** A truck as a driver types it in imperial units (the app's default). */
export interface ImperialTruck {
  height: { ft: number; in: number };
  width: { ft: number; in: number };
  length: { ft: number; in: number };
  weightLb: number;
  axles: number;
  hazmat?: { classes: HazmatClass[]; tunnel: TunnelOption };
}

/** Truck details editor (apps/mobile/src/screens/TruckProfileScreen.tsx, BR-29). */
class ProfileScreenObject extends BaseScreen {
  protected readonly rootId = TID.profile.screen;

  units(u: Units) {
    return byTestId(TID.profile.units(u));
  }
  feet(field: DimensionField) {
    return byTestId(TID.profile.feet(field));
  }
  inches(field: DimensionField) {
    return byTestId(TID.profile.inches(field));
  }
  weight(u: Units) {
    return byTestId(TID.profile.weight(u));
  }
  get axlesValue() {
    return byTestId(TID.profile.axlesValue);
  }
  get axlesIncrement() {
    return byTestId(TID.profile.axlesIncrement);
  }
  get axlesDecrement() {
    return byTestId(TID.profile.axlesDecrement);
  }
  get hazmatToggle() {
    return byTestId(TID.profile.hazmatToggle);
  }
  hazmatClass(c: HazmatClass) {
    return byTestId(TID.profile.hazmatClass(c));
  }
  tunnel(t: TunnelOption) {
    return byTestId(TID.profile.tunnel(t));
  }
  get save() {
    return byTestId(TID.profile.save);
  }
  get back() {
    return byTestId(TID.profile.back);
  }
  get movingLock() {
    return byTestId(TID.profile.movingLock);
  }

  async fill(truck: ImperialTruck) {
    await this.units("imperial").click();
    for (const field of ["height", "width", "length"] as const) {
      await this.setText(this.feet(field), truck[field].ft);
      await this.setText(this.inches(field), truck[field].in);
    }
    await this.setText(this.weight("imperial"), truck.weightLb);
    await this.setAxles(truck.axles);
    if (truck.hazmat) {
      if (!(await this.isChecked(this.hazmatToggle))) await this.hazmatToggle.click();
      for (const c of truck.hazmat.classes) {
        if (!(await this.isChecked(this.hazmatClass(c)))) await this.hazmatClass(c).click();
      }
      await this.tunnel(truck.hazmat.tunnel).click();
    }
  }

  private async setText(el: ChainablePromiseElement, value: number) {
    await el.clearValue();
    await el.setValue(String(value));
  }

  private async setAxles(target: number) {
    for (let guard = 0; guard < 20; guard++) {
      const current = Number(await this.axlesValue.getText());
      if (current === target) return;
      await (current < target ? this.axlesIncrement : this.axlesDecrement).click();
    }
    throw new Error(`Could not set axles to ${target}`);
  }

  private async isChecked(el: ChainablePromiseElement): Promise<boolean> {
    return driver.isAndroid ? (await el.getAttribute("checked")) === "true" : (await el.getAttribute("value")) === "1";
  }
}

type ChainablePromiseElement = ReturnType<typeof byTestId>;

export const ProfileScreen = new ProfileScreenObject();
