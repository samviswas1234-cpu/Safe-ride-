import type { CrashEventMessage, CrashSource } from "./serialProtocol";

/** Shown with every crash alert. SafeRide never contacts emergency services. */
export const CRASH_DISCLAIMER =
  "SafeRide is a prototype and does not contact emergency services. If anyone needs help, call your local emergency number yourself.";

/** A crash the device reported and that has not been cancelled. */
export interface CrashAlert {
  /** Device event id (0..65535). Pairs the alert with its crash_cancelled line. */
  id: number;
  source: CrashSource;
  /** True for a test crash triggered on the device. Never a real crash. */
  simulated: boolean;
  /** When the browser received the event (ms since epoch). */
  at: number;
  speed_before: number | null;
  speed_after: number | null;
  peak_g: number | null;
  lat: number | null;
  lon: number | null;
}

export function crashAlertFromEvent(event: CrashEventMessage, at: number): CrashAlert {
  return {
    id: event.id,
    source: event.source,
    simulated: event.source === "simulated",
    at,
    speed_before: event.speed_before,
    speed_after: event.speed_after,
    peak_g: event.peak_g,
    lat: event.lat,
    lon: event.lon,
  };
}

export function crashTitle(alert: Pick<CrashAlert, "simulated">): string {
  return alert.simulated ? "Simulated crash (test)" : "Possible crash detected";
}

function kmh(value: number | null): string {
  return value === null ? "unknown" : `${value.toFixed(1)} km/h`;
}

/** One sentence saying how the device decided this was a crash. */
export function crashSourceExplanation(alert: CrashAlert): string {
  switch (alert.source) {
    case "gps_decel":
      return `Detected from a sudden drop in GPS speed (${kmh(alert.speed_before)} to ${kmh(alert.speed_after)}).`;
    case "impact":
      return alert.peak_g === null
        ? "Detected from a sudden impact on the motion sensor."
        : `Detected from a sudden impact on the motion sensor (peak ${alert.peak_g.toFixed(1)} g).`;
    case "simulated":
      return "A test crash triggered on the device. No crash happened and nobody was notified.";
  }
}

/** OpenStreetMap link for the crash position, or null when the device had no position. */
export function crashMapLink(alert: Pick<CrashAlert, "lat" | "lon">): string | null {
  if (alert.lat === null || alert.lon === null) return null;
  return `https://www.openstreetmap.org/?mlat=${alert.lat}&mlon=${alert.lon}#map=17/${alert.lat}/${alert.lon}`;
}

/** Event log text for a new crash. */
export function crashLogMessage(alert: CrashAlert): string {
  return `${crashTitle(alert)} (id ${alert.id}, ${alert.source}). ${crashSourceExplanation(alert)}`;
}
