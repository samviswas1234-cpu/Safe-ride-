import type { GpsFixMessage } from "../lib/serialProtocol";
import type { DeviceInfo } from "../lib/telemetryStore";

interface Props {
  /** Latest valid fix (live or simulated). Null shows placeholders. */
  fix: GpsFixMessage | null;
  device: DeviceInfo;
  simulated: boolean;
}

function formatCoord(value: number | undefined): string {
  return value === undefined ? "n/a" : value.toFixed(6);
}

export function TelemetryCards({ fix, device, simulated }: Props) {
  return (
    <section className="cards" aria-label="Telemetry">
      <article className="card">
        <h3>Coordinates</h3>
        <p className="value">
          {fix ? `${formatCoord(fix.lat)}, ${formatCoord(fix.lon)}` : "No fix"}
        </p>
      </article>
      <article className="card">
        <h3>Speed</h3>
        <p className="value">
          {fix?.speed_kmph != null ? `${fix.speed_kmph.toFixed(1)} km/h` : "n/a"}
        </p>
      </article>
      <article className="card">
        <h3>Device</h3>
        <p className="value">{simulated ? "SIMULATED" : device.device ?? "Not reported"}</p>
        <p className="hint">Firmware: {simulated ? "n/a (simulated)" : device.fw ?? "not reported"}</p>
      </article>
    </section>
  );
}
