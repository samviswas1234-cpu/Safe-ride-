import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

// Always HTTP 200 for app-level errors so supabase-js passes the body through to the dashboard.
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

async function sha256(value: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(hash)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

const MAX_FAILURES = 5;
const WINDOW_MINUTES = 15;

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ success: false, error: "POST required" }, 405);

  const url = Deno.env.get("SUPABASE_URL");
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!url || !serviceKey) return json({ success: false, error: "Backend is not configured" }, 500);

  const jwt = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!jwt) return json({ success: false, error: "Sign in first" }, 401);

  const supabase = createClient(url, serviceKey, { auth: { persistSession: false } });
  const { data: userData, error: userError } = await supabase.auth.getUser(jwt);
  if (userError || !userData.user) return json({ success: false, error: "Sign in first" }, 401);
  const userId = userData.user.id;

  let body: Record<string, unknown>;
  try { body = await req.json(); } catch { return json({ success: false, error: "Invalid JSON" }, 400); }
  const code = String(body.code ?? "").trim().toLowerCase();
  if (code.length < 8 || code.length > 64) return json({ success: false, error: "Invalid pairing code" });

  // Rate limit failed attempts per user.
  const since = new Date(Date.now() - WINDOW_MINUTES * 60_000).toISOString();
  const { count } = await supabase.from("pairing_attempts")
    .select("id", { count: "exact", head: true })
    .eq("user_id", userId).gte("attempted_at", since);
  if ((count ?? 0) >= MAX_FAILURES) {
    return json({ success: false, error: "Too many attempts. Try again in 15 minutes." }, 429);
  }

  // Atomic claim: only succeeds if the device is unowned and the code is unexpired.
  const now = new Date().toISOString();
  const { data: claimed, error: claimError } = await supabase.from("devices")
    .update({
      owner_user_id: userId,
      claimed_at: now,
      pairing_code_hash: null,
      pairing_expires_at: null,
    })
    .eq("pairing_code_hash", await sha256(code))
    .is("owner_user_id", null)
    .eq("is_active", true)
    .gt("pairing_expires_at", now)
    .select("id,display_name");
  if (claimError) return json({ success: false, error: "Could not link device" }, 500);

  if (!claimed || claimed.length === 0) {
    await supabase.from("pairing_attempts").insert({ user_id: userId });
    return json({ success: false, error: "Invalid or expired pairing code" });
  }

  return json({ success: true, display_name: claimed[0].display_name });
});
