// Wire format for the SafeRide firmware (docs/ARCHITECTURE.md section 3.3): the UNO (1.x), the
// ESP32-CAM (SafeRide-CAM) and the archived ESP32 DevKit (2.x). The device writes one JSON object
// per line, at SERIAL_BAUD_RATE.

/** Device names seen in the "device" field. */
export const DEVICE_NAMES = ["SafeRide-UNO", "SafeRide-CAM", "SafeRide-ESP32"] as const;

export const SERIAL_BAUD_RATE = 115200;

/** Host command that cancels an active crash alert on the device. */
export const CANCEL_COMMAND = "cancel()\n";

/**
 * Host command that makes the device forget every bonded phone and drop the current BLE link
 * (firmware 2.3.0+; the phone app's "Forget device"). Allowed over BLE. The device acks first
 * ({"type":"ack","cmd":"unbond","ok":true}), then disconnects. A phone can only pair again in the
 * 120 s pairing window after the next reboot.
 */
export const UNBOND_COMMAND = "unbond()\n";

/**
 * Host command that makes the device prove it holds its upload token (firmware 2.2.0+). The
 * nonce comes from the backend (devices.linkChallenge): 8 to 64 lower-case hex characters.
 * Allowed over BLE. The reply is a ProofMessage; send its `proof` to devices.verifyLink.
 */
export function proveCommand(nonce: string): string {
  if (!/^[0-9a-f]{8,64}$/.test(nonce)) throw new RangeError("nonce must be 8 to 64 lower-case hex characters");
  return `prove(${nonce})\n`;
}

/** Longest accepted line in characters, excluding the line terminator. */
export const MAX_LINE_LENGTH = 512;

interface MessageBase {
  /** Device name, e.g. "SafeRide-UNO", "SafeRide-CAM" or "SafeRide-ESP32". Null when the firmware omits it. */
  device: string | null;
  /** Firmware version, e.g. "2.0.0". Null when the firmware omits it. */
  fw: string | null;
}

/**
 * "boot" and "no_gps_data" are the original statuses. The ESP32 firmware (2.0.0+) adds the
 * cloud uploader's: wifi_connected, wifi_lost, upload_dropped and auth_failed (these two may
 * carry an "http" field that this parser ignores), event_expired and event_queue_full.
 * Firmware 2.1.0+ adds ble_connected and ble_disconnected (a phone linked or dropped over BLE).
 * Firmware 2.2.0+ adds the prove command and its "proof" reply (see ProofMessage).
 * Firmware 2.3.0+ adds the unbond command (see UNBOND_COMMAND) and no longer echoes arguments in
 * the "unknown command" ack (only the command word, or "?").
 *
 * BLE transport (firmware 2.1.0+): the same JSON lines are also notified over the Nordic UART
 * Service, service 6E400001-B5A3-F393-E0A9-E50E24DCCA9E, RX (phone writes commands, write or
 * write-without-response) 6E400002-..., TX (device notifies lines) 6E400003-.... The device
 * advertises as "SafeRide-XXXX" (XXXX = last 2 bytes of its Bluetooth MAC, upper-case hex). A
 * line (including its LF terminator) is split into notifications of at most MTU - 3 bytes, so the phone
 * must reassemble until the LF; nothing is sent until it subscribes to TX over an encrypted link
 * (LE Secure Connections, Just Works bonding; new bonds only in the first 120 s after boot).
 * Commands written to RX use the same syntax as serial, one per LF-terminated line (max 200
 * characters). Only status, diag, config, cancel, crash, interval, forget, help, prove (2.2.0+) and unbond (2.3.0+)
 * are accepted; anything else gets {"type":"ack","ok":false,"error":"not allowed over bluetooth"}.
 */
export const STATUS_VALUES = [
  "boot",
  "no_gps_data",
  "wifi_connected",
  "wifi_lost",
  "upload_dropped",
  "auth_failed",
  "event_expired",
  "event_queue_full",
  "ble_connected",
  "ble_disconnected",
  // ESP32-CAM (SafeRide-CAM): recorder, UNO link and clip upload.
  "sd_ok",
  "sd_missing",
  "sd_full",
  "sd_write_error",
  "cam_ok",
  "cam_error",
  "rec_segment",
  "uno_link_ok",
  "uno_link_lost",
  "clip_waiting",
  "clip_uploading",
  "clip_saved",
  "clip_failed",
  "clip_expired",
  "wifi_no_ssid",
] as const;
export type StatusValue = (typeof STATUS_VALUES)[number];

