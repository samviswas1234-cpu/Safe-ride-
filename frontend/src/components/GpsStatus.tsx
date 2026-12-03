import type { FixStatus } from "../lib/telemetryStore";

const FIX_LABEL: Record<FixStatus, string> = {
  searching: "Searching for GPS fix",
  fix: "Fix acquired",
  stale: "Data is stale. No recent GPS message.",
  signal_lost: "Signal lost (device reports no fix)",
  disconnected: "Device disconnected. Not live.",
};

interface Props {
  status: FixStatus;
  simulated: boolean;
  /** Seconds since the last valid position, or null if there has been none. */
  fixAgeSeconds: number | null;
  satellites: number | null;
  hdop: number | null;
}

export function GpsStatus({ status, simulated, fixAgeSeconds, satellites, hdop }: Props) {
  const label = simulated ? "Simulated data (not live)" : FIX_LABEL[status];

  return (
    <section className="card" aria-labelledby="gps-title">
      <h2 id="gps-title">GPS status</h2>
      <p className={`fix-badge fix-${simulated ? "simulated" : status}`} role="status">
        {label}
      </p>
      <dl className="kv">
        <dt>Satellites</dt>
        <dd>{satellites ?? "n/a"}</dd>
        <dt>HDOP</dt>
        <dd>{hdop ?? "n/a"}</dd>
        <dt>Last valid fix</dt>
        <dd>{fixAgeSeconds === null ? "none yet" : `${fixAgeSeconds.toFixed(0)} s ago`}</dd>
      </dl>
      {/* TODO: stale-fix threshold is FIX_STALE_AFTER_MS in lib/telemetryStore.ts. */}
    </section>
  );
}
