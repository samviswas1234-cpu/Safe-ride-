import { convexTest } from "convex-test";
import { beforeEach, describe, expect, test } from "vitest";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import schema from "./schema";
import { deletedDeviceId, GPS, seedDevice, type T } from "./testHelpers";

const modules = import.meta.glob("./**/*.*s");

let t: T;
let D1: Id<"devices">;
const alice = () => t.withIdentity({ subject: "user_alice" });
const bob = () => t.withIdentity({ subject: "user_bob" });
const device = () => t.run((ctx) => ctx.db.get(D1));
const RETENTION_ERROR = "Retention must be a whole number of days from 1 to 90.";

beforeEach(async () => {
  t = convexTest(schema, modules);
  D1 = await seedDevice(t, { ownerId: "user_alice" });
});

describe("devices.updateSettings", () => {
  test("owner can switch history on and set retention", async () => {
    expect(await alice().mutation(api.devices.updateSettings, { deviceId: D1, storeHistory: true, historyRetentionDays: 30 }))
      .toEqual({ success: true });
    expect(await device()).toMatchObject({ storeHistory: true, historyRetentionDays: 30 });
    // Fields that are left out stay as they were.
    await alice().mutation(api.devices.updateSettings, { deviceId: D1, storeHistory: false });
    expect(await device()).toMatchObject({ storeHistory: false, historyRetentionDays: 30 });
    await alice().mutation(api.devices.updateSettings, { deviceId: D1, historyRetentionDays: 1 });
    expect(await device()).toMatchObject({ storeHistory: false, historyRetentionDays: 1 });
  });

  test("retention must be a whole number from 1 to 90", async () => {
    for (const days of [0, 91, -1, 2.5, Number.NaN]) {
      const r = await alice().mutation(api.devices.updateSettings, { deviceId: D1, historyRetentionDays: days });
      expect(r).toEqual({ success: false, error: RETENTION_ERROR });
    }
    expect((await device())!.historyRetentionDays).toBe(7);
    for (const days of [1, 90]) {
      expect((await alice().mutation(api.devices.updateSettings, { deviceId: D1, historyRetentionDays: days })).success).toBe(true);
    }
    // A bad value changes nothing else in the same call.
    await alice().mutation(api.devices.updateSettings, { deviceId: D1, storeHistory: true, historyRetentionDays: 500 });
    expect((await device())!.storeHistory).toBe(false);
  });

  test("only the owner can change settings", async () => {
    expect(await bob().mutation(api.devices.updateSettings, { deviceId: D1, storeHistory: true }))
      .toEqual({ success: false, error: "Device not found." });
    expect(await t.mutation(api.devices.updateSettings, { deviceId: D1, storeHistory: true }))
      .toEqual({ success: false, error: "Sign in first." });
    expect(await alice().mutation(api.devices.updateSettings, { deviceId: "garbage", storeHistory: true }))
      .toEqual({ success: false, error: "Device not found." });
    expect(await alice().mutation(api.devices.updateSettings, { deviceId: await deletedDeviceId(t), storeHistory: true }))
      .toEqual({ success: false, error: "Device not found." });
    expect((await device())!.storeHistory).toBe(false);
  });
});

describe("queries never expose or throw for other callers", () => {
  beforeEach(async () => {
    await alice().mutation(api.devices.updateSettings, { deviceId: D1, storeHistory: true });
    await alice().mutation(api.telemetry.ingest, { deviceId: D1, telemetry: GPS });
    await alice().mutation(api.events.report, {
      deviceId: D1, event: { type: "event", event: "crash", id: 1, source: "impact" },
    });
  });

  test("the owner sees their data", async () => {
    expect(await alice().query(api.devices.mine, {})).toEqual({
      id: D1, display_name: "SafeRide classroom prototype", store_history: true, history_retention_days: 7,
    });
    expect(await alice().query(api.devices.status, { deviceId: D1 })).toMatchObject({
      fix: true, latitude: 8.7642, longitude: 78.1348, speed_kmph: 0.8, satellites: 7, hdop: 1.2,
      fix_age_ms: 450, firmware_version: "1.0.0",
    });
    expect(await alice().query(api.telemetry.history, { deviceId: D1 })).toHaveLength(1);
    expect(await alice().query(api.events.recent, { deviceId: D1 })).toHaveLength(1);
  });

  test("status is null before the first reading", async () => {
    const fresh = await seedDevice(t, { deviceCode: "SR-NEW", ownerId: "user_alice" });
    expect(await alice().query(api.devices.status, { deviceId: fresh })).toBeNull();
  });

  test("signed-out callers get null / []", async () => {
    expect(await t.query(api.devices.mine, {})).toBeNull();
    expect(await t.query(api.devices.status, { deviceId: D1 })).toBeNull();
    expect(await t.query(api.telemetry.history, { deviceId: D1 })).toEqual([]);
    expect(await t.query(api.events.recent, { deviceId: D1 })).toEqual([]);
  });

  test("other users get null / []", async () => {
    expect(await bob().query(api.devices.mine, {})).toBeNull();
    expect(await bob().query(api.devices.status, { deviceId: D1 })).toBeNull();
    expect(await bob().query(api.telemetry.history, { deviceId: D1 })).toEqual([]);
    expect(await bob().query(api.events.recent, { deviceId: D1 })).toEqual([]);
  });

  test("garbage and deleted ids get null / [] instead of throwing", async () => {
    const gone = await deletedDeviceId(t);
    for (const id of ["garbage", "", gone as string]) {
      expect(await alice().query(api.devices.status, { deviceId: id })).toBeNull();
      expect(await alice().query(api.telemetry.history, { deviceId: id })).toEqual([]);
      expect(await alice().query(api.events.recent, { deviceId: id })).toEqual([]);
    }
  });
});
