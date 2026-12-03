import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { ForwardLimiter, shouldForwardTelemetry } from "./forwardingRules";
import type { EventMessage, GpsTelemetry } from "./serialProtocol";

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
  received_at?: string;
  fix?: boolean;
  stored_history?: boolean;
}

/** Reply shape of the report-event edge function. It always returns HTTP 200. */
export interface ReportEventResponse {
  success: boolean;
  error?: string;
  event_id?: string | number;
}

export interface PairedDevice {
  id: string;
  display_name: string;
  store_history: boolean;
}

export const PAIRING_CODE_PATTERN = /^[a-f0-9]{32}$/;

/** The signed-in user's first device, or null. RLS limits the query to the owner's rows. */
export async function fetchOwnedDevice(userId: string): Promise<PairedDevice | null> {
  if (!supabase) return null;
  const { data, error } = await supabase
    .from("devices")
    .select("id, display_name, store_history")
    .eq("owner_user_id", userId)
    .limit(1);
  if (error) throw new Error(error.message);
  return (data?.[0] as PairedDevice | undefined) ?? null;
}

/** Calls claim-device. Returns null on success, or the function's error text. */
export async function claimDevice(code: string): Promise<string | null> {
  if (!supabase) return "Supabase is not configured (see .env.example).";
  const { data, error } = await supabase.functions.invoke<{ success: boolean; error?: string }>(
    "claim-device",
    { body: { code } },
  );
  if (error) return error.message;
  if (!data?.success) return data?.error ?? "Pairing failed.";
  return null;
}

const limiter = new ForwardLimiter();

/**
 * Sends one GPS message to the ingest-telemetry edge function. Forwarding is
 * opt-in: the UI only calls this after the user turns it on.
 *
 * Returns null when the message was skipped: it is simulated, another request
 * is in flight, or the last one went out less than a second ago. Otherwise
 * returns the result.
 */
export async function forwardTelemetry(
  deviceId: string,
  telemetry: GpsTelemetry,
): Promise<IngestResponse | null> {
  if (!shouldForwardTelemetry(telemetry)) return null;
  if (!supabase) {
    return { success: false, error: "Supabase is not configured (see .env.example)." };
  }
  if (!limiter.tryStart()) return null;
  try {
    const { data, error } = await supabase.functions.invoke<IngestResponse>("ingest-telemetry", {
      body: { device_id: deviceId, telemetry },
    });
    if (error) return { success: false, error: error.message };
    return data ?? { success: false, error: "Empty response from ingest-telemetry." };
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    limiter.finish();
  }
}

// Crash events are rare and must not be dropped, but a crash_cancelled must reach the
// server after its crash. Requests therefore run one after another, in arrival order.
let reportChain: Promise<unknown> = Promise.resolve();

/**
 * Sends one crash or crash_cancelled event to the report-event edge function.
 * Opt-in: the UI only calls this while "Send crash alerts to my account" is on.
 */
export function reportEvent(deviceId: string, event: EventMessage): Promise<ReportEventResponse> {
  const run = async (): Promise<ReportEventResponse> => {
    if (!supabase) return { success: false, error: "Supabase is not configured (see .env.example)." };
    try {
      const { data, error } = await supabase.functions.invoke<ReportEventResponse>("report-event", {
        body: { device_id: deviceId, event },
      });
      if (error) return { success: false, error: error.message };
      return data ?? { success: false, error: "Empty response from report-event." };
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  };
  const result = reportChain.then(run, run);
  reportChain = result;
  return result;
}
