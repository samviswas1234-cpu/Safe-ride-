import type { GpsFixMessage } from "../lib/serialProtocol";
import type { DeviceInfo } from "../lib/telemetryStore";

interface Props {
  /** Latest valid fix (live or simulated). Null shows placeholders. */
  fix: GpsFixMessage | null;
  device: DeviceInfo;
  /** The position and speed shown are simulated (preview mode or a device sim reading). */
  simulated: boolean;
  /** Preview mode: there is no device at all. */
  preview: boolean;
}

function formatCoord(value: number | undefined): string {
  return value === undefined ? "n/a" : value.toFixed(6);
}

const SimBadge = () => <span className="sim-badge">SIMULATED</span>;

export function TelemetryCards({ fix, device, simulated, preview }: Props) {
  return (
    <section className="cards" aria-label="Telemetry">
      <article className="card">
        <h3>Coordinates {simulated && fix && <SimBadge />}</h3>
        <p className="value">
          {fix ? `${formatCoord(fix.lat)}, ${formatCoord(fix.lon)}` : "No fix"}
        </p>
      </article>
      <article className="card">
        <h3>Speed {simulated && fix && <SimBadge />}</h3>
        <p className="value">
          {fix?.speed_kmph != null ? `${fix.speed_kmph.toFixed(1)} km/h` : "n/a"}
        </p>
      </article>
      <article className="card">
        <h3>Device</h3>
        <p className="value">{preview ? "SIMULATED" : device.device ?? "Not reported"}</p>
        <p className="hint">Firmware: {preview ? "n/a (simulated)" : device.fw ?? "not reported"}</p>
      </article>
    </section>
  );
}
