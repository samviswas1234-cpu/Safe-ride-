import { ConvexReactClient } from "convex/react";
import { api } from "../../convex/_generated/api";
import { CLOUD_FORWARD_INTERVAL_MS, ForwardLimiter, shouldForwardTelemetry } from "./forwardingRules";
import type { EventMessage, GpsTelemetry } from "./serialProtocol";

const convexUrl = import.meta.env.VITE_CONVEX_URL;
export const clerkPublishableKey = import.meta.env.VITE_CLERK_PUBLISHABLE_KEY;

/** False when the env vars are missing. The dashboard still works; accounts and forwarding are off. */
export const backendConfigured = Boolean(convexUrl && clerkPublishableKey);

export const convex: ConvexReactClient | null = backendConfigured ? new ConvexReactClient(convexUrl) : null;

const NOT_CONFIGURED = "The cloud backend is not configured (see .env.example).";

/** Reply shape of api.telemetry.ingest. Errors are returned, not thrown. */
export interface IngestResponse {
  success: boolean;
  error?: string;
  received_at?: string;
  fix?: boolean;
  stored_history?: boolean;
}

/** Reply shape of api.events.report. Errors are returned, not thrown. */
export interface ReportEventResponse {
  success: boolean;
  error?: string;
  event_id?: string | number;
}

export interface PairedDevice {
  /** Convex document id of the device. */
  id: string;
  display_name: string;
  store_history: boolean;
  history_retention_days: number;
}

export const PAIRING_CODE_PATTERN = /^[a-f0-9]{32}$/;

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Calls api.devices.claim. Returns null on success, or the error text. */
export async function claimDevice(code: string): Promise<string | null> {
  if (!convex) return NOT_CONFIGURED;
  try {
    const res = (await convex.mutation(api.devices.claim, { code })) as { success: boolean; error?: string };
    if (!res?.success) return res?.error ?? "Pairing failed.";
    return null;
  } catch (err) {
    return errorText(err);
  }
}

const limiter = new ForwardLimiter(CLOUD_FORWARD_INTERVAL_MS);

/**
 * Sends one GPS message to the cloud. Forwarding is opt-in: the UI only calls
 * this after the user turns it on.
 *
 * Returns null when the message was skipped: it is simulated, another request
 * is in flight, or the last one went out less than CLOUD_FORWARD_INTERVAL_MS ago.
 */
export async function forwardTelemetry(
  deviceId: string,
  telemetry: GpsTelemetry,
): Promise<IngestResponse | null> {
  if (!shouldForwardTelemetry(telemetry)) return null;
  if (!convex) return { success: false, error: NOT_CONFIGURED };
  if (!limiter.tryStart()) return null;
  try {
    return (await convex.mutation(api.telemetry.ingest, {
      deviceId,
      telemetry,
      capturedAt: Date.now(),
    })) as IngestResponse;
  } catch (err) {
    return { success: false, error: errorText(err) };
  } finally {
    limiter.finish();
  }
}

// Crash events are rare and must not be dropped, but a crash_cancelled must reach the
// server after its crash. Requests therefore run one after another, in arrival order.
let reportChain: Promise<unknown> = Promise.resolve();

/**
 * Sends one crash or crash_cancelled event. Opt-in: the UI only calls this
 * while "Send crash alerts to my account" is on.
 */
export function reportEvent(deviceId: string, event: EventMessage): Promise<ReportEventResponse> {
  const run = async (): Promise<ReportEventResponse> => {
    if (!convex) return { success: false, error: NOT_CONFIGURED };
    try {
      return (await convex.mutation(api.events.report, { deviceId, event })) as ReportEventResponse;
    } catch (err) {
      return { success: false, error: errorText(err) };
    }
  };
  const result = reportChain.then(run, run);
  reportChain = result;
  return result;
}
