import type { LogEntry } from "../lib/telemetryStore";

interface Props {
  /** Oldest first, as stored. Shown newest first. */
  entries: LogEntry[];
}

export function EventLog({ entries }: Props) {
  const newestFirst = [...entries].reverse();

  return (
    <section className="card" aria-labelledby="log-title">
      <h2 id="log-title">Event log</h2>
      {newestFirst.length === 0 ? (
        <p className="hint">No events yet.</p>
      ) : (
        <ol className="log" aria-live="polite">
          {newestFirst.map((entry) => (
            <li key={entry.id} className={`log-${entry.level}`}>
              <time dateTime={new Date(entry.at).toISOString()}>
                {new Date(entry.at).toLocaleTimeString()}
              </time>{" "}
              {entry.message}
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
