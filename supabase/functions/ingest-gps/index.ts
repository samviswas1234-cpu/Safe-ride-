import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-device-token",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

async function sha256(value: string): Promise<string> {
  const bytes = new TextEncoder().encode(value);
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(hash)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "POST required" }, 405);

  const url = Deno.env.get("SUPABASE_URL");
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!url || !serviceKey) return json({ error: "Backend is not configured" }, 500);

  let body: Record<string, unknown>;
  try { body = await req.json(); } catch { return json({ error: "Invalid JSON" }, 400); }

  const deviceCode = String(body.device_code ?? "").trim();
  const token = req.headers.get("x-device-token") ?? "";
  const latitude = Number(body.latitude);
  const longitude = Number(body.longitude);
  const accuracy = body.accuracy_m == null ? null : Number(body.accuracy_m);

  if (!deviceCode || token.length < 24) return json({ error: "Device identity or token missing" }, 401);
  if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90 ||
      !Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
    return json({ error: "Invalid coordinates" }, 400);
  }
  if (accuracy !== null && (!Number.isFinite(accuracy) || accuracy < 0)) {
    return json({ error: "Invalid accuracy" }, 400);
  }

  const supabase = createClient(url, serviceKey, { auth: { persistSession: false } });
  const { data: device, error: deviceError } = await supabase
    .from("devices").select("id,is_active").eq("device_code", deviceCode).maybeSingle();
  if (deviceError) return json({ error: "Device lookup failed" }, 500);
  if (!device || !device.is_active) return json({ error: "Unknown or inactive device" }, 403);

  const tokenHash = await sha256(token);
  const { data: credential, error: tokenError } = await supabase
    .from("device_tokens").select("device_id,token_hash")
    .eq("device_id", device.id).maybeSingle();
  if (tokenError) return json({ error: "Credential lookup failed" }, 500);
  if (!credential || credential.token_hash !== tokenHash) return json({ error: "Invalid device token" }, 401);

  const recordedAt = body.recorded_at ? new Date(String(body.recorded_at)) : new Date();
  if (Number.isNaN(recordedAt.getTime())) return json({ error: "Invalid recorded_at" }, 400);

  const { error: insertError } = await supabase.from("gps_readings").insert({
    device_id: device.id, latitude, longitude, accuracy_m: accuracy,
    recorded_at: recordedAt.toISOString(),
  });
  if (insertError) return json({ error: "Could not store GPS reading" }, 500);

  const now = new Date().toISOString();
  const { error: updateError } = await supabase.from("devices")
    .update({ last_seen_at: now }).eq("id", device.id);
  if (updateError) return json({ error: "GPS saved but device heartbeat update failed" }, 500);

  return json({ ok: true, device_code: deviceCode, received_at: now });
});
