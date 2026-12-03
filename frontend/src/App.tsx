import { useEffect, useReducer, useState } from "react";
import { AccountBar } from "./components/AccountBar";
import { CrashAlertBanner } from "./components/CrashAlertBanner";
import { ConnectionPanel } from "./components/ConnectionPanel";
import { EventLog } from "./components/EventLog";
import { ForwardingPanel } from "./components/ForwardingPanel";
import { GpsStatus } from "./components/GpsStatus";
import { LiveMap } from "./components/LiveMap";
import { AccountStep, ConnectStep, PairStep, Stepper } from "./components/Onboarding";
import { PreviewMode, useSimulatedFix } from "./components/PreviewMode";
import { TelemetryCards } from "./components/TelemetryCards";
import { useCrashReporting } from "./hooks/useCrashReporting";
import { useForwarding } from "./hooks/useForwarding";
import { useSerialConnection } from "./hooks/useSerialConnection";
import { useSession } from "./hooks/useSession";
import { CANCEL_COMMAND } from "./lib/serialProtocol";
import { fetchOwnedDevice, supabase, type PairedDevice } from "./lib/supabase";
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

  // Onboarding state. The step shown is derived from this, so a reload resumes
  // at the first step that is not yet satisfied.
  const { session, loading: sessionLoading } = useSession();
  const userId = session?.user.id ?? null;
  const [localOnly, setLocalOnly] = useState(false);
  const [pairSkipped, setPairSkipped] = useState(false);
  const [device, setPairedDevice] = useState<PairedDevice | null>(null);
  const [deviceCheckedFor, setDeviceCheckedFor] = useState<string | null>(null);
  const [onboarded, setOnboarded] = useState(false);
  const [forwardOn, setForwardOn] = useState(false);
  // Crash alerts to the account are separate from location forwarding and on by default.
  const [alertsOn, setAlertsOn] = useState(true);

  // Skip pairing when the signed-in user already owns a device.
  useEffect(() => {
    setPairedDevice(null);
    setDeviceCheckedFor(null);
    if (!userId) return;
    let cancelled = false;
    fetchOwnedDevice(userId)
      .then((found) => !cancelled && setPairedDevice(found))
      .catch(() => undefined) // Treated as "no device": the pairing step is shown.
      .finally(() => !cancelled && setDeviceCheckedFor(userId));
    return () => {
      cancelled = true;
    };
  }, [userId]);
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
  const deviceInfo = previewOn ? SIMULATED_DEVICE : state.device;

  const forwardResult = useForwarding(forwardOn && !previewOn, device?.id ?? null, state.latestGps);
  const alertResult = useCrashReporting(alertsOn, device?.id ?? null, state.lastEvent);

  // A device can flag its own readings as simulated. They are labelled and never forwarded.
  const gpsSimulated = gps?.sim === true;
  const fixSimulated = previewOn || fix?.sim === true;

  async function cancelCrashAlert(): Promise<string | null> {
    dispatch({ type: "log", level: "info", message: "Cancel alert requested", at: Date.now() });
    const error = await serial.send(CANCEL_COMMAND);
    if (error) {
      dispatch({ type: "log", level: "error", message: `Could not send cancel: ${error}`, at: Date.now() });
    }
    return error;
  }

  const crashBanner = state.crashAlert && (
    <CrashAlertBanner
      alert={state.crashAlert}
      canCancel={state.connection === "connected"}
      onCancel={cancelCrashAlert}
    />
  );

  const receiving = state.connection === "connected" && state.lastMessageAt !== null;
  const onboarding = onboardingStep();

  /** The first unsatisfied step, or null when the dashboard should show. */
  function onboardingStep(): 0 | 1 | 2 | null {
    if (supabase && !localOnly && !session) return 0;
    if (supabase && session && !device && !pairSkipped) return 1;
    return onboarded ? null : 2;
  }

  function signOut() {
    setForwardOn(false);
    setPairSkipped(false);
    setLocalOnly(false);
    void supabase?.auth.signOut();
  }

  if (supabase && sessionLoading) return <div className="app"><p>Loading...</p></div>;

  if (onboarding !== null) {
    return (
      <div className="app">
        <header>
          <h1>SafeRide setup</h1>
          <p className="tagline">Prototype. Not a certified safety device.</p>
        </header>
        {crashBanner}
        <main className="onboarding">
          <Stepper current={onboarding} />
          {onboarding === 0 && <AccountStep onLocalOnly={() => setLocalOnly(true)} />}
          {onboarding === 1 && userId && deviceCheckedFor !== userId && <p>Checking for your device...</p>}
          {onboarding === 1 && userId && deviceCheckedFor === userId && (
            <PairStep userId={userId} onPaired={setPairedDevice} onSkip={() => setPairSkipped(true)} />
          )}
          {onboarding === 2 && (
            <ConnectStep
              supported={serial.supported}
              status={state.connection}
              error={state.connectionError}
              device={state.device}
              receiving={receiving}
              onConnect={() => void serial.connect()}
              onContinue={() => setOnboarded(true)}
            />
          )}
        </main>
      </div>
    );
  }

  return (
    <div className="app">
      <header>
        <h1>SafeRide dashboard</h1>
        {supabase && (
          <AccountBar
            email={session?.user.email ?? null}
            device={device}
            onSignOut={session ? signOut : null}
            onSignIn={session ? null : () => setLocalOnly(false)}
          />
        )}
        <p className="tagline">Prototype. Not a certified safety device.</p>
        {previewOn && (
          <div className="banner banner-sim" role="status">
            SIMULATED DATA. Not from a real device.
          </div>
        )}
        {!previewOn && gpsSimulated && (
          <div className="banner banner-sim" role="status">
            SIMULATED READINGS from the device. Not a real position. Not sent to your account.
          </div>
        )}
        {!serial.supported && (
          <div className="banner banner-error" role="alert">
            Web Serial is not available in this browser. Use desktop Chrome or Edge on HTTPS or
            localhost. Preview mode still works.
          </div>
        )}
      </header>

      {crashBanner}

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
            simulated={previewOn || gpsSimulated}
            fixAgeSeconds={fixAgeSeconds}
            satellites={gps?.satellites ?? null}
            satellitesInView={gps?.sats_view ?? null}
            hdop={gps?.hdop ?? null}
          />
          <PreviewMode active={previewOn} onToggle={setPreviewOn} />
          {device && (
            <ForwardingPanel
              enabled={forwardOn}
              deviceName={device.display_name}
              result={forwardResult}
              onToggle={setForwardOn}
              alertsEnabled={alertsOn}
              alertResult={alertResult}
              onAlertsToggle={setAlertsOn}
            />
          )}
        </div>

        <div className="col col-wide">
          <LiveMap
            fix={fix}
            simulated={fixSimulated}
            stale={previewOn ? false : liveFixStatus !== "fix"}
            fixAgeSeconds={fixAgeSeconds}
          />
          <TelemetryCards fix={fix} device={deviceInfo} simulated={fixSimulated} preview={previewOn} />
          <EventLog entries={state.log} />
        </div>
      </main>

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
