import { expect, test } from "vitest";
import { type SupabaseExport, toJsonl, toMs, transform, usersThatWillNotMove } from "./transform.ts";

const exp = (): SupabaseExport => ({
  exported_at: "2026-12-03T00:00:00Z",
  devices: [
    { id: "d1", device_code: "uno-1", display_name: "Mine", owner_user_id: "u1", is_active: true, firmware_version: "1.2.0",
      claimed_at: "2026-12-01T10:00:00.500Z", store_history: true, history_retention_days: 7, created_at: "2026-11-30T00:00:00Z" },
    { id: "d2", device_code: "uno-2", display_name: null, owner_user_id: null, is_active: true, firmware_version: null,
      claimed_at: null, store_history: false, history_retention_days: 7, created_at: "2026-11-30T00:00:00Z" },
  ],
  device_status: [{ device_id: "d1", fix: false, latitude: null, longitude: null, speed_kmph: null, satellites: 3, hdop: null,
    fix_age_ms: null, firmware_version: "1.2.0", received_at: "2026-12-02T00:00:00Z" }],
  gps_readings: [{ id: 42, device_id: "d1", latitude: 1.5, longitude: 2.5, speed_kmph: null, satellites: 6, hdop: 1.1,
    fix_age_ms: 300, recorded_at: "2026-12-02T00:00:01Z" }],
  emergency_events: [{ id: "e1", device_id: "d1", event_type: "crash", event_status: "cancelled", source: "impact", device_event_id: 7,
    latitude: null, longitude: null, speed_before: 60, speed_after: 0, peak_g: 5.5, cancelled_at: "2026-12-02T00:01:00Z", created_at: "2026-12-02T00:00:30Z" }],
  device_claim_codes: [{ id: "c1", device_id: "d2", code_hash: "abc", expires_at: "2027-01-01T00:00:00Z", used_at: null, created_at: "2026-12-01T00:00:00Z" }],
  users: [],
});
const map = new Map([["u1", "user_clerk1"]]);

test("toMs converts ISO to epoch ms and keeps null", () => {
  expect(toMs("2026-12-01T10:00:00.500Z")).toStrictEqual(Date.UTC(2026, 11, 1, 10, 0, 0, 500));
  expect(toMs(null)).toStrictEqual(null);
  expect(toMs("garbage")).toStrictEqual(null);
});

test("device rows: legacyId is the Supabase uuid, owner mapped, timestamps in ms, nulls omitted", () => {
  const { rows, expected } = transform(exp(), map);
  const d1 = rows.find((r) => r.kind === "device" && r.legacyId === "d1")!;
  expect(d1.row).toStrictEqual({
    owner_id: "user_clerk1", device_code: "uno-1", display_name: "Mine", is_active: true, firmware_version: "1.2.0",
    claimed_at_ms: Date.UTC(2026, 11, 1, 10, 0, 0, 500), store_history: true, history_retention_days: 7,
    created_at_ms: Date.UTC(2026, 10, 30),
  });
  const d2 = rows.find((r) => r.legacyId === "d2")!;
  expect("owner_id" in d2.row).toStrictEqual(false);
  expect("display_name" in d2.row).toStrictEqual(false);
  expect("claimed_at_ms" in d2.row).toStrictEqual(false);
  expect(expected).toStrictEqual({ devices: 2, deviceStatus: 1, gpsReadings: 1, emergencyEvents: 1, claimCodes: 1 });
});

test("status, reading, event, claimCode rows reference the device legacy id", () => {
  const { rows } = transform(exp(), map);
  const by = (k: string) => rows.find((r) => r.kind === k)!;
  expect(by("status").legacyId).toStrictEqual("d1");
  expect(by("status").row).toStrictEqual({ device_legacy_id: "d1", fix: false, satellites: 3, firmware_version: "1.2.0", received_at_ms: Date.UTC(2026, 11, 2) });
  expect(by("reading").legacyId).toStrictEqual("42");
  expect(by("reading").row.device_legacy_id).toStrictEqual("d1");
  expect("speed_kmph" in by("reading").row).toStrictEqual(false);
  expect(by("event").legacyId).toStrictEqual("e1");
  expect(by("event").row.device_legacy_id).toStrictEqual("d1");
  expect(by("event").row.cancelled_at_ms).toStrictEqual(Date.UTC(2026, 11, 2, 0, 1));
  expect("latitude" in by("event").row).toStrictEqual(false);
  expect(by("claimCode").row.device_legacy_id).toStrictEqual("d2");
  expect(by("claimCode").row.used_at_ms === undefined).toStrictEqual(true);
});

test("unmapped owner aborts (no rows) unless allowUnowned", () => {
  const e = exp();
  const aborted = transform(e, new Map());
  expect(aborted.unmappedOwners).toStrictEqual(["u1"]);
  expect(aborted.rows.length).toStrictEqual(0);

  const ok = transform(e, new Map(), { allowUnowned: true });
  expect(ok.unownedDeviceIds).toStrictEqual(["d1"]);
  const d1 = ok.rows.find((r) => r.legacyId === "d1")!;
  expect("owner_id" in d1.row).toStrictEqual(false);
  expect("claimed_at_ms" in d1.row).toStrictEqual(false);
  expect(ok.expected.devices).toStrictEqual(2);
});

test("children of devices missing from the export are skipped", () => {
  const e = exp();
  e.gps_readings.push({ ...e.gps_readings[0], id: 43, device_id: "ghost" });
  expect(transform(e, map).expected.gpsReadings).toStrictEqual(1);
});

test("toJsonl emits one JSON object per line; users filter explains why", () => {
  const { rows } = transform(exp(), map);
  const lines = toJsonl(rows).trim().split("\n");
  expect(lines.length).toStrictEqual(rows.length);
  expect(JSON.parse(lines[0]).kind).toStrictEqual("device");
  expect(usersThatWillNotMove([
    { id: "a", email: "a@x", email_confirmed: true, has_password: true },
    { id: "b", email: "b@x", email_confirmed: false, has_password: true },
    { id: "c", email: null, email_confirmed: true, has_password: false },
  ]).map((u) => [u.id, u.reasons])).toStrictEqual([["b", ["email not confirmed"]], ["c", ["no password"]]]);
});
