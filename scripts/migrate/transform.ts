// Pure transformation: Supabase export JSON -> Convex legacyImport staging rows.
// Row format is documented in frontend/convex/migrations.ts. No I/O here, so it is unit-tested.

export type Iso = string | null;
export type ExportDevice = {
  id: string; device_code: string; display_name: string | null; owner_user_id: string | null;
  is_active: boolean; firmware_version: string | null; claimed_at: Iso;
  store_history: boolean; history_retention_days: number; created_at: Iso;
};
export type ExportStatus = {
  device_id: string; fix: boolean; latitude: number | null; longitude: number | null;
  speed_kmph: number | null; satellites: number | null; hdop: number | null;
  fix_age_ms: number | null; firmware_version: string | null; received_at: Iso;
};
export type ExportReading = {
  id: number | string; device_id: string; latitude: number; longitude: number;
  speed_kmph: number | null; satellites: number | null; hdop: number | null;
  fix_age_ms: number | null; recorded_at: Iso;
};
export type ExportEvent = {
  id: string; device_id: string; event_type: string; event_status: string; source: string | null;
  device_event_id: number | null; latitude: number | null; longitude: number | null;
  speed_before: number | null; speed_after: number | null; peak_g: number | null;
  cancelled_at: Iso; created_at: Iso;
};
export type ExportClaimCode = {
  id: string; device_id: string; code_hash: string; expires_at: Iso; used_at: Iso; created_at: Iso;
};
export type ExportUser = { id: string; email: string | null; email_confirmed: boolean; has_password: boolean };
export type SupabaseExport = {
  exported_at: string;
  devices: ExportDevice[];
  device_status: ExportStatus[];
  gps_readings: ExportReading[];
  emergency_events: ExportEvent[];
  device_claim_codes: ExportClaimCode[];
  users: ExportUser[];
};

export type StagingRow = { kind: "device" | "status" | "reading" | "event" | "claimCode"; legacyId: string; row: Record<string, unknown> };
export type ExpectedCounts = { devices: number; deviceStatus: number; gpsReadings: number; emergencyEvents: number; claimCodes: number };

/** ISO timestamp -> epoch ms; null/undefined/invalid stays null. */
export function toMs(iso: string | null | undefined): number | null {
  if (iso === null || iso === undefined) return null;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? null : ms;
}

/** Drop null/undefined keys: "null -> omitted" (migrations.ts also tolerates nulls). */
function compact(o: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== null && v !== undefined));
}

export type TransformResult = {
  rows: StagingRow[];
  expected: ExpectedCounts;
  /** Supabase owner uuids with no Clerk user. */
  unmappedOwners: string[];
  /** Devices that will import without an owner because of an unmapped owner (only with allowUnowned). */
  unownedDeviceIds: string[];
};

export function transform(
  exp: SupabaseExport,
  ownerMap: ReadonlyMap<string, string>,
  opts: { allowUnowned?: boolean } = {},
): TransformResult {
  const unmapped = new Set<string>();
  for (const d of exp.devices) if (d.owner_user_id && !ownerMap.has(d.owner_user_id)) unmapped.add(d.owner_user_id);
  const unmappedOwners = [...unmapped].sort();
  const expected: ExpectedCounts = { devices: 0, deviceStatus: 0, gpsReadings: 0, emergencyEvents: 0, claimCodes: 0 };
  if (unmapped.size > 0 && !opts.allowUnowned) return { rows: [], expected, unmappedOwners, unownedDeviceIds: [] };

  const rows: StagingRow[] = [];
  const unownedDeviceIds: string[] = [];
  const deviceIds = new Set<string>();

  for (const d of exp.devices) {
    const ownerId = d.owner_user_id ? ownerMap.get(d.owner_user_id) : undefined;
    if (d.owner_user_id && !ownerId) unownedDeviceIds.push(d.id);
    deviceIds.add(d.id);
    rows.push({
      kind: "device", legacyId: d.id,
      row: compact({
        owner_id: ownerId, device_code: d.device_code, display_name: d.display_name, is_active: d.is_active,
        firmware_version: d.firmware_version,
        claimed_at_ms: ownerId ? toMs(d.claimed_at) : null, // an unowned device is not "claimed"
        store_history: d.store_history, history_retention_days: d.history_retention_days,
        created_at_ms: toMs(d.created_at),
      }),
    });
    expected.devices++;
  }

  // Child rows whose device is not in the export are skipped (cannot be referenced).
  for (const s of exp.device_status) {
    if (!deviceIds.has(s.device_id)) continue;
    rows.push({
      kind: "status", legacyId: s.device_id, // one status row per device
      row: compact({
        device_legacy_id: s.device_id, fix: s.fix, latitude: s.latitude, longitude: s.longitude,
        speed_kmph: s.speed_kmph, satellites: s.satellites, hdop: s.hdop, fix_age_ms: s.fix_age_ms,
        firmware_version: s.firmware_version, received_at_ms: toMs(s.received_at),
      }),
    });
    expected.deviceStatus++;
  }
  for (const r of exp.gps_readings) {
    if (!deviceIds.has(r.device_id)) continue;
    rows.push({
      kind: "reading", legacyId: String(r.id),
      row: compact({
        device_legacy_id: r.device_id, latitude: r.latitude, longitude: r.longitude, speed_kmph: r.speed_kmph,
        satellites: r.satellites, hdop: r.hdop, fix_age_ms: r.fix_age_ms, recorded_at_ms: toMs(r.recorded_at),
      }),
    });
    expected.gpsReadings++;
  }
  for (const e of exp.emergency_events) {
    if (!deviceIds.has(e.device_id)) continue;
    rows.push({
      kind: "event", legacyId: e.id,
      row: compact({
        device_legacy_id: e.device_id, event_type: e.event_type, event_status: e.event_status, source: e.source,
        device_event_id: e.device_event_id, latitude: e.latitude, longitude: e.longitude,
        speed_before: e.speed_before, speed_after: e.speed_after, peak_g: e.peak_g,
        cancelled_at_ms: toMs(e.cancelled_at), created_at_ms: toMs(e.created_at),
      }),
    });
    expected.emergencyEvents++;
  }
  for (const c of exp.device_claim_codes) {
    if (!deviceIds.has(c.device_id)) continue;
    rows.push({
      kind: "claimCode", legacyId: c.id,
      row: compact({
        device_legacy_id: c.device_id, code_hash: c.code_hash, expires_at_ms: toMs(c.expires_at),
        used_at_ms: toMs(c.used_at), created_at_ms: toMs(c.created_at),
      }),
    });
    expected.claimCodes++;
  }
  return { rows, expected, unmappedOwners, unownedDeviceIds };
}

export const toJsonl = (rows: StagingRow[]) => rows.map((r) => JSON.stringify(r)).join("\n") + (rows.length ? "\n" : "");

/** Users that Clerk's importer should skip: unconfirmed email or no password. */
export function usersThatWillNotMove(users: ExportUser[]) {
  return users.filter((u) => !u.email_confirmed || !u.has_password).map((u) => ({
    id: u.id, email: u.email, reasons: [...(!u.email_confirmed ? ["email not confirmed"] : []), ...(!u.has_password ? ["no password"] : [])],
  }));
}
