import { useEffect, useState } from "react";
import { shouldForwardTelemetry } from "../lib/forwardingRules";
import type { GpsTelemetry } from "../lib/serialProtocol";
import { forwardTelemetry, type IngestResponse } from "../lib/supabase";

/**
 * Forwards each new live GPS message while enabled. Simulated readings are
 * never forwarded. forwardTelemetry applies the rate limit, so skipped
 * messages simply produce no new result.
 */
export function useForwarding(
  enabled: boolean,
  deviceId: string | null,
  gps: GpsTelemetry | null,
): IngestResponse | null {
  const [result, setResult] = useState<IngestResponse | null>(null);

  useEffect(() => {
    if (!enabled || !deviceId || !gps || !shouldForwardTelemetry(gps)) return;
    void forwardTelemetry(deviceId, gps).then((r) => {
      if (r) setResult(r);
    });
  }, [enabled, deviceId, gps]);

  return enabled ? result : null;
}
