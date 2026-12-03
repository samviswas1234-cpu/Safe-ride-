import { crashAlertFromEvent, crashLogMessage, type CrashAlert } from "./crashAlert";
import type {
  AckMessage,
  DiagMessage,
  EventMessage,
  GpsFixMessage,
  GpsTelemetry,
  Telemetry,
} from "./serialProtocol";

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
  /** Latest diag message from the firmware (1.1.0+), used to see whether GPS counters grow. */
  latestDiag: DiagMessage | null;
  /** The crash being shown, until the device reports crash_cancelled. */
  crashAlert: CrashAlert | null;
  /** Newest accepted event line. A new object each time, so effects can react to it. */
  lastEvent: { event: EventMessage; at: number } | null;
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
  latestDiag: null,
  crashAlert: null,
  lastEvent: null,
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

const I2C_ERRORS: Record<number, string> = {
  2: "address not acknowledged",
  3: "data not acknowledged",
  4: "other bus error",
  5: "timeout, bus stuck",
};

function describeI2c(code: number | null): string {
  if (code === null) return "";
  return ` (I2C error ${code}: ${I2C_ERRORS[code] ?? "unknown"})`;
}

/** "7 / 9" (used / in view). Missing parts show as "n/a"; both missing is just "n/a". */
export function formatSatellites(used: number | null, inView: number | null): string {
  if (used === null && inView === null) return "n/a";
  if (inView === null) return String(used);
  return `${used ?? "n/a"} / ${inView}`;
}

/**
 * What the GPS card says about the fix. While there is no fix and the device
 * reports satellites in view, show that progress instead of a bare "searching".
 */
export function fixStatusLabel(status: FixStatus, satsInView: number | null): string {
  if ((status === "searching" || status === "signal_lost") && satsInView !== null) {
    return `Searching — ${satsInView} ${satsInView === 1 ? "satellite" : "satellites"} in view`;
  }
  switch (status) {
    case "searching":
      return "Searching for GPS fix";
    case "fix":
      return "Fix acquired";
    case "stale":
      return "Data is stale. No recent GPS message.";
    case "signal_lost":
      return "Signal lost (device reports no fix)";
    case "disconnected":
      return "Device disconnected. Not live.";
  }
}

/** Turns a diag message into zero or more readable log entries. */
function diagLog(prev: DiagMessage | null, d: DiagMessage): { level: LogLevel; message: string }[] {
  const out: { level: LogLevel; message: string }[] = [];
  if (d.event === "request") {
    // Reply to status(). Counters are not compared: it arrives out of step with periodic lines.
    const imu = d.imu === null ? "" : `, impact sensor ${d.imu === "ok" ? "ok" : "not found"}`;
    return [
      {
        level: "info",
        message: `Device status: uptime ${d.uptime_s} s, OLED ${d.oled}${imu}, GPS chars ${d.gps_chars}`,
      },
    ];
  }
  if (d.event === "oled_lost") {
    out.push({ level: "warn", message: `OLED lost${describeI2c(d.i2c_err)}` });
  } else if (d.event === "oled_recovered") {
    out.push({ level: "info", message: "OLED recovered" });
  } else if (d.event === "boot" && d.oled === "missing") {
    out.push({ level: "warn", message: `OLED not detected at boot${describeI2c(d.i2c_err)}` });
  }

  if (d.event === "boot" && d.imu === "none") {
    out.push({
      level: "warn",
      message: "Impact sensor not found: crashes are detected from GPS speed only",
    });
  }

  // GPS link health. Boot and periodic lines carry the counters.
  if (d.event === "periodic") {
    if (d.gps_chars === 0) {
      out.push({ level: "warn", message: "GPS: 0 chars received (check GPS TX to D2 and GPS power)" });
    } else if (prev && d.gps_chars === prev.gps_chars) {
      out.push({ level: "warn", message: "GPS sends nothing: check GPS TX to D2 and GPS power" });
    } else if (prev && d.gps_bad > prev.gps_bad && d.gps_ok === prev.gps_ok) {
      out.push({ level: "warn", message: "GPS data garbled: check baud (9600) and wiring" });
    } else if (d.gps_ok === 0 && d.gps_bad > 0) {
      out.push({ level: "warn", message: "GPS data garbled: check baud (9600) and wiring" });
    }
  }
  return out;
}

function applyAck(state: TelemetryState, ack: AckMessage, at: number): TelemetryState {
  if (ack.ok) {
    return appendLog(state, "info", `Device: ${ack.cmd} ok${ack.info ? ` (${ack.info})` : ""}`, at);
  }
  return appendLog(state, "warn", `Device: ${ack.cmd} failed${ack.error ? `: ${ack.error}` : ""}`, at);
}

function applyEvent(state: TelemetryState, event: EventMessage, at: number): TelemetryState {
  if (event.event === "crash") {
    // The device may repeat a line. The same id while its alert is up changes nothing.
    if (state.crashAlert !== null && state.crashAlert.id === event.id) return state;
    const alert = crashAlertFromEvent(event, at);
    const next: TelemetryState = { ...state, crashAlert: alert, lastEvent: { event, at } };
    return appendLog(next, alert.simulated ? "warn" : "error", crashLogMessage(alert), at);
  }

  // crash_cancelled clears only the alert it names. Another crash stays up.
  const matches = state.crashAlert !== null && state.crashAlert.id === event.id;
  const next: TelemetryState = {
    ...state,
    crashAlert: matches ? null : state.crashAlert,
    lastEvent: { event, at },
  };
  return appendLog(next, "info", `Crash alert cancelled (id ${event.id})`, at);
}

function applyTelemetry(state: TelemetryState, telemetry: Telemetry, at: number): TelemetryState {
  const device: DeviceInfo = {
    device: telemetry.device ?? state.device.device,
    fw: telemetry.fw ?? state.device.fw,
  };
  const base: TelemetryState = { ...state, device, lastMessageAt: at };

  if (telemetry.type === "diag") {
    // A status() reply must not replace the baseline the periodic lines are compared with.
    const replaced = telemetry.event === "request" ? state.latestDiag : telemetry;
    let next: TelemetryState = { ...base, latestDiag: replaced };
    for (const entry of diagLog(state.latestDiag, telemetry)) {
      next = appendLog(next, entry.level, entry.message, at);
    }
    return next;
  }

  if (telemetry.type === "ack") return applyAck(base, telemetry, at);
  if (telemetry.type === "event") return applyEvent(base, telemetry, at);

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
