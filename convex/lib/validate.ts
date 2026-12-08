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
    /** Boot counter of the device (UNO 1.3.0+); with `id` it names one crash uniquely. */
    boot: number | null;
    /** How old the position was when the crash happened (ms). */
    fixAgeMs: number | null;
    /** When the crash happened, from GPS time (ms since the epoch). */
    deviceTime: number | null;
  }
  | { kind: "crash_cancelled"; id: number; boot: number | null };

/** A position age above this is not plausible (30 days). */
export const MAX_FIX_AGE_FOR_EVENT_MS = 30 * 24 * 3600_000;
/** GPS time is accepted only this far in the past ... */
export const DEVICE_TIME_MAX_PAST_MS = 30 * 24 * 3600_000;
/** ... and this far in the future (clock skew). */
export const DEVICE_TIME_MAX_FUTURE_MS = 10 * 60_000;

const UTC_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

function optBoot(o: Record<string, unknown>): number | null {
  const v = o.boot;
  if (v === undefined || v === null) return null;
  if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v > MAX_EVENT_ID) {
    throw new Invalid("boot must be an integer from 0 to 65535.");
  }
  return v;
}

/**
 * GPS time of the crash, as `YYYY-MM-DDTHH:MM:SSZ`. A badly formed value is refused; a well
 * formed one that is implausibly far from the server's clock is ignored (null), because a GPS
 * module can report a wrong date before its almanac is complete.
 */
function optUtc(o: Record<string, unknown>, now: number): number | null {
  const v = o.utc;
  if (v === undefined || v === null) return null;
  if (typeof v !== "string" || !UTC_PATTERN.test(v)) throw new Invalid("Invalid utc.");
  // A well-formed but impossible date ("2000-00-00T00:00:00Z" from a GPS that has no date yet) is
  // ignored, never refused: a crash must not be dropped because of the device clock.
  const ms = Date.parse(v);
  if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 19) + "Z" !== v) return null;
  if (ms < now - DEVICE_TIME_MAX_PAST_MS || ms > now + DEVICE_TIME_MAX_FUTURE_MS) return null;
  return ms;
}

/** Validate a firmware "event" line (crash or crash_cancelled). Throws Invalid. */
export function parseEvent(e: unknown, now: number = Date.now()): ParsedEvent {
  if (!e || typeof e !== "object" || Array.isArray(e)) throw new Invalid("event must be an object.");
  const o = e as Record<string, unknown>;
  if (o.type !== "event") throw new Invalid('Only events of type "event" are accepted.');
  if (typeof o.id !== "number" || !Number.isInteger(o.id) || o.id < 0 || o.id > MAX_EVENT_ID) {
    throw new Invalid("id must be an integer from 0 to 65535.");
  }
  const boot = optBoot(o);
  if (o.event === "crash_cancelled") return { kind: "crash_cancelled", id: o.id, boot };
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
    boot,
    fixAgeMs: (() => {
      const age = optBounded(o, "fix_age_ms", MAX_FIX_AGE_FOR_EVENT_MS);
      return age === null ? null : Math.round(age);
    })(),
    deviceTime: optUtc(o, now),
  };
}

export const CAM_STATES = ["ok", "error"] as const;
export const SD_STATES = ["ok", "missing", "full", "write_error"] as const;
export type CamState = (typeof CAM_STATES)[number];
export type SdState = (typeof SD_STATES)[number];

export type ParsedHealth = {
  cam: CamState;
  sd: SdState;
  sdFreeMb: number | null;
  lastSegmentAgoS: number | null;
  unoLink: boolean;
  fw: string | null;
};

/** Validate an ESP32-CAM "health" report. Throws Invalid. */
export function parseHealth(h: unknown): ParsedHealth {
  if (!h || typeof h !== "object" || Array.isArray(h)) throw new Invalid("health must be an object.");
  const o = h as Record<string, unknown>;
  if (o.type !== "health") throw new Invalid('Only reports of type "health" are accepted.');
  const cam = CAM_STATES.find((c) => c === o.cam);
  if (!cam) throw new Invalid("Invalid cam.");
  const sd = SD_STATES.find((c) => c === o.sd);
  if (!sd) throw new Invalid("Invalid sd.");
  if (typeof o.uno_link !== "boolean") throw new Invalid("uno_link must be true or false.");
  if (o.fw !== undefined && o.fw !== null && (typeof o.fw !== "string" || o.fw.length > 32)) {
    throw new Invalid("Invalid fw.");
  }
  return {
    cam,
    sd,
    sdFreeMb: optNum(o, "sd_free_mb", true),
    lastSegmentAgoS: optNum(o, "last_segment_ago_s", true),
    unoLink: o.uno_link,
    fw: typeof o.fw === "string" && o.fw ? o.fw : null,
  };
}
