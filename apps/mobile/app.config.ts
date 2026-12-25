import type { ConfigContext, ExpoConfig } from 'expo/config';

/**
 * Extends app.json. The Android Google Maps key is a build-time value from the build
 * environment (EAS secret or CI secret), never committed (non-negotiable #3). iOS uses Apple Maps.
 *
 * Without the key the Google Maps SDK crashes the Android app at launch, so:
 * - a store build (EAS profile `production` or `preview`) fails here instead of shipping a crash;
 * - any other build (local, CI E2E) records that the map is unavailable, and RouteMap shows a
 *   placeholder (`map.unavailable`) while the route panel keeps working (BR-86).
 */
const STORE_PROFILES = new Set(['production', 'preview']);

export default ({ config }: ConfigContext): ExpoConfig => {
  const androidMapsKey = process.env.GOOGLE_MAPS_ANDROID_API_KEY || undefined;
  const profile = process.env.EAS_BUILD_PROFILE;
  if (!androidMapsKey && profile && STORE_PROFILES.has(profile)) {
    throw new Error(`GOOGLE_MAPS_ANDROID_API_KEY is not set for the "${profile}" build: the Android map would crash at launch.`);
  }
  return {
    ...(config as ExpoConfig),
    android: {
      ...config.android,
      config: { ...config.android?.config, googleMaps: { apiKey: androidMapsKey } },
    },
    extra: { ...config.extra, androidMapsConfigured: Boolean(androidMapsKey) },
  };
};
