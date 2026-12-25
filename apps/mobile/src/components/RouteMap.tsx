import Constants from 'expo-constants';
import { useEffect, useRef } from 'react';
import { Platform, StyleSheet, Text, View } from 'react-native';
import MapView, { Marker, Polyline } from 'react-native-maps';
import type { LatLng } from '@truckbeez/shared';
import { usePalette } from '../theme';

interface Props {
  /** Only a validated route's geometry. Undefined in every error state (BR-31 AC-1, AC-9). */
  routeLine?: LatLng[];
  destination?: LatLng;
}

const toCoord = (p: LatLng) => ({ latitude: p.lat, longitude: p.lng });

/**
 * Android needs a Google Maps key at build time; without one the SDK crashes at launch.
 * app.config.ts records whether the build has it (store builds can't be made without it).
 */
export function mapAvailable(
  os: string = Platform.OS,
  extra: Record<string, unknown> | undefined = Constants.expoConfig?.extra,
): boolean {
  return os !== 'android' || extra?.androidMapsConfigured === true;
}

/** Map with the route line (`map.routeLine`). The route line never exists without a route. */
export function RouteMap({ routeLine, destination, available = mapAvailable() }: Props & { available?: boolean }) {
  const palette = usePalette();
  const map = useRef<MapView>(null);

  useEffect(() => {
    if (routeLine && routeLine.length > 1) {
      map.current?.fitToCoordinates(routeLine.map(toCoord), {
        edgePadding: { top: 96, right: 48, bottom: 240, left: 48 },
        animated: true,
      });
    }
  }, [routeLine]);

  if (!available) {
    // The route panel still works; only the map tiles are missing (dev and CI builds only).
    return (
      <View testID="map.unavailable" style={[StyleSheet.absoluteFill, styles.unavailable, { backgroundColor: palette.surface }]}>
        <Text style={[styles.unavailableText, { color: palette.text }]}>Map unavailable in this build</Text>
      </View>
    );
  }

  return (
    <MapView ref={map} testID="map.view" style={StyleSheet.absoluteFill} accessibilityLabel="Map">
      {routeLine && (
        <Polyline testID="map.routeLine" coordinates={routeLine.map(toCoord)} strokeColor={palette.brandStrong} strokeWidth={6} />
      )}
      {destination && <Marker testID="map.destination" coordinate={toCoord(destination)} title="Destination" />}
    </MapView>
  );
}

const styles = StyleSheet.create({
  unavailable: { alignItems: 'center', justifyContent: 'center' },
  unavailableText: { fontSize: 18 },
});
