import {
  MAX_LINE_LENGTH,
  STATUS_VALUES,
  type AckMessage,
  type CamDiagMessage,
  type ConfigMessage,
  type CrashSource,
  type DiagEvent,
  type DiagMessage,
  type EventMessage,
  type GpsNoFixMessage,
  type GpsTelemetry,
  type ProofMessage,
  type Telemetry,
} from "./serialProtocol.ts";

/** Thrown internally for any field that breaks the protocol. Never escapes this module. */
class InvalidTelemetry extends Error {}

const MAX_TEXT_LENGTH = 32;
/** Ack error/info text from the device. Lines are capped at MAX_LINE_LENGTH anyway. */
const MAX_ACK_TEXT_LENGTH = 200;
/** Satellites in view: GPS+GLONASS+others never approach this. */
const MAX_SATS_VIEW = 99;
/** Crash speeds are km/h. Anything above this is a corrupt reading. */
const MAX_SPEED_KMPH = 500;
/** Peak acceleration in g. Anything above this is a corrupt reading. */
const MAX_PEAK_G = 200;
const MAX_EVENT_ID = 65535;
/** Boot counter is a uint16 in the UNO's EEPROM. */
const MAX_BOOT = 65535;
/** fix_age_ms is clamped to the int32 range by the firmware. */
const MAX_FIX_AGE_MS = 2 ** 31;
const UTC_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

function fail(reason: string): never {
  throw new InvalidTelemetry(reason);
}

function readOptionalText(
  o: Record<string, unknown>,
  key: string,
  maxLength: number = MAX_TEXT_LENGTH,
): string | null {
  const value = o[key];
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || value.length === 0 || value.length > maxLength) {
    fail(`invalid ${key}`);
  }
  return value;
}

/** Absent or null -> null. Otherwise must be a finite number >= 0 (optionally an integer). */
function readOptionalNumber(
  o: Record<string, unknown>,
  key: string,
  integer = false,
  max = Infinity,
): number | null {
  const value = o[key];
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > max) {
    fail(`invalid ${key}`);
  }
  if (integer && !Number.isInteger(value)) fail(`invalid ${key}`);
  return value;
}

/** Absent or null -> null. Otherwise must be a finite number in [min, max] (optionally an integer). */
function readOptionalRange(o: Record<string, unknown>, key: string, min: number, max: number, integer = true): number | null {
  const value = o[key];
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) fail(`invalid ${key}`);
  if (integer && !Number.isInteger(value)) fail(`invalid ${key}`);
  return value;
}

/** Absent or null -> null. Otherwise must be one of the allowed strings. */
function readOptionalEnum<T extends string>(o: Record<string, unknown>, key: string, allowed: readonly T[]): T | null {
  const value = o[key];
  if (value === undefined || value === null) return null;
  const found = allowed.find((a) => a === value);
  if (found === undefined) fail(`invalid ${key}`);
  return found;
}

/** Absent -> false. Otherwise must be a boolean. */
function readOptionalBoolean(o: Record<string, unknown>, key: string): boolean {
  const value = o[key];
  if (value === undefined) return false;
  if (typeof value !== "boolean") fail(`invalid ${key}`);
  return value;
}

/**
 * Absent or null -> null. Otherwise "YYYY-MM-DDTHH:MM:SSZ"; a well-formed but impossible date
 * ("2000-00-00T00:00:00Z" from a GPS that has no date yet) is read as null, never refused.
 */
function readOptionalUtc(o: Record<string, unknown>): string | null {
  const value = o.utc;
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || !UTC_PATTERN.test(value)) fail("invalid utc");
  const t = Date.parse(value);
  if (Number.isNaN(t) || new Date(t).toISOString().slice(0, 19) + "Z" !== value) return null;
  return value;
}

/** Absent or null -> null. Otherwise an integer 0..65535: the UNO boot counter. */
function readOptionalBoot(o: Record<string, unknown>): number | null {
  return readOptionalRange(o, "boot", 0, MAX_BOOT);
}

/** Required integer 0..65535: the crash event id. */
function readEventId(o: Record<string, unknown>): number {
  const value = o.id;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > MAX_EVENT_ID) {
    fail("invalid id");
  }
  return value;
}

/** Required finite number with |value| <= limit. */
function readCoordinate(o: Record<string, unknown>, key: string, limit: number): number {
  const value = o[key];
  if (typeof value !== "number" || !Number.isFinite(value) || Math.abs(value) > limit) {
    fail(`invalid ${key}`);
  }
  return value;
}

