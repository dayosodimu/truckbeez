/**
 * Android "<app> isn't responding" (ANR) dialogs.
 *
 * Slow CI emulators often show one for the system launcher or System UI right after boot
 * ("Pixel Launcher isn't responding"). It sits on top of the app under test and hides it, so
 * every selector fails. Those are dismissed with "Wait" and recorded. An ANR dialog that
 * names the app under test is a real defect (main thread blocked > 5 s): it is NOT dismissed,
 * and the test fails with the dialog's text (BR-86).
 */
export const APP_NAME = "TruckBeez";
const DIALOG_TITLE = 'android=new UiSelector().resourceId("android:id/alertTitle")';
const WAIT_BUTTON = 'android=new UiSelector().resourceId("android:id/aerr_wait")';

export type AnrVerdict = { kind: "none" } | { kind: "other-app"; title: string } | { kind: "app-under-test"; title: string };

/** Pure, so it can be unit-tested: which kind of ANR dialog a title is. */
export function classifyAnrTitle(title: string | undefined, appName: string = APP_NAME): AnrVerdict {
  if (!title || !/isn['’]t responding|not responding/i.test(title)) return { kind: "none" };
  return title.toLowerCase().includes(appName.toLowerCase()) ? { kind: "app-under-test", title } : { kind: "other-app", title };
}

export const dismissed: string[] = [];

/**
 * Dismiss other apps' ANR dialogs (up to `max` in a row). Throws if the dialog is ours.
 * Returns how many were dismissed. A no-op on iOS.
 */
export async function dismissSystemAnr(max = 3): Promise<number> {
  if (!driver.isAndroid) return 0;
  let count = 0;
  for (; count < max; count++) {
    const title = await $(DIALOG_TITLE);
    if (!(await title.isExisting())) break;
    const verdict = classifyAnrTitle(await title.getText());
    if (verdict.kind === "none") break;
    if (verdict.kind === "app-under-test") throw new Error(`App not responding: "${verdict.title}"`);
    const wait = await $(WAIT_BUTTON);
    if (!(await wait.isExisting())) break;
    await wait.click();
    dismissed.push(verdict.title);
    console.warn(`[e2e] dismissed system dialog: "${verdict.title}"`);
  }
  return count;
}
