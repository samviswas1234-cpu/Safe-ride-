import { fixStatusLabel, formatSatellites, type FixStatus } from "../lib/telemetryStore";

interface Props {
  status: FixStatus;
  simulated: boolean;
  /** Seconds since the last valid position, or null if there has been none. */
  fixAgeSeconds: number | null;
  /** Satellites used in the fix. */
  satellites: number | null;
  /** Satellites in view. Null on firmware before 1.2.0. */
  satellitesInView: number | null;
  hdop: number | null;
}

export function GpsStatus({ status, simulated, fixAgeSeconds, satellites, satellitesInView, hdop }: Props) {
  const label = simulated ? "Simulated data (not live)" : fixStatusLabel(status, satellitesInView);

  return (
    <section className="card" aria-labelledby="gps-title">
      <h2 id="gps-title">GPS status</h2>
      <p className={`fix-badge fix-${simulated ? "simulated" : status}`} role="status">
        {label}
      </p>
      {simulated && <p className="sim-badge">SIMULATED</p>}
      <dl className="kv">
        <dt>Satellites (used / in view)</dt>
        <dd>{formatSatellites(satellites, satellitesInView)}</dd>
        <dt>HDOP</dt>
        <dd>{hdop ?? "n/a"}</dd>
        <dt>Last valid fix</dt>
        <dd>{fixAgeSeconds === null ? "none yet" : `${fixAgeSeconds.toFixed(0)} s ago`}</dd>
      </dl>
      {/* TODO: stale-fix threshold is FIX_STALE_AFTER_MS in lib/telemetryStore.ts. */}
    </section>
  );
}