export interface StatusMessage extends MessageBase {
  type: "status";
  status: StatusValue;
}

/** GPS sentence carrying a position. Unavailable numbers are null. */
export interface GpsFixMessage extends MessageBase {
  type: "gps";
  fix: true;
  lat: number;
  lon: number;
  speed_kmph: number | null;
  satellites: number | null;
  /** Satellites in view (firmware 1.2.0+). Null on older firmware. */
  sats_view: number | null;
  hdop: number | null;
  age_ms: number | null;
  /** True when the firmware says this reading is simulated, not from the GPS module. */
  sim: boolean;
  /** GPS time "YYYY-MM-DDTHH:MM:SSZ" (UNO firmware 1.3.0+); null when unknown or stale. */
  utc: string | null;
}

/** GPS sentence without a position. lat, lon and speed_kmph are absent. */
export interface GpsNoFixMessage extends MessageBase {
  type: "gps";
  fix: false;
  satellites: number | null;
  sats_view: number | null;
  hdop: number | null;
  age_ms: number | null;
  sim: boolean;
  utc: string | null;
}

export type GpsTelemetry = GpsFixMessage | GpsNoFixMessage;

/** "request" is the reply to a host status() command (firmware 1.2.0+). */
export type DiagEvent = "boot" | "periodic" | "oled_lost" | "oled_recovered" | "request";

/** Diagnostics from firmware 1.1.0+. Not a reading: never forwarded to the backend. */
export interface DiagMessage extends MessageBase {
  type: "diag";
  event: DiagEvent;
  oled: "ok" | "missing";
  /** Bytes received from the GPS since boot. */
  gps_chars: number;
  /** NMEA sentences with a valid checksum. */
  gps_ok: number;
  /** NMEA sentences that failed the checksum. */
  gps_bad: number;
  uptime_s: number;
  free_ram: number;
  /** Wire.endTransmission() code (2..5) when the OLED is missing; otherwise null. */
  i2c_err: number | null;
  /** Impact sensor state (firmware 1.2.0+). Null on older firmware. */
  imu: "ok" | "none" | null;
  /** Wi-Fi state (ESP32 firmware 2.0.0+). Null on older firmware. */
  wifi: "off" | "connecting" | "connected" | null;
  /** Signal strength in dBm (negative) while connected; null otherwise. */
  rssi: number | null;
  /** Cloud uploader state (2.0.0+). Null on older firmware. */
  cloud: "off" | "ready" | "auth_failed" | "error" | null;
  /** Successful / failed upload attempts since boot (2.0.0+). */
  uploads_ok: number | null;
  uploads_failed: number | null;
  /** HTTP status of the last upload that got a reply; null if none yet. */
  last_http: number | null;
}

/**
 * Diagnostics from the ESP32-CAM (SafeRide-CAM). The text fields are short words from the firmware
 * (cam "ok"/"error", sd "ok"/"missing"/"full"/"write_error", rec "on"/"off", wifi, cloud, ble
 * "off"/"advertising"/"connected"); the parser only checks they are short non-empty text.
 * Not a reading: never forwarded to the backend. Absent fields are null.
 */
export interface CamDiagMessage extends MessageBase {
  type: "diag";
  event: DiagEvent;
  cam: string | null;
  sd: string | null;
  sd_free_mb: number | null;
  events_mb: number | null;
  rec: string | null;
  uno_link: boolean | null;
  heap_int: number | null;
  psram_free: number | null;
  wifi: string | null;
  rssi: number | null;
  cloud: string | null;
  ble: string | null;
  uploads_ok: number | null;
  uploads_failed: number | null;
  last_http: number | null;
  uptime_s: number | null;
}

export type CrashSource = "gps_decel" | "impact" | "simulated";

