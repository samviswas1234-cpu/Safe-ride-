import {
  MAX_LINE_LENGTH,
  type GpsNoFixMessage,
  type GpsTelemetry,
  type Telemetry,
} from "./serialProtocol";

/** Thrown internally for any field that breaks the protocol. Never escapes this module. */
class InvalidTelemetry extends Error {}

const MAX_TEXT_LENGTH = 32;

function fail(reason: string): never {
  throw new InvalidTelemetry(reason);
}

function readOptionalText(o: Record<string, unknown>, key: string): string | null {
  const value = o[key];
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_TEXT_LENGTH) {
    fail(`invalid ${key}`);
  }
  return value;
}

/** Absent or null -> null. Otherwise must be a finite number >= 0 (optionally an integer). */
function readOptionalNumber(o: Record<string, unknown>, key: string, integer = false): number | null {
  const value = o[key];
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) fail(`invalid ${key}`);
  if (integer && !Number.isInteger(value)) fail(`invalid ${key}`);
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
  const hdop = readOptionalNumber(o, "hdop");
  const age_ms = readOptionalNumber(o, "age_ms");

  if (!fix) {
    // lat, lon and speed_kmph are not expected here. Any present values are ignored.
    const noFix: GpsNoFixMessage = { type: "gps", fix: false, device, fw, satellites, hdop, age_ms };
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
    hdop,
    age_ms,
  };
}

function parseFields(o: Record<string, unknown>): Telemetry {
  const device = readOptionalText(o, "device");
  const fw = readOptionalText(o, "fw");
  const type = o.type;

  if (type === "status") {
    const status = o.status;
    if (status !== "boot" && status !== "no_gps_data") fail("invalid status");
    return { type: "status", device, fw, status };
  }
  if (type === "gps") {
    return parseGps(o, device, fw);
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
