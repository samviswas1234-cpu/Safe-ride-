import { useEffect, useRef, useState } from "react";
import type { EventMessage } from "../lib/serialProtocol";
import { reportEvent, type ReportEventResponse } from "../lib/supabase";

export interface CrashReportResult {
  kind: EventMessage["event"];
  id: number;
  response: ReportEventResponse;
}

/**
 * Sends each new crash / crash_cancelled event to the user's account while
 * enabled. An event that arrives while disabled is never sent later.
 */
export function useCrashReporting(
  enabled: boolean,
  deviceId: string | null,
  lastEvent: { event: EventMessage; at: number } | null,
): CrashReportResult | null {
  const [result, setResult] = useState<CrashReportResult | null>(null);
  const handled = useRef<typeof lastEvent>(null);

  useEffect(() => {
    if (lastEvent === handled.current) return;
    handled.current = lastEvent;
    if (!enabled || !deviceId || !lastEvent) return;
    const { event } = lastEvent;
    void reportEvent(deviceId, event).then((response) => {
      setResult({ kind: event.event, id: event.id, response });
    });
  }, [enabled, deviceId, lastEvent]);

  return enabled ? result : null;
}
