// Pure input validation, ported from the Supabase edge functions (claim-device,
// ingest-telemetry, report-event). Same rules, order and error strings.

export const MAX_FIX_AGE_MS = 2000;
export const MAX_EVENT_ID = 65535;
const MAX_SPEED_KMPH = 500;
const MAX_PEAK_G = 200;
const SOURCES = ["gps_decel", "impact", "simulated"] as const;
export type EventSource = (typeof SOURCES)[number];

/** Thrown by the parsers for bad input; the message is shown to the caller. */
export class Invalid extends Error {}

/**
 * Normalise a pairing code: trim and lowercase. Returns null unless the result is
 * 32 hex characters (non-strings are never valid).
 */
export function normalizePairingCode(code: unknown): string | null {
  const c = (typeof code === "string" ? code : "").trim().toLowerCase();
  return /^[a-f0-9]{32}$/.test(c) ? c : null;
}

// null/absent -> null; otherwise a finite number >= 0 (optionally an integer).
function optNum(t: Record<string, unknown>, key: string, integer = false): number | null {
  const v = t[key];
  if (v === undefined || v === null) return null;
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || (integer && !Number.isInteger(v))) {
    throw new Invalid(`Invalid ${key}.`);
  }
  return v;
}

export type ParsedTelemetry = {
  fix: boolean;
  latitude: number | null;
  longitude: number | null;
  speedKmph: number | null;
  satellites: number | null;
  hdop: number | null;
  fixAgeMs: number | null;
  fw: string | null;
};

/** Validate a firmware "gps" line. Throws Invalid. Stale fixes are downgraded to fix=false. */
export function parseTelemetry(t: unknown): ParsedTelemetry {
  if (!t || typeof t !== "object" || Array.isArray(t)) throw new Invalid("telemetry must be an object.");
  const o = t as Record<string, unknown>;
  if (o.type !== "gps") throw new Invalid('Only telemetry of type "gps" is accepted.');
  // Simulated readings must never look like real positions in the account's data.
  if (o.sim !== undefined && typeof o.sim !== "boolean") throw new Invalid("Invalid sim.");
  if (o.sim === true) throw new Invalid("Simulated readings are not stored.");
  if (typeof o.fix !== "boolean") throw new Invalid("fix must be true or false.");
  if (o.fw !== undefined && o.fw !== null && (typeof o.fw !== "string" || o.fw.length > 32)) {
    throw new Invalid("Invalid fw.");
  }
  const satellites = optNum(o, "satellites", true);
  // Satellites in view (firmware 1.2.0+). Validated, but there is no field for it yet.
  optNum(o, "sats_view", true);
  const hdop = optNum(o, "hdop");
  const age = optNum(o, "age_ms");
  const speed = optNum(o, "speed_kmph");
  let lat: number | null = null;
  let lon: number | null = null;
  if (o.fix) {
    if (typeof o.lat !== "number" || !Number.isFinite(o.lat) || o.lat < -90 || o.lat > 90) throw new Invalid("Invalid lat.");
    if (typeof o.lon !== "number" || !Number.isFinite(o.lon) || o.lon < -180 || o.lon > 180) throw new Invalid("Invalid lon.");
    lat = o.lat;
    lon = o.lon;
  }
  // Never present stale coordinates as current.
  const fix = o.fix && !(age !== null && age > MAX_FIX_AGE_MS);
  return {
    fix,
    latitude: fix ? lat : null,
    longitude: fix ? lon : null,
    speedKmph: fix ? speed : null,
    satellites,
    hdop,
    fixAgeMs: age === null ? null : Math.round(age),
    fw: typeof o.fw === "string" && o.fw ? o.fw : null,
  };
}

// null/absent -> null; otherwise a finite number in 0..max.
function optBounded(o: Record<string, unknown>, key: string, max: number): number | null {
  const v = o[key];
  if (v === undefined || v === null) return null;
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > max) throw new Invalid(`Invalid ${key}.`);
  return v;
}

function coordinate(o: Record<string, unknown>, key: string, limit: number): number | null {
  const v = o[key];
  if (v === undefined || v === null) return null;
  if (typeof v !== "number" || !Number.isFinite(v) || Math.abs(v) > limit) throw new Invalid(`Invalid ${key}.`);
  return v;
}

export type ParsedEvent =
  | {
    kind: "crash";
    id: number;
    source: EventSource;
    speedBefore: number | null;
    speedAfter: number | null;
    peakG: number | null;
    latitude: number | null;
    longitude: number | null;
  }
  | { kind: "crash_cancelled"; id: number };

/** Validate a firmware "event" line (crash or crash_cancelled). Throws Invalid. */
export function parseEvent(e: unknown): ParsedEvent {
  if (!e || typeof e !== "object" || Array.isArray(e)) throw new Invalid("event must be an object.");
  const o = e as Record<string, unknown>;
  if (o.type !== "event") throw new Invalid('Only events of type "event" are accepted.');
  if (typeof o.id !== "number" || !Number.isInteger(o.id) || o.id < 0 || o.id > MAX_EVENT_ID) {
    throw new Invalid("id must be an integer from 0 to 65535.");
  }
  if (o.event === "crash_cancelled") return { kind: "crash_cancelled", id: o.id };
  if (o.event !== "crash") throw new Invalid('event must be "crash" or "crash_cancelled".');

  const source = SOURCES.find((s) => s === o.source);
  if (!source) throw new Invalid("Invalid source.");
  const lat = coordinate(o, "lat", 90);
  const lon = coordinate(o, "lon", 180);
  if ((lat === null) !== (lon === null)) throw new Invalid("lat and lon must be given together.");
  return {
    kind: "crash",
    id: o.id,
    source,
    speedBefore: optBounded(o, "speed_before", MAX_SPEED_KMPH),
    speedAfter: optBounded(o, "speed_after", MAX_SPEED_KMPH),
    peakG: optBounded(o, "peak_g", MAX_PEAK_G),
    latitude: lat,
    longitude: lon,
  };
}
