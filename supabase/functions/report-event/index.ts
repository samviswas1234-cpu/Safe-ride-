import { createClient } from "npm:@supabase/supabase-js@2.120.0";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SOURCES = ["gps_decel", "impact", "simulated"] as const;
type Source = typeof SOURCES[number];
const MAX_EVENT_ID = 65535;
const MAX_SPEED_KMPH = 500;
const MAX_PEAK_G = 200;

// Always HTTP 200: supabase-js functions.invoke drops the body on non-2xx.
const reply = (body: Record<string, unknown>) =>
  new Response(JSON.stringify(body), { status: 200, headers: { ...cors, "Content-Type": "application/json" } });
const fail = (error: string) => reply({ success: false, error });

class Invalid extends Error {}

// null/absent -> null; otherwise a finite number in 0..max.
function optNum(o: Record<string, unknown>, key: string, max: number): number | null {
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

type ParsedEvent =
  | {
    kind: "crash";
    id: number;
    source: Source;
    speed_before: number | null;
    speed_after: number | null;
    peak_g: number | null;
    latitude: number | null;
    longitude: number | null;
  }
  | { kind: "crash_cancelled"; id: number };

function parseEvent(e: unknown): ParsedEvent {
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
    speed_before: optNum(o, "speed_before", MAX_SPEED_KMPH),
    speed_after: optNum(o, "speed_after", MAX_SPEED_KMPH),
    peak_g: optNum(o, "peak_g", MAX_PEAK_G),
    latitude: lat,
    longitude: lon,
  };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return fail("Use POST.");

  try {
    const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
      auth: { persistSession: false },
    });
    const authHeader = req.headers.get("Authorization") || "";
    const jwt = authHeader.replace(/^Bearer\s+/i, "");
    if (!jwt || jwt === authHeader) return fail("Sign in first.");
    const { data: userData, error: userError } = await admin.auth.getUser(jwt);
    if (userError || !userData.user) return fail("Your session is invalid. Please sign in again.");

    let body: { device_id?: unknown; event?: unknown } = {};
    try { body = await req.json(); } catch { return fail("Invalid request."); }
    if (!body || typeof body !== "object") return fail("Invalid request.");
    if (typeof body.device_id !== "string" || !UUID.test(body.device_id)) return fail("device_id must be a UUID.");

    const { data: device, error: deviceError } = await admin.from("devices")
      .select("id, owner_user_id, is_active")
      .eq("id", body.device_id).maybeSingle();
    if (deviceError) return fail("Could not look up the device. Try again.");
    if (!device || device.owner_user_id !== userData.user.id) return fail("Device not found.");
    if (!device.is_active) return fail("This device is inactive.");

    let ev: ParsedEvent;
    try { ev = parseEvent(body.event); } catch (e) {
      if (e instanceof Invalid) return fail(e.message);
      throw e;
    }

    if (ev.kind === "crash") {
      // A simulated crash is a test, never a detected one.
      const { data: row, error: insertError } = await admin.from("emergency_events").insert({
        device_id: device.id,
        event_type: "crash",
        event_status: ev.source === "simulated" ? "test" : "detected",
        source: ev.source,
        device_event_id: ev.id,
        latitude: ev.latitude,
        longitude: ev.longitude,
        speed_before: ev.speed_before,
        speed_after: ev.speed_after,
        peak_g: ev.peak_g,
      }).select("id").single();
      if (insertError || !row) return fail("Could not save the crash event.");
      return reply({ success: true, event_id: row.id });
    }

    // crash_cancelled: close the newest still-open crash with this device event id.
    const { data: open, error: findError } = await admin.from("emergency_events")
      .select("id")
      .eq("device_id", device.id)
      .eq("event_type", "crash")
      .eq("device_event_id", ev.id)
      .is("cancelled_at", null)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (findError) return fail("Could not look up the crash event.");
    if (!open) return fail("No matching crash to cancel.");
    const { error: updateError } = await admin.from("emergency_events")
      .update({ event_status: "cancelled", cancelled_at: new Date().toISOString() })
      .eq("id", open.id);
    if (updateError) return fail("Could not cancel the crash event.");
    return reply({ success: true, event_id: open.id });
  } catch (_e) {
    return fail("Unexpected server error. Please try again.");
  }
});
