import { createHash, createHmac } from "node:crypto";
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import schema from "./schema";
import { CODE, CRASH, GPS, seedCode, seedDevice, type T } from "./testHelpers";

const modules = import.meta.glob("./**/*.*s");

let t: T;
let D1: Id<"devices">;
const alice = () => t.withIdentity({ subject: "user_alice" });
const bob = () => t.withIdentity({ subject: "user_bob" });
const drain = () => t.finishAllScheduledFunctions(vi.runAllTimers);
const sha = (c: string) => createHash("sha256").update(c, "utf8").digest("hex");
const device = (id: Id<"devices"> = D1) => t.run((ctx) => ctx.db.get(id));

beforeEach(async () => {
  vi.useFakeTimers();
  t = convexTest(schema, modules);
  D1 = await seedDevice(t, { ownerId: "user_alice" });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("devices.list", () => {
  test("returns every owned device, oldest first, and nothing for anyone else", async () => {
    const second = await seedDevice(t, { deviceCode: "SR-TWO", displayName: "Second", ownerId: "user_alice", claimedAt: 5 });
    await seedDevice(t, { deviceCode: "SR-BOB", ownerId: "user_bob" });
    await seedDevice(t, { deviceCode: "SR-FREE" });

    const rows = await alice().query(api.devices.list, {});
    expect(rows.map((d) => d.id)).toEqual([D1, second]);
    expect(rows[1]).toEqual({
      id: second, device_code: "SR-TWO", display_name: "Second", is_active: true,
      store_history: false, history_retention_days: 7, claimed_at: 5,
    });
    expect((await bob().query(api.devices.list, {})).map((d) => d.device_code)).toEqual(["SR-BOB"]);
    expect(await t.query(api.devices.list, {})).toEqual([]);
    expect(await t.withIdentity({ subject: "user_nobody" }).query(api.devices.list, {})).toEqual([]);
  });

  test("mine is the first of them, with the same shape as before", async () => {
    await seedDevice(t, { deviceCode: "SR-TWO", ownerId: "user_alice" });
    expect(await alice().query(api.devices.mine, {})).toEqual({
      id: D1, display_name: "SafeRide classroom prototype", store_history: false, history_retention_days: 7,
    });
  });

  test("every per-device function works for each owned device", async () => {
    const second = await seedDevice(t, { deviceCode: "SR-TWO", ownerId: "user_alice" });
    for (const id of [D1, second]) {
      expect((await alice().mutation(api.telemetry.ingest, { deviceId: id, telemetry: GPS })).success).toBe(true);
      expect(await alice().query(api.devices.status, { deviceId: id })).toMatchObject({ fix: true });
    }
  });
});

type Counted = "gpsReadings" | "emergencyEvents" | "alertDeliveries" | "alertContacts" | "claimCodes" | "deviceStatus";

describe("devices.release", () => {
  /** Alice's device with everything an owner can leave on it. Returns its upload token. */
  async function populate() {
    await alice().mutation(api.devices.updateSettings, { deviceId: D1, storeHistory: true, historyRetentionDays: 30 });
    await alice().mutation(api.telemetry.ingest, { deviceId: D1, telemetry: GPS });
    await alice().mutation(api.events.report, { deviceId: D1, event: CRASH });
    const issued = await alice().mutation(api.devices.issueUploadToken, { deviceId: D1 });
    await seedCode(t, D1, sha(CODE));
    await t.run(async (ctx) => {
      const contactId = await ctx.db.insert("alertContacts", {
        deviceId: D1, channel: "email", email: "mum@example.com", status: "active", unsubscribeToken: "u", createdAt: Date.now(),
      });
      await ctx.db.insert("alertDeliveries", { deviceId: D1, contactId, channel: "email", kind: "test", ok: true, at: Date.now() });
    });
    return (issued as { token: string }).token;
  }
  const count = (table: Counted) =>
    t.run(async (ctx) => (await ctx.db.query(table).collect()).filter((r) => r.deviceId === D1).length);

  test("unlinks the device and wipes what the owner left on it", async () => {
    await populate();
    expect(await alice().mutation(api.devices.release, { deviceId: D1 })).toEqual({ success: true });
    await drain();

    const d = (await device())!;
    expect(d.ownerId).toBeUndefined();
    expect(d.claimedAt).toBeUndefined();
    expect(d).toMatchObject({ storeHistory: false, historyRetentionDays: 7 });
    for (const table of ["gpsReadings", "emergencyEvents", "alertDeliveries", "alertContacts", "claimCodes", "deviceStatus"] as const) {
      expect(await count(table), table).toBe(0);
    }
    expect(await alice().query(api.devices.list, {})).toEqual([]);
    expect(await alice().query(api.devices.mine, {})).toBeNull();
    expect(await alice().query(api.devices.status, { deviceId: D1 })).toBeNull();
  });

  test("the old upload token stops working", async () => {
    const token = await populate();
    await alice().mutation(api.devices.release, { deviceId: D1 });
    const r = await t.fetch("/device/telemetry", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(GPS),
    });
    expect(r.status).toBe(401);
  });

  test("the next owner starts clean, and a quick re-pairing keeps the new owner's data", async () => {
    await populate();
    await alice().mutation(api.devices.release, { deviceId: D1 });
    vi.advanceTimersByTime(1000);

    const { code } = await t.mutation(internal.admin.issueClaimCode, { deviceCode: "SR-DEMO-001" });
    expect((await bob().mutation(api.devices.claim, { code })).success).toBe(true);
    await bob().mutation(api.devices.updateSettings, { deviceId: D1, storeHistory: true });
    await bob().mutation(api.telemetry.ingest, { deviceId: D1, telemetry: GPS });
    await drain();

    expect(await bob().query(api.events.recent, { deviceId: D1 })).toEqual([]);
    expect(await bob().query(api.alerts.contacts, { deviceId: D1 })).toEqual([]);
    expect(await bob().query(api.telemetry.history, { deviceId: D1 })).toHaveLength(1);   // his own reading only
    expect(await bob().query(api.devices.status, { deviceId: D1 })).toMatchObject({ fix: true });
  });

  test("a pairing code issued before the release cannot be used afterwards", async () => {
    await seedCode(t, D1, sha(CODE));
    await alice().mutation(api.devices.release, { deviceId: D1 });
    expect(await bob().mutation(api.devices.claim, { code: CODE }))
      .toEqual({ success: false, error: "Pairing code is invalid, expired, or already used." });
  });

  test("only the owner can release, and only once", async () => {
    expect(await bob().mutation(api.devices.release, { deviceId: D1 })).toEqual({ success: false, error: "Device not found." });
    expect(await t.mutation(api.devices.release, { deviceId: D1 })).toEqual({ success: false, error: "Sign in first." });
    expect(await alice().mutation(api.devices.release, { deviceId: "garbage" })).toEqual({ success: false, error: "Device not found." });
    expect((await device())!.ownerId).toBe("user_alice");
    expect((await alice().mutation(api.devices.release, { deviceId: D1 })).success).toBe(true);
    expect(await alice().mutation(api.devices.release, { deviceId: D1 })).toEqual({ success: false, error: "Device not found." });
  });

  test("admin.releaseDevice wipes the same things", async () => {
    await populate();
    await t.mutation(internal.admin.releaseDevice, { deviceCode: "SR-DEMO-001" });
    await drain();
    for (const table of ["gpsReadings", "emergencyEvents", "alertContacts", "claimCodes", "deviceStatus"] as const) {
      expect(await count(table), table).toBe(0);
    }
    expect((await device())!.ownerId).toBeUndefined();
  });

  test("purge works in pages when a lot of history is left", async () => {
    await t.run(async (ctx) => {
      for (let i = 0; i < 1200; i++) {
        await ctx.db.insert("gpsReadings", { deviceId: D1, latitude: 1, longitude: 2, recordedAt: Date.now() - i - 1 });
      }
    });
    await alice().mutation(api.devices.release, { deviceId: D1 });
    await drain();
    expect(await count("gpsReadings")).toBe(0);
  });
});

describe("Bluetooth link check", () => {
  /** What the firmware computes for `prove(<nonce>)`. */
  const answer = (token: string, nonce: string) => createHmac("sha256", sha(token)).update(nonce).digest("hex");
  const issue = async () => ((await alice().mutation(api.devices.issueUploadToken, { deviceId: D1 })) as { token: string }).token;
  const challenge = async () =>
    (await alice().mutation(api.devices.linkChallenge, { deviceId: D1 })) as { success: true; nonce: string; expires_at: number };

  test("a device that holds the token proves it is this device", async () => {
    const token = await issue();
    const c = await challenge();
    expect(c.success).toBe(true);
    expect(c.nonce).toMatch(/^[0-9a-f]{32}$/);
    expect(c.expires_at - Date.now()).toBeGreaterThanOrEqual(2 * 60_000 - 1000);
    expect(c.expires_at - Date.now()).toBeLessThanOrEqual(2 * 60_000 + 1000);
    expect(await alice().mutation(api.devices.verifyLink, { deviceId: D1, proof: answer(token, c.nonce) }))
      .toEqual({ success: true, device_id: D1, verified: true });
  });

  test("the proof is accepted in upper case and with surrounding spaces", async () => {
    const token = await issue();
    const c = await challenge();
    const r = await alice().mutation(api.devices.verifyLink, { deviceId: D1, proof: ` ${answer(token, c.nonce).toUpperCase()} ` });
    expect(r.success).toBe(true);
  });

  test("a device with another device's token fails", async () => {
    await issue();
    const c = await challenge();
    expect(await alice().mutation(api.devices.verifyLink, { deviceId: D1, proof: answer("ab".repeat(32), c.nonce) }))
      .toEqual({ success: false, error: "That Bluetooth device could not prove it is this device." });
  });

  test("a challenge is single use, even after a wrong answer", async () => {
    const token = await issue();
    const c = await challenge();
    const bad = await alice().mutation(api.devices.verifyLink, { deviceId: D1, proof: "0".repeat(64) });
    expect(bad.success).toBe(false);
    expect(await alice().mutation(api.devices.verifyLink, { deviceId: D1, proof: answer(token, c.nonce) }))
      .toEqual({ success: false, error: "Ask for a new challenge first." });
    // A fresh challenge works again.
    const c2 = await challenge();
    expect(c2.nonce).not.toBe(c.nonce);
    expect((await alice().mutation(api.devices.verifyLink, { deviceId: D1, proof: answer(token, c2.nonce) })).success).toBe(true);
  });

  test("a proof cannot be replayed on a later challenge", async () => {
    const token = await issue();
    const c = await challenge();
    const proof = answer(token, c.nonce);
    expect((await alice().mutation(api.devices.verifyLink, { deviceId: D1, proof })).success).toBe(true);
    await challenge();
    expect((await alice().mutation(api.devices.verifyLink, { deviceId: D1, proof })).success).toBe(false);
  });

  test("a challenge expires after two minutes", async () => {
    const token = await issue();
    const c = await challenge();
    vi.advanceTimersByTime(2 * 60_000 + 5000);
    expect(await alice().mutation(api.devices.verifyLink, { deviceId: D1, proof: answer(token, c.nonce) }))
      .toEqual({ success: false, error: "Ask for a new challenge first." });
  });

  test("a device with no token cannot be challenged, and a revoked token proves nothing", async () => {
    expect(await alice().mutation(api.devices.linkChallenge, { deviceId: D1 })).toEqual({
      success: false, error: "This device has no upload token, so it cannot prove its identity. Provision it first.",
    });
    const token = await issue();
    const c = await challenge();
    await alice().mutation(api.devices.revokeUploadTokens, { deviceId: D1 });
    expect((await alice().mutation(api.devices.verifyLink, { deviceId: D1, proof: answer(token, c.nonce) })).success).toBe(false);
  });

  test("a new token replaces the old one as the key", async () => {
    const oldToken = await issue();
    const newToken = await issue();
    const c = await challenge();
    expect((await alice().mutation(api.devices.verifyLink, { deviceId: D1, proof: answer(oldToken, c.nonce) })).success).toBe(false);
    const c2 = await challenge();
    expect((await alice().mutation(api.devices.verifyLink, { deviceId: D1, proof: answer(newToken, c2.nonce) })).success).toBe(true);
  });

  test("only the owner can ask, and the proof must look like a proof", async () => {
    const token = await issue();
    expect(await bob().mutation(api.devices.linkChallenge, { deviceId: D1 })).toEqual({ success: false, error: "Device not found." });
    expect(await t.mutation(api.devices.linkChallenge, { deviceId: D1 })).toEqual({ success: false, error: "Sign in first." });
    const c = await challenge();
    expect(await bob().mutation(api.devices.verifyLink, { deviceId: D1, proof: answer(token, c.nonce) }))
      .toEqual({ success: false, error: "Device not found." });
    expect(await alice().mutation(api.devices.verifyLink, { deviceId: D1, proof: "nope" }))
      .toEqual({ success: false, error: "Proof must be 64 hex characters." });
    // A malformed proof does not spend the challenge.
    expect((await alice().mutation(api.devices.verifyLink, { deviceId: D1, proof: answer(token, c.nonce) })).success).toBe(true);
  });

  test("an inactive device cannot be challenged", async () => {
    await issue();
    await t.mutation(internal.admin.setDeviceActive, { deviceCode: "SR-DEMO-001", isActive: false });
    expect(await alice().mutation(api.devices.linkChallenge, { deviceId: D1 })).toEqual({ success: false, error: "This device is inactive." });
  });
});
