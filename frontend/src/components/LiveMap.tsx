import { useEffect } from "react";
import { CircleMarker, MapContainer, TileLayer, useMap } from "react-leaflet";
import "leaflet/dist/leaflet.css";
import type { GpsFixMessage } from "../lib/serialProtocol";

// Neutral view shown until the first valid fix. No position is implied.
const NEUTRAL_CENTER: [number, number] = [20, 0];
const NEUTRAL_ZOOM = 2;

// OpenStreetMap tiles. Attribution is required by the tile usage policy.
const TILE_URL = "https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png";
const TILE_ATTRIBUTION =
  '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors';

interface Props {
  /** Latest valid fix (live or simulated). Null until one arrives. */
  fix: GpsFixMessage | null;
  simulated: boolean;
  /** True when the fix is no longer current, so it is shown as "last known". */
  stale: boolean;
  fixAgeSeconds: number | null;
}

/** Pans the map to the newest fix. Keeps the marker on screen as it moves. */
function FollowFix({ lat, lon }: { lat: number; lon: number }) {
  const map = useMap();
  useEffect(() => {
    map.panTo([lat, lon]);
  }, [map, lat, lon]);
  return null;
}

export function LiveMap({ fix, simulated, stale, fixAgeSeconds }: Props) {
  // Marker colour differs for simulated data so it cannot be mistaken for live.
  const markerColor = simulated ? "#b45309" : stale ? "#6b7280" : "#1d4ed8";

  return (
    <section className="card map-card" aria-labelledby="map-title">
      <h2 id="map-title">Map</h2>
      <div className="map-frame">
        <MapContainer center={NEUTRAL_CENTER} zoom={NEUTRAL_ZOOM} scrollWheelZoom={false} className="map">
          <TileLayer url={TILE_URL} attribution={TILE_ATTRIBUTION} />
          {fix && (
            <>
              <FollowFix lat={fix.lat} lon={fix.lon} />
              <CircleMarker
                center={[fix.lat, fix.lon]}
                radius={9}
                pathOptions={{ color: markerColor, fillColor: markerColor, fillOpacity: 0.8 }}
              />
            </>
          )}
        </MapContainer>
        {fix && simulated && <span className="sim-badge">SIMULATED</span>}
        {!fix && <div className="map-overlay">Waiting for a valid GPS fix. No position shown yet.</div>}
        {fix && (
          <p className="map-caption">
            {simulated ? "SIMULATED position. " : ""}
            {stale ? "Last known position. " : ""}
            {fixAgeSeconds !== null ? `Updated ${fixAgeSeconds.toFixed(0)} s ago.` : ""}
          </p>
        )}
      </div>
      {/* TODO: draw a route only from a sequence of valid fixes (ARCHITECTURE.md section 4.4). */}
    </section>
  );
}
