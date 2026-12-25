/**
 * One way to find elements on both platforms: by React Native `testID`.
 *
 * - iOS: RN maps `testID` to the accessibility identifier, so the Appium
 *   `accessibility id` strategy (`~id`) finds it.
 * - Android: RN maps `testID` to the view's resource-id, while `accessibility id`
 *   matches content-desc (the screen-reader label). So we use a UiSelector on the
 *   resource-id instead, matching it with or without a `<package>:id/` prefix. We never
 *   put testIDs into accessibilityLabel: that would make TalkBack read "map.view" to drivers.
 *
 * IDs are the app's dot.case testIDs (apps/mobile/TESTIDS.md), e.g. `route.panel`.
 *
 * Never select by XPath index or by visible (localised) text.
 */
export function testIdSelector(id: string, platform: "ios" | "android" = currentPlatform()): string {
  if (!TEST_ID.test(id)) throw new Error(`Invalid testID "${id}": use the app's dot.case IDs (apps/mobile/TESTIDS.md)`);
  if (platform === "ios") return `~${id}`;
  const escaped = id.replace(/[.*+?^${}()|[\]\\-]/g, "\\\\$&");
  return `android=new UiSelector().resourceIdMatches("^(.+:id/)?${escaped}$")`;
}

/** dot.case segments: `route.panel`, `truckProfile.height.preset.13-6`, `truckProfile.hazmat.class.3`. */
export const TEST_ID = /^[a-z][A-Za-z0-9]*(\.[A-Za-z0-9][A-Za-z0-9-]*)*$/;

/** Element by testID. */
export function byTestId(id: string) {
  return $(testIdSelector(id));
}

/** Element by its screen-reader label: only for accessibility assertions, never navigation. */
export function byA11yLabel(label: string) {
  return $(`~${label}`);
}

export function currentPlatform(): "ios" | "android" {
  return driver.isAndroid ? "android" : "ios";
}
