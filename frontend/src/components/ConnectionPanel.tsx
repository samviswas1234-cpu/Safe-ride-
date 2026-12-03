import type { ConnectionStatus } from "../lib/telemetryStore";

const STATUS_LABEL: Record<ConnectionStatus, string> = {
  disconnected: "Disconnected",
  connecting: "Connecting...",
  connected: "Connected to Arduino",
  error: "Error",
};

interface Props {
  supported: boolean;
  status: ConnectionStatus;
  error: string | null;
  onConnect: () => void;
  onDisconnect: () => void;
}

export function ConnectionPanel({ supported, status, error, onConnect, onDisconnect }: Props) {
  const connected = status === "connected";
  const connecting = status === "connecting";

  return (
    <section className="card" aria-labelledby="connection-title">
      <h2 id="connection-title">Connection</h2>
      <p>
        Status: <strong>{STATUS_LABEL[status]}</strong>
      </p>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      {connected ? (
        <button type="button" onClick={onDisconnect}>
          Disconnect
        </button>
      ) : (
        <button type="button" onClick={onConnect} disabled={!supported || connecting}>
          Connect Arduino
        </button>
      )}
      {/* TODO: show the selected port's USB IDs once useSerialConnection exposes getInfo(). */}
      <p className="hint">Baud rate 115200. Choose the Arduino port in the browser prompt.</p>
    </section>
  );
}