function parseGps(o: Record<string, unknown>, device: string | null, fw: string | null): GpsTelemetry {
  const fix = o.fix;
  if (typeof fix !== "boolean") fail("fix must be true or false");

  const satellites = readOptionalNumber(o, "satellites", true);
  // Absent on firmware older than 1.2.0.
  const sats_view = readOptionalNumber(o, "sats_view", true, MAX_SATS_VIEW);
  const hdop = readOptionalNumber(o, "hdop");
  const age_ms = readOptionalNumber(o, "age_ms");
  const sim = readOptionalBoolean(o, "sim");
  // Absent on firmware older than 1.3.0.
  const utc = readOptionalUtc(o);

  if (!fix) {
    // lat, lon and speed_kmph are not expected here. Any present values are ignored.
    const noFix: GpsNoFixMessage = {
      type: "gps",
      fix: false,
      device,
      fw,
      satellites,
      sats_view,
      hdop,
      age_ms,
      sim,
      utc,
    };
    return noFix;
  }

  return {
    type: "gps",
    fix: true,
    device,
    fw,
    lat: readCoordinate(o, "lat", 90),
    lon: readCoordinate(o, "lon", 180),
    speed_kmph: readOptionalNumber(o, "speed_kmph"),
    satellites,
    sats_view,
    hdop,
    age_ms,
    sim,
    utc,
  };
}

const DIAG_EVENTS: readonly DiagEvent[] = ["boot", "periodic", "oled_lost", "oled_recovered", "request"];
const CRASH_SOURCES: readonly CrashSource[] = ["gps_decel", "impact", "simulated"];

/** Required non-negative integer. free_ram may legitimately be small but never negative. */
function readRequiredInteger(o: Record<string, unknown>, key: string): number {
  const value = o[key];
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) fail(`invalid ${key}`);
  return value;
}

/** Absent or null -> null. Otherwise a boolean. */
function readOptionalBool(o: Record<string, unknown>, key: string): boolean | null {
  const value = o[key];
  if (value === undefined || value === null) return null;
  if (typeof value !== "boolean") fail(`invalid ${key}`);
  return value;
}

/** ESP32-CAM diag: no OLED/GPS counters, the recorder and link fields instead. */
function parseCamDiag(o: Record<string, unknown>, device: string | null, fw: string | null): CamDiagMessage {
  const event = DIAG_EVENTS.find((e) => e === o.event);
  if (event === undefined) fail("invalid event");
  return {
    type: "diag",
    device,
    fw,
    event,
    cam: readOptionalText(o, "cam"),
    sd: readOptionalText(o, "sd"),
    sd_free_mb: readOptionalNumber(o, "sd_free_mb", true),
    events_mb: readOptionalNumber(o, "events_mb", true),
    rec: readOptionalText(o, "rec"),
    uno_link: readOptionalBool(o, "uno_link"),
    heap_int: readOptionalNumber(o, "heap_int", true),
    psram_free: readOptionalNumber(o, "psram_free", true),
    wifi: readOptionalText(o, "wifi"),
    rssi: readOptionalRange(o, "rssi", -127, 0),
    cloud: readOptionalText(o, "cloud"),
    ble: readOptionalText(o, "ble"),
    uploads_ok: readOptionalNumber(o, "uploads_ok", true),
    uploads_failed: readOptionalNumber(o, "uploads_failed", true),
    last_http: readOptionalRange(o, "last_http", 100, 599),
    uptime_s: readOptionalNumber(o, "uptime_s", true),
  };
}

function parseDiag(o: Record<string, unknown>, device: string | null, fw: string | null): DiagMessage | CamDiagMessage {
  // The CAM has no "oled" field; it is told apart by its device name or its "cam" field.
  if (device === "SafeRide-CAM" || (o.oled === undefined && o.cam !== undefined)) {
    return parseCamDiag(o, device, fw);
  }
  const event = DIAG_EVENTS.find((e) => e === o.event);
  if (event === undefined) fail("invalid event");
  const oled = o.oled;
  if (oled !== "ok" && oled !== "missing") fail("invalid oled");

  let i2c_err: number | null = null;
  if (o.i2c_err !== undefined && o.i2c_err !== null) {
    const code = o.i2c_err;
    if (typeof code !== "number" || !Number.isInteger(code) || code < 0 || code > 5) fail("invalid i2c_err");
    i2c_err = code;
  }

  // Optional: firmware before 1.2.0 has no IMU field.
  let imu: DiagMessage["imu"] = null;
  if (o.imu !== undefined && o.imu !== null) {
    if (o.imu !== "ok" && o.imu !== "none") fail("invalid imu");
    imu = o.imu;
  }

  return {
    type: "diag",
    device,
    fw,
    event,
    oled,
    gps_chars: readRequiredInteger(o, "gps_chars"),
    gps_ok: readRequiredInteger(o, "gps_ok"),
    gps_bad: readRequiredInteger(o, "gps_bad"),
    uptime_s: readRequiredInteger(o, "uptime_s"),
    free_ram: readRequiredInteger(o, "free_ram"),
    i2c_err,
    imu,
    // Optional: firmware before 2.0.0 has no Wi-Fi/cloud fields.
    wifi: readOptionalEnum(o, "wifi", ["off", "connecting", "connected"] as const),
    rssi: readOptionalRange(o, "rssi", -127, 0),
    cloud: readOptionalEnum(o, "cloud", ["off", "ready", "auth_failed", "error"] as const),
    uploads_ok: readOptionalNumber(o, "uploads_ok", true),
    uploads_failed: readOptionalNumber(o, "uploads_failed", true),
    last_http: readOptionalRange(o, "last_http", 100, 599),
  };
}

