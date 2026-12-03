import type { GpsFixMessage, GpsTelemetry, Telemetry } from "./serialProtocol";

export type ConnectionStatus = "disconnected" | "connecting" | "connected" | "error";

/** What the dashboard tells the user about GPS. */
export type FixStatus = "searching" | "fix" | "stale" | "signal_lost" | "disconnected";

export type LogLevel = "info" | "warn" | "error";

export interface LogEntry {
  id: number;
  at: number;
  level: LogLevel;
  message: string;
}

export interface DeviceInfo {
  device: string | null;
  fw: string | null;
}

export interface TelemetryState {
  connection: ConnectionStatus;
  connectionError: string | null;
  device: DeviceInfo;
  /** Latest GPS message of any kind (fix or no fix). */
  latestGps: GpsTelemetry | null;
  lastGpsAt: number | null;
  /** Latest message with a usable position. Never cleared by a no-fix message. */
  latestFix: GpsFixMessage | null;
  latestFixAt: number | null;
  lastMessageAt: number | null;
  log: LogEntry[];
  nextLogId: number;
}

/** No GPS message for this long means the data is stale. */
export const FIX_STALE_AFTER_MS = 3000;

export const LOG_CAPACITY = 50;

export type TelemetryAction =
  | { type: "connection"; status: ConnectionStatus; error?: string | null; at: number }
  | { type: "telemetry"; telemetry: Telemetry; at: number }
  | { type: "log"; level: LogLevel; message: string; at: number };

export const initialTelemetryState: TelemetryState = {
  connection: "disconnected",
  connectionError: null,
  device: { device: null, fw: null },
  latestGps: null,
  lastGpsAt: null,
  latestFix: null,
  latestFixAt: null,
  lastMessageAt: null,
  log: [],
  nextLogId: 1,
};

function appendLog(state: TelemetryState, level: LogLevel, message: string, at: number): TelemetryState {
  const entry: LogEntry = { id: state.nextLogId, at, level, message };
  return {
    ...state,
    log: [...state.log, entry].slice(-LOG_CAPACITY),
    nextLogId: state.nextLogId + 1,
  };
}

function applyTelemetry(state: TelemetryState, telemetry: Telemetry, at: number): TelemetryState {
  const device: DeviceInfo = {
    device: telemetry.device ?? state.device.device,
    fw: telemetry.fw ?? state.device.fw,
  };
  const base: TelemetryState = { ...state, device, lastMessageAt: at };

  if (telemetry.type === "status") {
    const message =
      telemetry.status === "boot"
        ? `Device booted${telemetry.fw ? ` (fw ${telemetry.fw})` : ""}`
        : "Device reports no GPS data yet";
    return appendLog(base, "info", message, at);
  }

  const hadFix = state.latestGps?.fix === true;
  // A report older than the stale window is not a current position, so it
  // must not replace a newer valid fix.
  const reportedStale = telemetry.fix && telemetry.age_ms !== null && telemetry.age_ms > FIX_STALE_AFTER_MS;
  let next: TelemetryState = { ...base, latestGps: telemetry, lastGpsAt: at };
  if (telemetry.fix && !reportedStale) {
    next = { ...next, latestFix: telemetry, latestFixAt: at };
  }

  if (hadFix !== telemetry.fix) {
    next = telemetry.fix
      ? appendLog(next, "info", "GPS fix acquired", at)
      : appendLog(next, "warn", "GPS fix lost", at);
  }
  return next;
}

export function telemetryReducer(state: TelemetryState, action: TelemetryAction): TelemetryState {
  switch (action.type) {
    case "connection": {
      if (action.status === state.connection && action.error === undefined) return state;
      const message = action.error
        ? `Serial error: ${action.error}`
        : `Serial: ${action.status}`;
      const next: TelemetryState = {
        ...state,
        connection: action.status,
        connectionError: action.error ?? null,
      };
      return appendLog(next, action.status === "error" ? "error" : "info", message, action.at);
    }
    case "telemetry":
      return applyTelemetry(state, action.telemetry, action.at);
    case "log":
      return appendLog(state, action.level, action.message, action.at);
  }
}

/**
 * Derives what to show for GPS. `now` is passed in (not read here) so the
 * function stays pure and testable.
 */
export function deriveFixStatus(state: TelemetryState, now: number): FixStatus {
  if (state.connection !== "connected") return "disconnected";

  const recent = state.lastGpsAt !== null && now - state.lastGpsAt <= FIX_STALE_AFTER_MS;
  if (!recent) return state.latestFix ? "stale" : "searching";

  if (state.latestGps === null) return "searching";
  if (state.latestGps.fix === false) return "signal_lost";
  if (state.latestFix !== state.latestGps) return "stale";
  return "fix";
}
