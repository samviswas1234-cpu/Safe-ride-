import { useEffect, useReducer, useState } from "react";
import { ConnectionPanel } from "./components/ConnectionPanel";
import { EventLog } from "./components/EventLog";
import { GpsStatus } from "./components/GpsStatus";
import { LiveMap } from "./components/LiveMap";
import { PreviewMode, useSimulatedFix } from "./components/PreviewMode";
import { TelemetryCards } from "./components/TelemetryCards";
import { useSerialConnection } from "./hooks/useSerialConnection";
import { deriveFixStatus, initialTelemetryState, telemetryReducer, type DeviceInfo } from "./lib/telemetryStore";

const SIMULATED_DEVICE: DeviceInfo = { device: "SIMULATED", fw: null };

/** Re-renders every intervalMs so ages ("last fix 4 s ago") stay current. */
function useNow(intervalMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(id);
  }, [intervalMs]);
  return now;
}

export default function App() {
  const [state, dispatch] = useReducer(telemetryReducer, initialTelemetryState);
  const [previewOn, setPreviewOn] = useState(false);
  const now = useNow(500);
  const simulated = useSimulatedFix(previewOn);

  const serial = useSerialConnection({
    onTelemetry: (telemetry) => dispatch({ type: "telemetry", telemetry, at: Date.now() }),
    onStatus: (status, error) => dispatch({ type: "connection", status, error, at: Date.now() }),
  });

  const liveFixStatus = deriveFixStatus(state, now);

  // Preview data is kept separate from the live store. The UI labels it as simulated.
  const gps = previewOn ? (simulated?.gps ?? null) : state.latestGps;
  const fix = previewOn ? (simulated?.gps ?? null) : state.latestFix;
  const fixAt = previewOn ? (simulated?.at ?? null) : state.latestFixAt;
  const fixAgeSeconds = fixAt === null ? null : (now - fixAt) / 1000;
  const device = previewOn ? SIMULATED_DEVICE : state.device;

  return (
    <div className="app">
      <header>
        <h1>SafeRide dashboard</h1>
        <p className="tagline">Prototype. Not a certified safety device.</p>
        {previewOn && (
          <div className="banner banner-sim" role="status">
            SIMULATED DATA. Not from a real device.
          </div>
        )}
        {!serial.supported && (
          <div className="banner banner-error" role="alert">
            Web Serial is not available in this browser. Use desktop Chrome or Edge on HTTPS or
            localhost. Preview mode still works.
          </div>
        )}
      </header>

      <main className="grid">
        <div className="col">
          <ConnectionPanel
            supported={serial.supported}
            status={state.connection}
            error={state.connectionError}
            onConnect={() => void serial.connect()}
            onDisconnect={() => void serial.disconnect()}
          />
          <GpsStatus
            status={liveFixStatus}
            simulated={previewOn}
            fixAgeSeconds={fixAgeSeconds}
            satellites={gps?.satellites ?? null}
            hdop={gps?.hdop ?? null}
          />
          <PreviewMode active={previewOn} onToggle={setPreviewOn} />
        </div>

        <div className="col col-wide">
          <LiveMap
            fix={fix}
            simulated={previewOn}
            stale={previewOn ? false : liveFixStatus !== "fix"}
            fixAgeSeconds={fixAgeSeconds}
          />
          <TelemetryCards fix={fix} device={device} simulated={previewOn} />
          <EventLog entries={state.log} />
        </div>
      </main>

      {/* TODO(stage 6): opt-in forwarding to Supabase via forwardTelemetry() in lib/supabase.ts.
          Needs sign-in and the pairing UI first. Off by default. */}

      <footer className="safety">
        <h2>Safety notes</h2>
        <ul>
          <li>Prototype only. This is not a certified vehicle safety or emergency-response system.</li>
          <li>Do not use the dashboard while riding. A passenger or stationary operator should handle it.</li>
          <li>GPS can be inaccurate, delayed, or unavailable indoors and in obstructed areas.</li>
          <li>Check the fix age. A missing fix is not a confirmed stationary location.</li>
          <li>The dashboard cannot track the device while the laptop is disconnected.</li>
          <li>Get consent before collecting or sharing anyone's location. Do not publish live location.</li>
        </ul>
      </footer>
    </div>
  );
}
