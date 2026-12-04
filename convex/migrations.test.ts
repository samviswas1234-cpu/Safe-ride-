import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "./_generated/api";
import schema from "./schema";
import type { T } from "./testHelpers";

const modules = import.meta.glob("./**/*.*s");

let t: T;
const drain = () => t.finishAllScheduledFunctions(vi.runAllTimers);
const NOW = 1_800_000_000_000;

type Kind = "device" | "status" | "reading" | "event" | "claimCode";
const stage = (kind: Kind, legacyId: string, row: Record<string, unknown>) =>
  t.run((ctx) => ctx.db.insert("legacyImport", { kind, legacyId, row }));

async function stageAll(readings = 3) {
  // Staged out of dependency order on purpose.
  await stage("claimCode", "c1", { device_legacy_id: "d1", code_hash: "h".repeat(64), expires_at_ms: NOW + 1e6, used_at_ms: null, created_at_ms: NOW });
  await stage("event", "e1", {
    device_legacy_id: "d1", event_type: "crash", event_status: "cancelled", source: "gps_decel", device_event_id: 3,
    latitude: 8.7, longitude: 78.1, speed_before: 60, speed_after: 1, peak_g: null, cancelled_at_ms: NOW - 500, created_at_ms: NOW - 1000,
  });
  await stage("event", "e2", {
    device_legacy_id: "d1", event_type: "manual_test", event_status: "test", source: null, device_event_id: null,
    latitude: null, longitude: null, speed_before: null, speed_after: null, peak_g: null, cancelled_at_ms: null, created_at_ms: NOW - 1000,
  });
  for (let i = 0; i < readings; i++) {
    await stage("reading", `r${i}`, {
      device_legacy_id: "d1", latitude: 8.7 + i, longitude: 78.1, speed_kmph: null, satellites: 7, hdop: 1.2, fix_age_ms: 100, recorded_at_ms: NOW - i * 1000,
    });
  }
  await stage("status", "s1", {
    device_legacy_id: "d1", fix: true, latitude: 8.7, longitude: 78.1, speed_kmph: 0.8, satellites: 7, hdop: 1.2, fix_age_ms: 450,
    firmware_version: "1.0.0", received_at_ms: NOW,
  });
  await stage("device", "d1", {
    owner_id: "user_alice", device_code: "SR-DEMO-001", display_name: "Demo", is_active: true, firmware_version: "1.0.0",
    claimed_at_ms: NOW - 5000, store_history: true, history_retention_days: 30, created_at_ms: NOW - 9000,
  });
  await stage("device", "d2", {
    owner_id: null, device_code: "SR-DEMO-002", display_name: null, is_active: false, firmware_version: null,
    claimed_at_ms: null, store_history: false, history_retention_days: 7, created_at_ms: NOW - 9000,
  });
  await stage("reading", "orphan", { device_legacy_id: "nope", latitude: 1, longitude: 1, recorded_at_ms: NOW });
}

beforeEach(() => {
  vi.useFakeTimers();
  t = convexTest(schema, modules);
});
afterEach(() => {
  vi.useRealTimers();
});

describe("migrations", () => {
  test("apply maps legacy rows in dependency order", async () => {
    await stageAll();
    await t.mutation(internal.migrations.apply, {});
    await drain();

    const dev = (await t.run((ctx) => ctx.db.query("devices").withIndex("by_legacy_id", (q) => q.eq("legacyId", "d1")).unique()))!;
    expect(dev).toMatchObject({
      deviceCode: "SR-DEMO-001", displayName: "Demo", ownerId: "user_alice", isActive: true, firmwareVersion: "1.0.0",
      claimedAt: NOW - 5000, storeHistory: true, historyRetentionDays: 30, createdAt: NOW - 9000,
    });
    const d2 = (await t.run((ctx) => ctx.db.query("devices").withIndex("by_legacy_id", (q) => q.eq("legacyId", "d2")).unique()))!;
    expect(d2).toMatchObject({ displayName: "SafeRide device", isActive: false });
    expect(d2.ownerId).toBeUndefined();

    // The migrated device works through the public API for its owner.
    const alice = t.withIdentity({ subject: "user_alice" });
    expect(await alice.query(api.devices.mine, {})).toMatchObject({ id: dev._id, store_history: true, history_retention_days: 30 });
    expect(await alice.query(api.devices.status, { deviceId: dev._id })).toMatchObject({ fix: true, latitude: 8.7, received_at: NOW });
    expect(await alice.query(api.telemetry.history, { deviceId: dev._id })).toHaveLength(3);
    const events = await alice.query(api.events.recent, { deviceId: dev._id });
    expect(events).toHaveLength(2);
    expect(events.find((e) => e.device_event_id === 3)).toMatchObject({
      event_status: "cancelled", cancelled_at: NOW - 500, peak_g: null, speed_before: 60,
    });
    const code = (await t.run((ctx) => ctx.db.query("claimCodes").first()))!;
    expect(code).toMatchObject({ deviceId: dev._id, codeHash: "h".repeat(64), expiresAt: NOW + 1e6 });
    expect(code.usedAt).toBeUndefined();
  });

  test("apply is idempotent: a second run leaves the same counts", async () => {
    await stageAll();
    await t.mutation(internal.migrations.apply, {});
    await drain();
    const first = await t.query(internal.migrations.counts, {});
    expect(first).toMatchObject({
      devices: 2, deviceStatus: 1, gpsReadings: 3, emergencyEvents: 2, claimCodes: 1, pairingAttempts: 0,
      legacyImport: { device: 2, status: 1, reading: 4, event: 2, claimCode: 1 },
    });

    await t.mutation(internal.migrations.apply, {});
    await drain();
    expect(await t.query(internal.migrations.counts, {})).toEqual(first);
  });

  test("pages through more rows than one page and reports each page", async () => {
    await stage("device", "d1", { owner_id: "user_alice", device_code: "SR-DEMO-001", created_at_ms: NOW });
    for (let i = 0; i < 250; i++) {
      await stage("reading", `r${i}`, { device_legacy_id: "d1", latitude: 1, longitude: 1, recorded_at_ms: NOW - i });
    }
    const first = await t.mutation(internal.migrations.apply, {});
    expect(first).toMatchObject({ phase: "device", inserted: 1, done: false });
    await drain();
    expect((await t.query(internal.migrations.counts, {})).gpsReadings).toBe(250);
  });

  test("clearStaging empties the staging table only", async () => {
    await stageAll();
    await t.mutation(internal.migrations.apply, {});
    await drain();
    await t.mutation(internal.migrations.clearStaging, {});
    await drain();
    const c = await t.query(internal.migrations.counts, {});
    expect(c.legacyImport).toEqual({ device: 0, status: 0, reading: 0, event: 0, claimCode: 0 });
    expect(c.devices).toBe(2);
    expect(c.gpsReadings).toBe(3);
  });

  test("a device that already exists under the same code is adopted, not duplicated", async () => {
    await t.mutation(internal.admin.createDevice, { deviceCode: "SR-DEMO-001" });
    await stage("device", "d1", { owner_id: "user_alice", device_code: "SR-DEMO-001", created_at_ms: NOW });
    await stage("reading", "r1", { device_legacy_id: "d1", latitude: 1, longitude: 1, recorded_at_ms: NOW });
    await t.mutation(internal.migrations.apply, {});
    await drain();
    const c = await t.query(internal.migrations.counts, {});
    expect(c.devices).toBe(1);
    expect(c.gpsReadings).toBe(1);
  });
});
