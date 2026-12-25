import { byTestId } from "../support/selectors.js";
import { dismissSystemAnr } from "../support/systemDialogs.js";

/** Default explicit-wait budgets. No hard sleeps anywhere in the suite. */
export const WAIT = {
  /** Cold start on a CI emulator, incl. JS bundle load. */
  launch: 60_000,
  ui: 10_000,
  /** Parked is confirmed after a 5 s hold plus the GPS-accuracy check (up to ~23 s). */
  parked: 45_000,
  /** Route request through the API + routing provider. */
  route: 30_000,
} as const;

export abstract class BaseScreen {
  /** testID of the element that proves this screen is shown. */
  protected abstract readonly rootId: string;

  get root() {
    return byTestId(this.rootId);
  }

  async waitUntilShown(timeout: number = WAIT.ui): Promise<this> {
    // Each poll first clears another app's "isn't responding" dialog that may cover this one.
    await browser.waitUntil(
      async () => {
        await dismissSystemAnr();
        return this.root.isDisplayed();
      },
      { timeout, interval: 1_000, timeoutMsg: `Screen "${this.rootId}" not shown within ${timeout} ms` },
    );
    return this;
  }

  async isShown(): Promise<boolean> {
    return this.root.isDisplayed();
  }
}
