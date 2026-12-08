import { convexTest } from "convex-test";
import { beforeEach, describe, expect, test } from "vitest";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import schema from "./schema";
import { DAY, deletedDeviceId, GPS, seedDevice, type T, type TI, wire } from "./testHelpers";

const modules = import.meta.glob("./**/*.*s");

let t: T;
let D1: Id<"devices">;
const alice = () => t.withIdentity({ subject: "user_alice" });
const bob = () => t.withIdentity({ subject: "user_bob" });

async function reset(device = {}) {
  t = convexTest(schema, modules);
  D1 = await seedDevice(t, { ownerId: "user_alice", ...device });
}
const statuses = () => t.run((ctx) => ctx.db.query("deviceStatus").collect());
const readings = () => t.run((ctx) => ctx.db.query("gpsReadings").collect());
const device = () => t.run((ctx) => ctx.db.get(D1));
const send = (telemetry: unknown, who: () => TI = alice, deviceId: string = D1) =>
  who().mutation(api.telemetry.ingest, wire({ deviceId, telemetry }));
async function rejected(r: { success: boolean; error?: string }) {
  expect(r.success).toBe(false);
  expect(r.error).toBeTruthy();
  expect(await statuses()).toHaveLength(0);
}

beforeEach(() => reset());

describe("telemetry.ingest", () => {
  test("auth: signed-out and bad device_id rejected", async () => {
    const none = await t.mutation(api.telemetry.ingest, { deviceId: D1, telemetry: GPS });
    expect(none).toEqual({ success: false, error: "Sign in first." });
    await rejected(none);
    const bad = await send(GPS, alice, "not-a-uuid");
    expect(bad).toEqual({ success: false, error: "Device not found." });
    await rejected(bad);
  });

  test("not owner / unknown device / unowned device rejected", async () => {
    const other = await send(GPS, bob);
    expect(other).toEqual({ success: false, error: "Device not found." });
    await rejected(other);
    await rejected(await send(GPS, alice, await deletedDeviceId(t)));
    await reset({ ownerId: undefined });
    await rejected(await send(GPS));
  });

  test("inactive device rejected", async () => {
    await reset({ isActive: false });
    const r = await send(GPS);
    expect(r).toEqual({ success: false, error: "This device is inactive." });
    await rejected(r);
  });

  test("invalid type rejected", async () => {
    await rejected(await send({ ...GPS, type: "status", status: "boot" }));
    await rejected(await send({ ...GPS, type: undefined }));
    await rejected(await send("nope"));
    await rejected(await send(undefined));
  });

  test("bad coordinates and numbers rejected", async () => {
    expect(await send({ ...GPS, lat: 91 })).toEqual({ success: false, error: "Invalid lat." });
    expect(await send({ ...GPS, lon: -181 })).toEqual({ success: false, error: "Invalid lon." });
    await rejected(await send({ ...GPS, lat: undefined }));
    await rejected(await send({ ...GPS, lat: "8.7" }));
    await rejected(await send({ ...GPS, lat: null }));
    expect(await send({ ...GPS, fix: "true" })).toEqual({ success: false, error: "fix must be true or false." });
    await rejected(await send({ ...GPS, speed_kmph: -1 }));
    await rejected(await send({ ...GPS, satellites: 2.5 }));
    await rejected(await send({ ...GPS, hdop: -0.1 }));
    expect(await send({ ...GPS, fw: "x".repeat(33) })).toEqual({ success: false, error: "Invalid fw." });
  });

  test("simulated readings are rejected and nothing is stored", async () => {
    await reset({ storeHistory: true });
    for (const tel of [GPS, { ...GPS, fix: false, satellites: 0 }]) {
      const r = await send({ ...tel, sats_view: 9, sim: true });
      expect(r).toEqual({ success: false, error: "Simulated readings are not stored." });
    }
    expect(await statuses()).toHaveLength(0);
    expect(await readings()).toHaveLength(0);
    expect((await device())!.firmwareVersion).toBeUndefined();
    await rejected(await send({ ...GPS, sim: "true" })); // sim must be a boolean
    // An explicit sim:false is a real reading.
    expect((await send({ ...GPS, sim: false })).success).toBe(true);
  });

  test("sats_view is accepted when valid and rejected when not", async () => {
    expect((await send({ ...GPS, sats_view: 9 })).success).toBe(true);
    expect("sats_view" in (await statuses())[0]).toBe(false); // validated, not stored
    expect((await send({ ...GPS, sats_view: null })).success).toBe(true);
    expect((await send({ ...GPS, sats_view: 0 })).success).toBe(true);
    await reset();
    await rejected(await send({ ...GPS, sats_view: -1 }));
    await rejected(await send({ ...GPS, sats_view: 2.5 }));
    await rejected(await send({ ...GPS, sats_view: "9" }));
  });

  test("valid fix updates status and firmware_version", async () => {
    const before = Date.now();
    const r = await send({ ...GPS, extra: "ignored" });
    expect(r.success).toBe(true);
    expect(r).toMatchObject({ fix: true, stored_history: false });
    const ok = r as { received_at: number };
    expect(ok.received_at).toBeTypeOf("number"); // ms since the epoch, not an ISO string
    expect(ok.received_at).toBeGreaterThanOrEqual(before);
    expect(ok.received_at).toBeLessThanOrEqual(Date.now());
    const s = (await statuses())[0];
    expect(s).toMatchObject({
      deviceId: D1, fix: true, latitude: 8.7642, longitude: 78.1348, speedKmph: 0.8,
      satellites: 7, hdop: 1.2, fixAgeMs: 450, firmwareVersion: "1.0.0",
    });
    expect(s.receivedAt).toBeGreaterThanOrEqual(before);
    expect("extra" in s).toBe(false);
    expect((await device())!.firmwareVersion).toBe("1.0.0");
    await send({ ...GPS, lat: 9 });
    const rows = await statuses();
    expect(rows).toHaveLength(1); // one row per device
    expect(rows[0].latitude).toBe(9);
  });

  test("fix=false stores no coordinates", async () => {
    const r = await send({
      device: "SafeRide-ESP32", fw: "1.0.0", type: "gps", fix: false, satellites: 0, hdop: null, age_ms: null, lat: 8.7, lon: 78.1,
    });
    expect(r).toMatchObject({ success: true, fix: false });
    const s = (await statuses())[0];
    expect(s.fix).toBe(false);
    expect(s.latitude).toBeUndefined();
    expect(s.longitude).toBeUndefined();
    expect(s.speedKmph).toBeUndefined();
    expect(s.hdop).toBeUndefined();
    expect(s.satellites).toBe(0);
  });

  test("stale fix (age_ms 5000) is downgraded to fix=false without coordinates", async () => {
    await reset({ storeHistory: true });
    const r = await send({ ...GPS, age_ms: 5000 });
    expect(r).toMatchObject({ success: true, fix: false, stored_history: false });
    const s = (await statuses())[0];
    expect(s.fix).toBe(false);
    expect(s.latitude).toBeUndefined();
    expect(s.fixAgeMs).toBe(5000);
    expect(await readings()).toHaveLength(0);
    expect(await send({ ...GPS, age_ms: 2000 })).toMatchObject({ fix: true }); // boundary is still fresh
  });

  test("storeHistory=false writes no gpsReadings", async () => {
    await send(GPS);
    expect(await readings()).toHaveLength(0);
  });

  test("storeHistory=true writes history and prunes old rows", async () => {
    await reset({ storeHistory: true, historyRetentionDays: 7 });
    const other = await seedDevice(t, { deviceCode: "SR-OTHER" });
    const [oldId, recentId, otherId] = await t.run(async (ctx) => [
      await ctx.db.insert("gpsReadings", { deviceId: D1, latitude: 1, longitude: 1, recordedAt: Date.now() - 8 * DAY }),
      await ctx.db.insert("gpsReadings", { deviceId: D1, latitude: 2, longitude: 2, recordedAt: Date.now() - 6 * DAY }),
      await ctx.db.insert("gpsReadings", { deviceId: other, latitude: 3, longitude: 3, recordedAt: Date.now() - 8 * DAY }),
    ]);
    const r = await send(GPS);
    expect(r).toMatchObject({ stored_history: true });
    const rows = await readings();
    expect(rows).toHaveLength(3); // old row of this device pruned, new row added
    const row = rows.find((x) => x.latitude === 8.7642)!;
    expect(row).toMatchObject({ deviceId: D1, longitude: 78.1348, speedKmph: 0.8, satellites: 7, hdop: 1.2, fixAgeMs: 450 });
    expect(row.recordedAt).toBeTypeOf("number");
    expect(rows.some((x) => x._id === otherId)).toBe(true); // other device's old row untouched
    expect(rows.some((x) => x._id === recentId)).toBe(true);
    expect(rows.some((x) => x._id === oldId)).toBe(false);
  });

  test("inline prune is capped at 20 rows per call", async () => {
    await reset({ storeHistory: true, historyRetentionDays: 1 });
    await t.run(async (ctx) => {
      for (let i = 0; i < 25; i++) {
        await ctx.db.insert("gpsReadings", { deviceId: D1, latitude: 1, longitude: 1, recordedAt: Date.now() - 5 * DAY - i });
      }
    });
    await send(GPS);
    expect(await readings()).toHaveLength(25 - 20 + 1);
  });

  test("a reading captured more than 5 s ago is rejected and not stored", async () => {
    await reset({ storeHistory: true });
    const stale = await alice().mutation(api.telemetry.ingest, { deviceId: D1, telemetry: GPS, capturedAt: Date.now() - 6000 });
    expect(stale).toEqual({ success: false, error: "Reading is too old to store." });
    expect(await statuses()).toHaveLength(0);
    expect(await readings()).toHaveLength(0);
    const fresh = await alice().mutation(api.telemetry.ingest, { deviceId: D1, telemetry: GPS, capturedAt: Date.now() - 1000 });
    expect(fresh.success).toBe(true);
    expect(await statuses()).toHaveLength(1);
  });

  test("history returns newest first and respects limit", async () => {
    await reset({ storeHistory: true });
    await t.run(async (ctx) => {
      for (let i = 0; i < 5; i++) {
        await ctx.db.insert("gpsReadings", { deviceId: D1, latitude: i, longitude: 0, recordedAt: Date.now() - (5 - i) * 1000 });
      }
    });
    const all = await alice().query(api.telemetry.history, { deviceId: D1 });
    expect(all.map((r) => r.latitude)).toEqual([4, 3, 2, 1, 0]);
    const two = await alice().query(api.telemetry.history, { deviceId: D1, limit: 2 });
    expect(two.map((r) => r.latitude)).toEqual([4, 3]);
  });
});