/** Required string of at most maxLength characters; may be empty (nothing configured yet). */
function readConfigText(o: Record<string, unknown>, key: string, maxLength: number): string {
  const value = o[key];
  if (typeof value !== "string" || value.length > maxLength) fail(`invalid ${key}`);
  return value;
}

function readRequiredBoolean(o: Record<string, unknown>, key: string): boolean {
  const value = o[key];
  if (typeof value !== "boolean") fail(`invalid ${key}`);
  return value;
}

function parseConfig(o: Record<string, unknown>, device: string | null, fw: string | null): ConfigMessage {
  const interval = o.interval;
  if (typeof interval !== "number" || !Number.isInteger(interval) || interval < 5 || interval > 3600) {
    fail("invalid interval");
  }
  const cloud = o.cloud;
  if (cloud !== "on" && cloud !== "off") fail("invalid cloud");
  return {
    type: "config",
    device,
    fw,
    ssid: readConfigText(o, "ssid", 32),
    url: readConfigText(o, "url", 95),
    interval,
    cloud,
    token_set: readRequiredBoolean(o, "token_set"),
    pass_set: readRequiredBoolean(o, "pass_set"),
  };
}

function parseProof(o: Record<string, unknown>, device: string | null, fw: string | null): ProofMessage {
  const proof = o.proof;
  if (typeof proof !== "string" || !/^[0-9a-f]{64}$/.test(proof)) fail("invalid proof");
  return { type: "proof", device, fw, proof };
}

function parseEvent(o: Record<string, unknown>, device: string | null, fw: string | null): EventMessage {
  if (o.event === "crash_cancelled") {
    return { type: "event", event: "crash_cancelled", device, fw, id: readEventId(o), boot: readOptionalBoot(o) };
  }
  if (o.event !== "crash") return fail("invalid event");

  const id = readEventId(o);
  const source = CRASH_SOURCES.find((s) => s === o.source);
  if (source === undefined) fail("invalid source");

  // A position is both coordinates or neither; half a position is corrupt.
  const hasLat = o.lat !== undefined && o.lat !== null;
  const hasLon = o.lon !== undefined && o.lon !== null;
  if (hasLat !== hasLon) fail("lat and lon must be given together");

  return {
    type: "event",
    event: "crash",
    device,
    fw,
    id,
    source,
    speed_before: readOptionalNumber(o, "speed_before", false, MAX_SPEED_KMPH),
    speed_after: readOptionalNumber(o, "speed_after", false, MAX_SPEED_KMPH),
    peak_g: readOptionalNumber(o, "peak_g", false, MAX_PEAK_G),
    lat: hasLat ? readCoordinate(o, "lat", 90) : null,
    lon: hasLon ? readCoordinate(o, "lon", 180) : null,
    // Absent on firmware older than 1.3.0.
    fix_age_ms: readOptionalRange(o, "fix_age_ms", 0, MAX_FIX_AGE_MS),
    utc: readOptionalUtc(o),
    boot: readOptionalBoot(o),
  };
}

function parseAck(o: Record<string, unknown>, device: string | null, fw: string | null): AckMessage {
  const cmd = o.cmd;
  if (typeof cmd !== "string" || cmd.length === 0 || cmd.length > MAX_TEXT_LENGTH) fail("invalid cmd");
  if (typeof o.ok !== "boolean") fail("invalid ok");
  return {
    type: "ack",
    device,
    fw,
    cmd,
    ok: o.ok,
    error: readOptionalText(o, "error", MAX_ACK_TEXT_LENGTH),
    info: readOptionalText(o, "info", MAX_ACK_TEXT_LENGTH),
  };
}

function parseFields(o: Record<string, unknown>): Telemetry {
  const device = readOptionalText(o, "device");
  const fw = readOptionalText(o, "fw");
  const type = o.type;

  if (type === "status") {
    const status = o.status;
    const known = STATUS_VALUES.find((v) => v === status);
    if (known === undefined) fail("invalid status");
    return { type: "status", device, fw, status: known };
  }
  if (type === "gps") {
    return parseGps(o, device, fw);
  }
  if (type === "diag") {
    return parseDiag(o, device, fw);
  }
  if (type === "event") {
    return parseEvent(o, device, fw);
  }
  if (type === "ack") {
    return parseAck(o, device, fw);
  }
  if (type === "config") {
    return parseConfig(o, device, fw);
  }
  if (type === "proof") {
    return parseProof(o, device, fw);
  }
  return fail("unknown message type");
}

function parseJsonObject(line: string): Record<string, unknown> | null {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

/**
 * Parses one line from the device. Returns null for anything that is not a
 * valid SafeRide message: malformed JSON, unrelated serial text, unknown
 * types, or out-of-range values. Callers should ignore null results.
 */
export function parseTelemetryLine(line: string): Telemetry | null {
  const trimmed = line.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_LINE_LENGTH) return null;

  const o = parseJsonObject(trimmed);
  if (o === null) return null;

  try {
    return parseFields(o);
  } catch (err) {
    if (err instanceof InvalidTelemetry) return null;
    throw err;
  }
}
