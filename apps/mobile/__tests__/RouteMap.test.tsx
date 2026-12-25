import { render, screen } from '@testing-library/react-native';
import type { ConfigContext, ExpoConfig } from 'expo/config';
import appConfig from '../app.config';
import { mapAvailable, RouteMap } from '../src/components/RouteMap';

const base = { name: 'TruckBeez', slug: 'truckbeez', android: { package: 'com.beesroute.truckbeez' } } as ExpoConfig;
const build = (env: Record<string, string | undefined>) => {
  const saved = { ...process.env };
  Object.assign(process.env, env);
  for (const [k, v] of Object.entries(env)) if (v === undefined) delete process.env[k];
  try {
    return appConfig({ config: base } as ConfigContext);
  } finally {
    process.env = saved;
  }
};

describe('BR-86 Android map without a Google Maps key', () => {
  it('is available on iOS (Apple Maps) and on Android only when the build had the key', () => {
    expect(mapAvailable('ios', undefined)).toBe(true);
    expect(mapAvailable('android', { androidMapsConfigured: true })).toBe(true);
    expect(mapAvailable('android', { androidMapsConfigured: false })).toBe(false);
    expect(mapAvailable('android', undefined)).toBe(false);
  });

  it('shows a placeholder instead of the native map, and no route line', () => {
    render(<RouteMap available={false} routeLine={[{ lat: 40.7, lng: -74 }, { lat: 40.8, lng: -74.1 }]} />);
    expect(screen.getByTestId('map.unavailable')).toBeTruthy();
    expect(screen.queryByTestId('map.view')).toBeNull();
    expect(screen.queryByTestId('map.routeLine')).toBeNull();
  });

  it('renders the map when available', () => {
    render(<RouteMap available routeLine={[{ lat: 40.7, lng: -74 }, { lat: 40.8, lng: -74.1 }]} />);
    expect(screen.getByTestId('map.view')).toBeTruthy();
    expect(screen.getByTestId('map.routeLine')).toBeTruthy();
  });
});

describe('BR-86 app.config Maps key guard', () => {
  it.each(['production', 'preview'])('fails a "%s" store build without the key', (profile) => {
    expect(() => build({ EAS_BUILD_PROFILE: profile, GOOGLE_MAPS_ANDROID_API_KEY: undefined })).toThrow(/GOOGLE_MAPS_ANDROID_API_KEY/);
  });

  it('marks a local or CI build without the key as map-unavailable', () => {
    const cfg = build({ EAS_BUILD_PROFILE: undefined, GOOGLE_MAPS_ANDROID_API_KEY: undefined });
    expect(cfg.extra?.androidMapsConfigured).toBe(false);
    expect(cfg.android?.config?.googleMaps?.apiKey).toBeUndefined();
  });

  it('passes the key through and marks the map available', () => {
    const key = `test-${Math.random().toString(36).slice(2)}`;
    const cfg = build({ EAS_BUILD_PROFILE: 'production', GOOGLE_MAPS_ANDROID_API_KEY: key });
    expect(cfg.extra?.androidMapsConfigured).toBe(true);
    expect(cfg.android?.config?.googleMaps?.apiKey).toBe(key);
  });
});
