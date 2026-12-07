import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "./_generated/api";
import schema from "./schema";
import { DAY, seedCode, seedDevice, type T } from "./testHelpers";

const modules = import.meta.glob("./**/*.*s");

let t: T;
const drain = () => t.finishAllScheduledFunctions(vi.runAllTimers);
const count = (table: "gpsReadings" | "pairingAttempts" | "claimCodes") =>
  t.run(async (ctx) => (await ctx.db.query(table).collect()).length);

beforeEach(() => {
  vi.useFakeTimers();
  t = convexTest(schema, modules);
});
afterEach(() => {
  vi.useRealTimers();
});

describe("crons.pruneHistory", () => {
  test("deletes readings past each device's retention and keeps the rest", async () => {
    const a = await seedDevice(t, { deviceCode: "SR-A", historyRetentionDays: 7 });
    const b = await seedDevice(t, { deviceCode: "SR-B", historyRetentionDays: 30 });
    await t.run(async (ctx) => {
      const row = (deviceId: typeof a, daysAgo: number) =>
        ctx.db.insert("gpsReadings", { deviceId, latitude: 1, longitude: 1, recordedAt: Date.now() - daysAgo * DAY });
      await row(a, 8); await row(a, 6); await row(b, 20); await row(b, 31);
    });
    await t.mutation(internal.crons.pruneHistory, {});
    await drain();
    const left = await t.run((ctx) => ctx.db.query("gpsReadings").collect());
    expect(left.map((r) => [r.deviceId, Math.round((Date.now() - r.recordedAt) / DAY)])).toEqual([[a, 6], [b, 20]]);
  });

  test("clears a backlog larger than one run after retention is lowered from 90 to 1 day", async () => {
    const dev = await seedDevice(t, { ownerId: "user_alice", historyRetentionDays: 90 });
    const other = await seedDevice(t, { deviceCode: "SR-OTHER", historyRetentionDays: 90 });
    await t.run(async (ctx) => {
      for (let i = 0; i < 1300; i++) {
        await ctx.db.insert("gpsReadings", { deviceId: dev, latitude: 1, longitude: 1, recordedAt: Date.now() - 10 * DAY - i });
      }
      for (let i = 0; i < 5; i++) {
        await ctx.db.insert("gpsReadings", { deviceId: dev, latitude: 2, longitude: 2, recordedAt: Date.now() - i * 1000 });
        await ctx.db.insert("gpsReadings", { deviceId: other, latitude: 3, longitude: 3, recordedAt: Date.now() - 10 * DAY });
      }
    });
    // Nothing is old enough yet at 90 days.
    await t.mutation(internal.crons.pruneHistory, {});
    await drain();
    expect(await count("gpsReadings")).toBe(1310);

    expect(await t.withIdentity({ subject: "user_alice" }).mutation(api.devices.updateSettings, {
      deviceId: dev, historyRetentionDays: 1,
    })).toEqual({ success: true });

    const first = await t.mutation(internal.crons.pruneHistory, {});
    expect(first.deleted).toBe(500); // bounded per run
    expect(await count("gpsReadings")).toBe(1310 - 500);
    await drain(); // the run reschedules itself until the backlog is gone
    const left = await t.run((ctx) => ctx.db.query("gpsReadings").collect());
    expect(left).toHaveLength(10);
    expect(left.filter((r) => r.deviceId === dev && r.latitude === 2)).toHaveLength(5);
    expect(left.filter((r) => r.deviceId === other)).toHaveLength(5); // still within its 90 days
  });

  test("pages over more devices than fit in one page", async () => {
    for (let i = 0; i < 60; i++) {
      const id = await seedDevice(t, { deviceCode: `SR-${i}`, historyRetentionDays: 1 });
      await t.run((ctx) => ctx.db.insert("gpsReadings", { deviceId: id, latitude: 1, longitude: 1, recordedAt: Date.now() - 3 * DAY }));
    }
    await t.mutation(internal.crons.pruneHistory, {});
    await drain();
    expect(await count("gpsReadings")).toBe(0);
  });
});

describe("crons.pruneAttempts", () => {
  test("deletes day-old pairing attempts and long-dead claim codes only", async () => {
    const dev = await seedDevice(t);
    await t.run(async (ctx) => {
      await ctx.db.insert("pairingAttempts", { ownerId: "u", attemptedAt: Date.now() - 2 * DAY });
      await ctx.db.insert("pairingAttempts", { ownerId: "u", attemptedAt: Date.now() - 60_000 });
    });
    await seedCode(t, dev, "expired-long-ago", { expiresAt: Date.now() - 31 * DAY });
    await seedCode(t, dev, "used-long-ago", { usedAt: Date.now() - 31 * DAY });
    await seedCode(t, dev, "expired-recently", { expiresAt: Date.now() - DAY });
    await seedCode(t, dev, "used-recently", { usedAt: Date.now() - DAY });
    await seedCode(t, dev, "still-valid");
    const r = await t.mutation(internal.crons.pruneAttempts, {});
    expect(r.deleted).toBe(3);
    expect(await count("pairingAttempts")).toBe(1);
    const left = await t.run(async (ctx) => (await ctx.db.query("claimCodes").collect()).map((c) => c.codeHash).sort());
    expect(left).toEqual(["expired-recently", "still-valid", "used-recently"]);
  });

  test("reschedules itself while there is more than one run's worth", async () => {
    await t.run(async (ctx) => {
      for (let i = 0; i < 1100; i++) await ctx.db.insert("pairingAttempts", { ownerId: "u", attemptedAt: Date.now() - 2 * DAY });
    });
    expect((await t.mutation(internal.crons.pruneAttempts, {})).deleted).toBe(500);
    await drain();
    expect(await count("pairingAttempts")).toBe(0);
  });
});

describe("crons.pruneTokens", () => {
  const tokens = () => t.run((ctx) => ctx.db.query("deviceTokens").collect());

  test("deletes tokens revoked over 30 days ago and keeps live and recently revoked ones", async () => {
    const dev = await seedDevice(t);
    await t.run(async (ctx) => {
      const row = (tokenHash: string, revokedAt?: number) =>
        ctx.db.insert("deviceTokens", { deviceId: dev, tokenHash, createdAt: Date.now() - 100 * DAY, revokedAt });
      await row("revoked-long-ago", Date.now() - 31 * DAY);
      await row("revoked-recently", Date.now() - 29 * DAY);
      await row("live");
    });
    expect((await t.mutation(internal.crons.pruneTokens, {})).deleted).toBe(1);
    expect((await tokens()).map((r) => r.tokenHash).sort()).toEqual(["live", "revoked-recently"]);
  });

  test("is bounded per run and reschedules itself while more remain", async () => {
    const dev = await seedDevice(t);
    await t.run(async (ctx) => {
      for (let i = 0; i < 600; i++) {
        await ctx.db.insert("deviceTokens", { deviceId: dev, tokenHash: `old-${i}`, createdAt: 0, revokedAt: Date.now() - 40 * DAY });
      }
      await ctx.db.insert("deviceTokens", { deviceId: dev, tokenHash: "live", createdAt: 0 });
    });
    expect((await t.mutation(internal.crons.pruneTokens, {})).deleted).toBe(500);
    await drain();
    expect((await tokens()).map((r) => r.tokenHash)).toEqual(["live"]);
  });
});
