import { useEffect, useState } from "react";
import { useMutation, useQuery } from "convex/react";
import { api } from "../../convex/_generated/api";
import type { PairedDevice } from "../lib/backend";

const RETENTION_OPTIONS = [1, 7, 30, 90] as const;

/** Re-renders once a second so "last update N s ago" stays current. */
function useTick(intervalMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(id);
  }, [intervalMs]);
  return now;
}

function formatTime(ms: number): string {
  return new Date(ms).toLocaleString();
}

/** Live view of what the cloud holds for the signed-in user's device. */
export function CloudPanel({ device }: { device: PairedDevice }) {
  const status = useQuery(api.devices.status, { deviceId: device.id });
  const events = useQuery(api.events.recent, { deviceId: device.id, limit: 5 });
  const updateSettings = useMutation(api.devices.updateSettings);
  const now = useTick(1000);
  const [error, setError] = useState<string | null>(null);

  async function save(change: { storeHistory?: boolean; historyRetentionDays?: number }) {
    setError(null);
    try {
      const res = (await updateSettings({ deviceId: device.id, ...change })) as { success: boolean; error?: string };
      if (!res.success) setError(res.error ?? "Could not save the setting.");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  const ageSeconds = status ? Math.max(0, Math.round((now - status.received_at) / 1000)) : null;

  return (
    <section className="card" aria-labelledby="cloud-title">
      <h2 id="cloud-title">My device · live</h2>

      <h3>Last received fix</h3>
      {status === undefined ? (
        <p className="hint">Loading...</p>
      ) : status === null ? (
        <p className="hint">No data sent yet</p>
      ) : (
        <ul className="cloud-list">
          <li>Fix: {status.fix ? "yes" : "no"}</li>
          {status.fix && status.latitude !== null && status.longitude !== null && (
            <li>
              Position: {status.latitude.toFixed(5)}, {status.longitude.toFixed(5)}
            </li>
          )}
          {status.speed_kmph !== null && <li>Speed: {status.speed_kmph} km/h</li>}
          {status.satellites !== null && <li>Satellites: {status.satellites}</li>}
          {status.firmware_version && <li>Firmware: {status.firmware_version}</li>}
          <li>Last update {ageSeconds} s ago</li>
        </ul>
      )}

      <h3>Recent crash events</h3>
      {events === undefined ? (
        <p className="hint">Loading...</p>
      ) : events.length === 0 ? (
        <p className="hint">No crash events saved.</p>
      ) : (
        <ul className="cloud-list">
          {events.map((e) => (
            <li key={e.id}>
              {e.event_type} · {e.event_status} · {formatTime(e.created_at)}
              {e.source ? ` · ${e.source}` : ""}
            </li>
          ))}
        </ul>
      )}

      <h3>History</h3>
      <div className="cloud-settings">
        <label className="toggle">
          <input
            type="checkbox"
            checked={device.store_history}
            onChange={(e) => void save({ storeHistory: e.target.checked })}
          />
          Keep location history
        </label>
        <label>
          Keep for{" "}
          <select
            value={device.history_retention_days}
            onChange={(e) => void save({ historyRetentionDays: Number(e.target.value) })}
          >
            {RETENTION_OPTIONS.map((d) => (
              <option key={d} value={d}>
                {d} {d === 1 ? "day" : "days"}
              </option>
            ))}
            {!(RETENTION_OPTIONS as readonly number[]).includes(device.history_retention_days) && (
              <option value={device.history_retention_days}>{device.history_retention_days} days</option>
            )}
          </select>
        </label>
      </div>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      <p className="hint">History is off by default and only you can see it.</p>
    </section>
  );
}
