// The rider's emergency medical profile: input validation and what goes into alerts.
// Pure except loadMedicalInfo, which only reads.
import type { QueryCtx } from "../_generated/server";

export const BLOOD_GROUPS = ["A+", "A-", "B+", "B-", "AB+", "AB-", "O+", "O-", "Unknown"] as const;

/** Free-text fields: key, label used in error text, and the maximum length. */
const TEXT_FIELDS = [
  { key: "fullName", label: "Full name", max: 80, multiline: false },
  { key: "allergies", label: "Allergies", max: 300, multiline: true },
  { key: "conditions", label: "Conditions", max: 300, multiline: true },
  { key: "medications", label: "Medications", max: 300, multiline: true },
  { key: "emergencyNotes", label: "Emergency notes", max: 500, multiline: true },
] as const;

export type ProfileInput = {
  fullName?: string;
  bloodGroup?: string;
  allergies?: string;
  conditions?: string;
  medications?: string;
  emergencyNotes?: string;
  dateOfBirth?: string;
};
/** Validated fields to store: "" means clear (stored as unset by the caller). */
export type ProfilePatch = ProfileInput;

/** What alerts carry: only the non-empty fields. */
export type MedicalInfo = {
  fullName?: string;
  bloodGroup?: string;
  allergies?: string;
  conditions?: string;
  medications?: string;
  emergencyNotes?: string;
};

/** Trim, and drop control characters (newlines are kept in multi-line fields). */
function clean(raw: string, multiline: boolean): string {
  const text = multiline
    ? raw.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, "")
    : raw.replace(/\s*[\r\n\t]+\s*/g, " ").replace(/[\u0000-\u001f\u007f]/g, "");
  return text.trim();
}

/** YYYY-MM-DD that is a real calendar date, not in the future and not before 1900. */
export function isValidDateOfBirth(s: string, now = Date.now()): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(Date.UTC(y, mo - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== mo - 1 || date.getUTCDate() !== d) return false;
  return y >= 1900 && date.getTime() <= now;
}

/**
 * Validate the fields the caller sent (omitted fields stay omitted). Returns the cleaned
 * values, or an error message for the first bad field.
 */
export function parseProfileInput(input: ProfileInput, now = Date.now()): { ok: true; patch: ProfilePatch } | { ok: false; error: string } {
  const patch: ProfilePatch = {};
  for (const f of TEXT_FIELDS) {
    const raw = input[f.key];
    if (raw === undefined) continue;
    const text = clean(raw, f.multiline);
    if (text.length > f.max) return { ok: false, error: `${f.label} is too long (max ${f.max} characters).` };
    patch[f.key] = text;
  }
  if (input.bloodGroup !== undefined) {
    const g = input.bloodGroup.trim();
    if (g !== "" && !(BLOOD_GROUPS as readonly string[]).includes(g)) {
      return { ok: false, error: `Blood group must be one of ${BLOOD_GROUPS.join(", ")}.` };
    }
    patch.bloodGroup = g;
  }
  if (input.dateOfBirth !== undefined) {
    const d = input.dateOfBirth.trim();
    if (d !== "" && !isValidDateOfBirth(d, now)) {
      return { ok: false, error: "Date of birth must be a past date as YYYY-MM-DD." };
    }
    patch.dateOfBirth = d;
  }
  return { ok: true, patch };
}

/**
 * The owner's medical info for an alert, or null when there is none worth sending. Date of
 * birth is stored but not sent: responders do not need it and it identifies the rider.
 */
export async function loadMedicalInfo(ctx: Pick<QueryCtx, "db">, ownerId: string | undefined): Promise<MedicalInfo | null> {
  if (!ownerId) return null;
  const p = await ctx.db.query("riderProfiles").withIndex("by_owner", (q) => q.eq("ownerId", ownerId)).unique();
  if (!p) return null;
  const info: MedicalInfo = {};
  for (const key of ["fullName", "bloodGroup", "allergies", "conditions", "medications", "emergencyNotes"] as const) {
    const value = p[key]?.trim();
    if (value) info[key] = value;
  }
  return Object.keys(info).length ? info : null;
}
