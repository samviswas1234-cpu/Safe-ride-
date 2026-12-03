import { createClient } from "npm:@supabase/supabase-js@2.120.0";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const MAX_FIX_AGE_MS = 2000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Always HTTP 200: supabase-js functions.invoke drops the body on non-2xx.
const reply = (body: Record<string, unknown>) =>
  new Response(JSON.stringify(body), { status: 200, headers: { ...cors, "Content-Type": "application/json" } });
const fail = (error: string) => reply({ success: false, error });

class Invalid extends Error {}

// null/absent -> null; otherwise a finite number >= 0 (optionally an integer).
function optNum(t: Record<string, unknown>, key: string, integer = false): number | null {
  const v = t[key];
  if (v === undefined || v === null) return null;
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || (integer && !Number.isInteger(v))) {
    throw new Invalid(`Invalid ${key}.`);
  }
  return v;
}

function parseTelemetry(t: unknown) {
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
  // Satellites in view (firmware 1.2.0+). Validated, but there is no column for it yet.
  optNum(o, "sats_view", true);
  const hdop = optNum(o, "hdop");
  const age = optNum(o, "age_ms");
  const speed = optNum(o, "speed_kmph");
  let lat: number | null = null, lon: number | null = null;
  if (o.fix) {
    if (typeof o.lat !== "number" || !Number.isFinite(o.lat) || o.lat < -90 || o.lat > 90) throw new Invalid("Invalid lat.");
    if (typeof o.lon !== "number" || !Number.isFinite(o.lon) || o.lon < -180 || o.lon > 180) throw new Invalid("Invalid lon.");
    lat = o.lat; lon = o.lon;
  }
  // Never present stale coordinates as current.
  const fix = o.fix && !(age !== null && age > MAX_FIX_AGE_MS);
  return {
    fix,
    latitude: fix ? lat : null,
    longitude: fix ? lon : null,
    speed_kmph: fix ? speed : null,
    satellites,
    hdop,
    fix_age_ms: age === null ? null : Math.round(age),
    fw: typeof o.fw === "string" && o.fw ? o.fw : null,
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

    let body: { device_id?: unknown; telemetry?: unknown } = {};
    try { body = await req.json(); } catch { return fail("Invalid request."); }
    if (typeof body.device_id !== "string" || !UUID.test(body.device_id)) return fail("device_id must be a UUID.");

    const { data: device, error: deviceError } = await admin.from("devices")
      .select("id, owner_user_id, is_active, store_history, history_retention_days")
      .eq("id", body.device_id).maybeSingle();
    if (deviceError) return fail("Could not look up the device. Try again.");
    if (!device || device.owner_user_id !== userData.user.id) return fail("Device not found.");
    if (!device.is_active) return fail("This device is inactive.");

    let t: ReturnType<typeof parseTelemetry>;
    try { t = parseTelemetry(body.telemetry); } catch (e) {
      if (e instanceof Invalid) return fail(e.message);
      throw e;
    }

    const receivedAt = new Date().toISOString();
    const { error: statusError } = await admin.from("device_status").upsert({
      device_id: device.id, fix: t.fix, latitude: t.latitude, longitude: t.longitude,
      speed_kmph: t.speed_kmph, satellites: t.satellites, hdop: t.hdop, fix_age_ms: t.fix_age_ms,
      firmware_version: t.fw, received_at: receivedAt,
    }, { onConflict: "device_id" });
    if (statusError) return fail("Could not save device status.");

    const deviceUpdate: Record<string, unknown> = { last_seen_at: receivedAt };
    if (t.fw) deviceUpdate.firmware_version = t.fw;
    await admin.from("devices").update(deviceUpdate).eq("id", device.id);

    // History is opt-in per device and only for valid fixes.
    let storedHistory = false;
    if (device.store_history && t.fix) {
      const { error: insertError } = await admin.from("gps_readings").insert({
        device_id: device.id, latitude: t.latitude, longitude: t.longitude, accuracy_m: null,
        speed_kmph: t.speed_kmph, satellites: t.satellites, hdop: t.hdop, fix_age_ms: t.fix_age_ms,
        recorded_at: receivedAt,
      });
      if (insertError) return fail("Status saved, but history could not be stored.");
      storedHistory = true;
      const cutoff = new Date(Date.now() - device.history_retention_days * 864e5).toISOString();
      await admin.from("gps_readings").delete().eq("device_id", device.id).lt("recorded_at", cutoff);
    }

    return reply({ success: true, received_at: receivedAt, fix: t.fix, stored_history: storedHistory });
  } catch (_e) {
    return fail("Unexpected server error. Please try again.");
  }
});
