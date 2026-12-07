// Crash alerts: limits and message formatting. No I/O here, so it is easy to test.
import type { MedicalInfo } from "./profile";

/** The rider's cancel window on the device (firmware CRASH_CANCEL_MS). */
export const CANCEL_WINDOW_S = 10;
/** A crash report's position older than this is described as "last known", with its age. */
export const STALE_POSITION_MS = 2 * 60_000;
/**
 * Wait this long after a crash arrives before alerting: the cancel window plus 5 s for the
 * cancel to reach us over Wi-Fi. A cancel that is later still sends an "all clear".
 */
export const ALERT_DELAY_MS = (CANCEL_WINDOW_S + 5) * 1000;
/** Emergency contacts per device. */
export const MAX_CONTACTS = 5;
/** Contact invitations (confirmation emails and Telegram links) per owner per day. */
export const MAX_INVITES_PER_DAY = 10;
/** A confirmation link or Telegram link works for this long, once. */
export const LINK_TTL_MS = 48 * 3600_000;
/** At most one test alert per device per minute. */
export const TEST_COOLDOWN_MS = 60_000;
/**
 * Real crashes alerted per device in a window. A faulty or abused device cannot make contacts
 * dozens of calls; crashes past the cap are still stored, just not alerted.
 */
export const MAX_ALERTED_CRASHES = 3;
export const ALERT_CAP_WINDOW_MS = 10 * 60_000;
export const MAX_NAME_LENGTH = 60;
export const DEFAULT_EMAIL_FROM = "SafeRide Alerts <alerts@saferide.grk2012.me>";

export type AlertKind = "crash" | "cancelled" | "test" | "sos";
/** Two SOS presses this close together count as one. */
export const SOS_DEDUPE_MS = 60_000;

/** Trimmed, lower-cased email, or null if it does not look like one address. */
export function normalizeEmail(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const email = raw.trim().toLowerCase();
  if (email.length > 254) return null;
  return /^[^\s@<>"'(),;:\\]+@[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/.test(email) ? email : null;
}

/** Trimmed display name (control characters removed), or undefined. */
export function cleanName(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const name = raw.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, MAX_NAME_LENGTH);
  return name || undefined;
}

export function mapsLink(lat: number, lon: number): string {
  return `https://maps.google.com/?q=${lat.toFixed(5)},${lon.toFixed(5)}`;
}

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

/** "14:32 UTC, 4 Dec 2026", or in ALERT_TIME_ZONE when set and supported. */
export function formatTime(ms: number, timeZone?: string): string {
  const opts: Intl.DateTimeFormatOptions = {
    hour: "2-digit", minute: "2-digit", day: "numeric", month: "short", year: "numeric",
    hour12: false, timeZoneName: "short",
  };
  try {
    return new Intl.DateTimeFormat("en-GB", { ...opts, timeZone: timeZone || "UTC" }).format(new Date(ms));
  } catch {
    return new Intl.DateTimeFormat("en-GB", { ...opts, timeZone: "UTC" }).format(new Date(ms));
  }
}

export type AlertInfo = {
  kind: AlertKind;
  deviceName: string;
  /** When the crash was recorded (crash/cancelled), or now (test). */
  at: number;
  latitude: number | null;
  longitude: number | null;
  /** Where the position came from: the crash report itself, or the last status before it. */
  positionSource: "event" | "last_status" | null;
  /**
   * Age of the position at crash time, in ms: for last_status, how long before the crash it
   * arrived; for event, how old the device's fix was (null when the device did not say).
   */
  positionAgeMs: number | null;
  speedBefore: number | null;
  speedAfter: number | null;
  peakG: number | null;
  /** The rider's medical profile. Only set for crash and SOS alerts, and only non-empty fields. */
  medical?: MedicalInfo | null;
  timeZone?: string;
};