/** The device detected (or simulated) a possible crash. */
export interface CrashEventMessage extends MessageBase {
  type: "event";
  event: "crash";
  /** Per-boot counter, 0..65535. Pairs a crash with its crash_cancelled. */
  id: number;
  source: CrashSource;
  speed_before: number | null;
  speed_after: number | null;
  peak_g: number | null;
  lat: number | null;
  lon: number | null;
  /** Age of the last valid fix when the crash fired, in ms (UNO 1.3.0+). Null if no fix ever. */
  fix_age_ms: number | null;
  /** GPS time of the event (UNO 1.3.0+); null when unknown or stale. */
  utc: string | null;
  /** Boot counter 0..65535 (UNO 1.3.0+). With id it identifies a crash across restarts. */
  boot: number | null;
}

/** The rider (or a host command) cancelled the crash with this id. */
export interface CrashCancelledMessage extends MessageBase {
  type: "event";
  event: "crash_cancelled";
  id: number;
  boot: number | null;
}

export type EventMessage = CrashEventMessage | CrashCancelledMessage;

/** Reply to a host command. */
export interface AckMessage extends MessageBase {
  type: "ack";
  cmd: string;
  ok: boolean;
  error: string | null;
  info: string | null;
}

/**
 * Reply to the config command (ESP32 firmware 2.0.0+): the saved cloud settings. The Wi-Fi
 * password and the upload token are never sent; only whether they are set.
 */
export interface ConfigMessage extends MessageBase {
  type: "config";
  ssid: string;
  url: string;
  /** Cloud telemetry interval in seconds (10..3600, default 30). */
  interval: number;
  cloud: "on" | "off";
  token_set: boolean;
  pass_set: boolean;
}

/**
 * Reply to prove(<nonce>) (firmware 2.2.0+), after its ack: HMAC-SHA256 of the nonce, keyed with
 * the hex SHA-256 of the device's upload token, as 64 lower-case hex characters. It cannot be
 * turned back into the token. The phone app passes it to devices.verifyLink on the backend, which
 * is how it knows this Bluetooth device is the physical device of an account's device record.
 */
export interface ProofMessage extends MessageBase {
  type: "proof";
  proof: string;
}

export type Telemetry =
  | StatusMessage
  | GpsTelemetry
  | DiagMessage
  | CamDiagMessage
  | EventMessage
  | AckMessage
  | ConfigMessage
  | ProofMessage;

/**
 * Splits a stream of decoded text into complete lines.
 *
 * - Feed chunks with push(); chunks may end mid-line.
 * - Lines end at "\n"; a trailing "\r" is removed.
 * - A line longer than maxLength is discarded in full, and everything up to
 *   the next "\n" is ignored, so a runaway line cannot grow memory.
 */
export class LineSplitter {
  private readonly maxLength: number;
  private pending = "";
  private overflowed = false;

  constructor(maxLength: number = MAX_LINE_LENGTH) {
    this.maxLength = maxLength;
  }

  /** Feed a decoded chunk. Returns every line completed by this chunk. */
  push(chunk: string): string[] {
    const lines: string[] = [];
    let rest = chunk;
    let nl = rest.indexOf("\n");
    while (nl !== -1) {
      this.append(rest.slice(0, nl));
      const line = this.takeLine();
      if (line !== null) lines.push(line);
      rest = rest.slice(nl + 1);
      nl = rest.indexOf("\n");
    }
    this.append(rest);
    return lines;
  }

  /** Drop any partial line, e.g. after a disconnect. */
  reset(): void {
    this.pending = "";
    this.overflowed = false;
  }

  private append(part: string): void {
    if (this.overflowed) return;
    // +1 allows for a trailing "\r" that takeLine() strips.
    if (this.pending.length + part.length > this.maxLength + 1) {
      this.pending = "";
      this.overflowed = true;
      return;
    }
    this.pending += part;
  }

  private takeLine(): string | null {
    const wasOverflowed = this.overflowed;
    let line = this.pending;
    this.pending = "";
    this.overflowed = false;
    if (wasOverflowed) return null;
    if (line.endsWith("\r")) line = line.slice(0, -1);
    return line.length > this.maxLength ? null : line;
  }
}
