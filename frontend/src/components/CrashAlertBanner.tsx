import { useEffect, useState } from "react";
import {
  CRASH_DISCLAIMER,
  crashMapLink,
  crashSourceExplanation,
  crashTitle,
  type CrashAlert,
} from "../lib/crashAlert";

interface Props {
  alert: CrashAlert;
  /** False when the serial port is closed: the cancel command cannot be sent. */
  canCancel: boolean;
  /** Writes the cancel command. Resolves to an error message, or null when sent. */
  onCancel: () => Promise<string | null>;
}

/** Full-width alert for a crash the device reported. Stays until the device sends crash_cancelled. */
export function CrashAlertBanner({ alert, canCancel, onCancel }: Props) {
  const [cancelState, setCancelState] = useState<"idle" | "sending" | "sent" | string>("idle");

  // A new crash starts with a fresh button.
  useEffect(() => setCancelState("idle"), [alert.id, alert.at]);

  async function cancel() {
    setCancelState("sending");
    const error = await onCancel();
    setCancelState(error === null ? "sent" : `error:${error}`);
  }

  const link = crashMapLink(alert);
  const failed = cancelState.startsWith("error:");

  return (
    <section className={`crash-alert ${alert.simulated ? "crash-sim" : ""}`} role="alert" aria-labelledby="crash-title">
      <h2 id="crash-title">{crashTitle(alert)}</h2>
      <p>{crashSourceExplanation(alert)}</p>
      <dl className="kv">
        <dt>Time</dt>
        <dd>{new Date(alert.at).toLocaleTimeString()}</dd>
        <dt>Location</dt>
        <dd>
          {link ? (
            <a href={link} target="_blank" rel="noopener noreferrer">
              {alert.lat?.toFixed(6)}, {alert.lon?.toFixed(6)} (open map)
            </a>
          ) : (
            "No GPS position at the time"
          )}
        </dd>
        <dt>Speed before / after</dt>
        <dd>
          {alert.speed_before === null ? "n/a" : `${alert.speed_before.toFixed(1)} km/h`} /{" "}
          {alert.speed_after === null ? "n/a" : `${alert.speed_after.toFixed(1)} km/h`}
        </dd>
        <dt>Peak g</dt>
        <dd>{alert.peak_g === null ? "n/a" : alert.peak_g.toFixed(1)}</dd>
      </dl>
      <p>
        <button
          type="button"
          onClick={() => void cancel()}
          disabled={!canCancel || cancelState === "sending" || cancelState === "sent"}
        >
          Cancel alert
        </button>{" "}
        {cancelState === "sent" && <span>Cancel sent. Waiting for the device to confirm.</span>}
        {failed && <span className="error">Could not send: {cancelState.slice(6)}</span>}
        {!canCancel && <span>Reconnect the device to cancel.</span>}
      </p>
      <p className="hint">{CRASH_DISCLAIMER}</p>
    </section>
  );
}