/** The "Medical info" paragraph (one line per field), or null when there is nothing to show. */
function medicalSection(m: MedicalInfo | null | undefined): string | null {
  if (!m) return null;
  const rows: [string, string | undefined][] = [
    ["Name", m.fullName],
    ["Blood group", m.bloodGroup],
    ["Allergies", m.allergies],
    ["Conditions", m.conditions],
    ["Medications", m.medications],
    ["Notes", m.emergencyNotes],
  ];
  // Free text may contain line breaks; keep each field on one line so the block stays readable.
  const body = rows.filter(([, v]) => v).map(([k, v]) => `${k}: ${v!.replace(/\s*\n\s*/g, "; ")}`);
  return body.length ? `Medical info (shared by the rider for emergencies):\n${body.join("\n")}` : null;
}

/** Subject and plain-text body. The same text goes to Telegram and into the email. */
export function alertMessage(a: AlertInfo): { subject: string; lines: string[] } {
  const when = formatTime(a.at, a.timeZone);
  if (a.kind === "test") {
    return {
      subject: `SafeRide test alert: ${a.deviceName}`,
      lines: [
        `This is a test of SafeRide crash alerts for "${a.deviceName}". No action is needed.`,
        `If a crash is detected and the rider does not cancel it within ${CANCEL_WINDOW_S} seconds, you will get a message like this with the rider's location.`,
      ],
    };
  }
  if (a.kind === "cancelled") {
    return {
      subject: `SafeRide update: crash alert cancelled (${a.deviceName})`,
      lines: [
        `Update: the crash alert for "${a.deviceName}" from ${when} was cancelled by the rider.`,
        "No action is needed.",
      ],
    };
  }
  const sos = a.kind === "sos";
  const lines = sos
    ? [`The rider of "${a.deviceName}" pressed SOS in the SafeRide app at ${when} and needs help.`]
    : [
      `SafeRide detected a possible crash on "${a.deviceName}" at ${when}.`,
      `The rider did not cancel the alert within ${CANCEL_WINDOW_S} seconds.`,
    ];
  if (a.latitude !== null && a.longitude !== null) {
    const what = sos ? "SOS" : "crash";
    const fresh = a.positionSource === "event" && (a.positionAgeMs ?? 0) <= STALE_POSITION_MS;
    const where = fresh
      ? `from the ${sos ? "rider's phone" : "crash report"}`
      : `last known position, ${Math.max(1, Math.round((a.positionAgeMs ?? 0) / 60_000))} min before the ${what}`;
    lines.push(`Location (${where}): ${mapsLink(a.latitude, a.longitude)}`);
  } else {
    lines.push("Location: unknown (no GPS fix).");
  }
  const facts: string[] = [];
  if (a.speedBefore !== null && a.speedAfter !== null) {
    facts.push(`speed ${a.speedBefore.toFixed(0)} km/h to ${a.speedAfter.toFixed(0)} km/h`);
  }
  if (a.peakG !== null) facts.push(`impact ${a.peakG.toFixed(1)} g`);
  if (facts.length) lines.push(`Detected: ${facts.join(", ")}.`);
  const medical = medicalSection(a.medical);
  if (medical) lines.push(medical);
  lines.push("Call the rider now. If you cannot reach them, call local emergency services and share the location.");
  return { subject: sos ? `SafeRide SOS: ${a.deviceName}` : `SafeRide CRASH ALERT: ${a.deviceName}`, lines };
}

/** Minimal HTML version of the message, with links and an unsubscribe footer. */
export function alertEmailHtml(lines: string[], unsubscribeUrl: string): string {
  const body = lines
    .map((l) => escapeHtml(l).replace(/(https:\/\/maps\.google\.com\/\?q=[0-9.,-]+)/g, '<a href="$1">$1</a>').replace(/\n/g, "<br>"))
    .map((l) => `<p>${l}</p>`)
    .join("\n");
  return `<!doctype html><html><body style="font-family:sans-serif;font-size:16px;line-height:1.4">
${body}
<hr><p style="font-size:12px;color:#666">You get these because the owner of this SafeRide device added you as an emergency contact. <a href="${escapeHtml(unsubscribeUrl)}">Stop these alerts</a>.</p>
</body></html>`;
}
