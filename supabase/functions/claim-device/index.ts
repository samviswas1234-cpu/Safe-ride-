import { createClient } from "npm:@supabase/supabase-js@2.120.0";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const MAX_FAILURES = 5;
const WINDOW_MS = 15 * 60 * 1000;

// Always HTTP 200: supabase-js functions.invoke drops the body on non-2xx.
const reply = (body: Record<string, unknown>) =>
  new Response(JSON.stringify(body), { status: 200, headers: { ...cors, "Content-Type": "application/json" } });
const fail = (error: string) => reply({ success: false, error });

async function sha256Hex(value: string) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(d)).map((b) => b.toString(16).padStart(2, "0")).join("");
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
    const userId = userData.user.id;

    let body: { code?: unknown } = {};
    try { body = await req.json(); } catch { return fail("Invalid request."); }

    // Rate limit: max 5 failed attempts per user per 15 minutes.
    const since = new Date(Date.now() - WINDOW_MS).toISOString();
    const { count, error: countError } = await admin.from("pairing_attempts")
      .select("id", { count: "exact", head: true }).eq("user_id", userId).gte("attempted_at", since);
    if (countError) return fail("Pairing is temporarily unavailable. Try again later.");
    if ((count ?? 0) >= MAX_FAILURES) return fail("Too many failed attempts. Wait 15 minutes and try again.");

    const recordFailure = () => admin.from("pairing_attempts").insert({ user_id: userId });

    const code = (typeof body.code === "string" ? body.code : "").trim().toLowerCase();
    if (!/^[a-f0-9]{32}$/.test(code)) {
      await recordFailure();
      return fail("Enter the 32-character pairing code.");
    }
    const hash = await sha256Hex(code);

    // 1. Atomically consume the code.
    const now = new Date().toISOString();
    const { data: claim, error: claimError } = await admin.from("device_claim_codes")
      .update({ used_at: now }).eq("code_hash", hash).is("used_at", null).gt("expires_at", now)
      .select("id, device_id").maybeSingle();
    if (claimError) return fail("Pairing failed. Please try again.");
    if (!claim) {
      await recordFailure();
      return fail("Pairing code is invalid, expired, or already used.");
    }

    // 2. Claim the device; undo step 1 if that fails.
    const { data: device, error: deviceError } = await admin.from("devices")
      .update({ owner_user_id: userId, claimed_at: now })
      .eq("id", claim.device_id).is("owner_user_id", null).eq("is_active", true)
      .select("id, display_name").maybeSingle();
    if (deviceError || !device) {
      await admin.from("device_claim_codes").update({ used_at: null }).eq("id", claim.id);
      return fail("This device is already linked to an account or is inactive. Contact the project owner.");
    }

    return reply({ success: true, device_id: device.id, display_name: device.display_name });
  } catch (_e) {
    return fail("Unexpected server error. Please try again.");
  }
});
