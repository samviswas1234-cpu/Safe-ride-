import type { CrashReportResult } from "../hooks/useCrashReporting";
import type { IngestResponse } from "../lib/backend";

interface Props {
  enabled: boolean;
  deviceName: string;
  result: IngestResponse | null;
  onToggle: (enabled: boolean) => void;
  alertsEnabled: boolean;
  alertResult: CrashReportResult | null;
  onAlertsToggle: (enabled: boolean) => void;
}

/** Opt-in toggle for live GPS (off by default) and a separate toggle for crash alerts (on by default). */
export function ForwardingPanel({
  enabled,
  deviceName,
  result,
  onToggle,
  alertsEnabled,
  alertResult,
  onAlertsToggle,
}: Props) {
  return (
    <section className="card" aria-labelledby="forward-title">
      <h2 id="forward-title">Send to my account</h2>
      <label className="toggle">
        <input type="checkbox" checked={enabled} onChange={(e) => onToggle(e.target.checked)} />
        Send live GPS data for {deviceName} to my account
      </label>
      <p className="hint">
        Off by default. At most one update every 5 seconds, only while this page is open and you are signed in. Simulated
        readings are never sent.
      </p>
      {enabled && result && (
        <p role="status" className={result.success ? undefined : "error"}>
          {result.success
            ? `Last sent ${result.received_at ?? ""} (fix: ${String(result.fix)}, history stored: ${String(result.stored_history)})`
            : `Failed: ${result.error ?? "unknown error"}`}
        </p>
      )}

      <label className="toggle">
        <input type="checkbox" checked={alertsEnabled} onChange={(e) => onAlertsToggle(e.target.checked)} />
        Send crash alerts to my account
      </label>
      <p className="hint">
        Saves crash alerts and cancellations to your account history. Nobody is notified and no
        emergency service is contacted. Works only while this page is open.
      </p>
      {alertsEnabled && alertResult && (
        <p role="status" className={alertResult.response.success ? undefined : "error"}>
          {alertResult.response.success
            ? alertResult.kind === "crash"
              ? "Crash alert saved to your account."
              : "Crash cancellation saved to your account."
            : `Crash alert not saved: ${alertResult.response.error ?? "unknown error"}`}
        </p>
      )}
    </section>
  );
}
