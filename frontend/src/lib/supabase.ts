import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import type { GpsTelemetry } from "./serialProtocol";

const supabaseUrl = import.meta.env.VITE_SUPABASE_URL;
const publishableKey = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY;

/** False when .env.local is missing. The dashboard still works; forwarding is disabled. */
export const supabaseConfigured = Boolean(supabaseUrl && publishableKey);

export const supabase: SupabaseClient | null = supabaseConfigured
  ? createClient(supabaseUrl, publishableKey)
  : null;

/** Reply shape of the ingest-telemetry edge function. It always returns HTTP 200. */
export interface IngestResponse {
  success: boolean;
  error?: string;
}

/**
 * Sends one GPS message to the ingest-telemetry edge function.
 *
 * TODO(stage 6): forwarding must be opt-in. Do not call this by default.
 * TODO: sign-in UI (supabase.auth) and the pairing UI come later. Pairing calls
 *   the claim-device function with body { code: <32 hex chars> } and gets back
 *   { success, error?, device_id?, display_name? }.
 * TODO: device_id should come from a paired device, not a hard-coded value.
 */
export async function forwardTelemetry(
  deviceId: string,
  telemetry: GpsTelemetry,
): Promise<IngestResponse> {
  if (!supabase) {
    return { success: false, error: "Supabase is not configured (see .env.example)." };
  }
  const { data, error } = await supabase.functions.invoke<IngestResponse>("ingest-telemetry", {
    body: { device_id: deviceId, telemetry },
  });
  if (error) return { success: false, error: error.message };
  return data ?? { success: false, error: "Empty response from ingest-telemetry." };
}
