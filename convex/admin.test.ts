import { createHash } from "node:crypto";
import { convexTest } from "convex-test";
import { beforeEach, describe, expect, test } from "vitest";
import { api, internal } from "./_generated/api";
import schema from "./schema";
import { GPS, type T } from "./testHelpers";

const modules = import.meta.glob("./**/*.*s");

let t: T;
const alice = () => t.withIdentity({ subject: "user_alice" });
const sha = (c: string) => createHash("sha256").update(c, "utf8").digest("hex");
const codes = () => t.run((ctx) => ctx.db.query("claimCodes").collect());

beforeEach(() => {
  t = convexTest(schema, modules);
});

describe("admin", () => {
  test("createDevice is idempotent on deviceCode", async () => {
    const a = await t.mutation(internal.admin.createDevice, { deviceCode: "SR-DEMO-001", displayName: "Demo" });
    const b = await t.mutation(internal.admin.createDevice, { deviceCode: "SR-DEMO-001", displayName: "Other name" });
    expect(b).toBe(a);
    const rows = await t.run((ctx) => ctx.db.query("devices").collect());
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ displayName: "Demo", isActive: true, storeHistory: false, historyRetentionDays: 7 });
  });

  test("issueClaimCode stores only the hash, and the returned code claims the device", async () => {
    const id = await t.mutation(internal.admin.createDevice, { deviceCode: "SR-DEMO-001" });
    const before = Date.now();
    const issued = await t.mutation(internal.admin.issueClaimCode, { deviceCode: "SR-DEMO-001" });
    expect(issued.code).toMatch(/^[a-f0-9]{32}$/);
    expect(issued.device_id).toBe(id);
    expect(issued.expires_at).toBeGreaterThanOrEqual(before + 7 * 864e5);
    const rows = await codes();
    expect(rows).toHaveLength(1);
    expect(rows[0].codeHash).toBe(sha(issued.code));
    expect(JSON.stringify(rows[0])).not.toContain(issued.code);
    const claimed = await alice().mutation(api.devices.claim, { code: issued.code });
    expect(claimed).toMatchObject({ success: true, device_id: id });
  });

  test("issueClaimCode honours ttlMinutes and refuses owned, inactive or unknown devices", async () => {
    await t.mutation(internal.admin.createDevice, { deviceCode: "SR-A" });
    const before = Date.now();
    const issued = await t.mutation(internal.admin.issueClaimCode, { deviceCode: "SR-A", ttlMinutes: 10 });
    expect(issued.expires_at).toBeLessThan(before + 11 * 60_000);
    expect(issued.expires_at).toBeGreaterThanOrEqual(before + 10 * 60_000);

    await t.mutation(internal.admin.setDeviceActive, { deviceCode: "SR-A", isActive: false });
    await expect(t.mutation(internal.admin.issueClaimCode, { deviceCode: "SR-A" })).rejects.toThrow("inactive");
    await expect(t.mutation(internal.admin.issueClaimCode, { deviceCode: "SR-NOPE" })).rejects.toThrow("No device");

    await t.mutation(internal.admin.createDevice, { deviceCode: "SR-B" });
    const b = await t.mutation(internal.admin.issueClaimCode, { deviceCode: "SR-B" });
    await alice().mutation(api.devices.claim, { code: b.code });
    await expect(t.mutation(internal.admin.issueClaimCode, { deviceCode: "SR-B" })).rejects.toThrow("already linked");
  });

  test("setDeviceActive blocks ingest; releaseDevice unlinks so it can be paired again", async () => {
    const id = await t.mutation(internal.admin.createDevice, { deviceCode: "SR-DEMO-001" });
    const { code } = await t.mutation(internal.admin.issueClaimCode, { deviceCode: "SR-DEMO-001" });
    await alice().mutation(api.devices.claim, { code });
    expect((await alice().mutation(api.telemetry.ingest, { deviceId: id, telemetry: GPS })).success).toBe(true);

    await t.mutation(internal.admin.setDeviceActive, { deviceCode: "SR-DEMO-001", isActive: false });
    expect(await alice().mutation(api.telemetry.ingest, { deviceId: id, telemetry: GPS }))
      .toEqual({ success: false, error: "This device is inactive." });
    await t.mutation(internal.admin.setDeviceActive, { deviceCode: "SR-DEMO-001", isActive: true });

    await t.mutation(internal.admin.releaseDevice, { deviceCode: "SR-DEMO-001" });
    const d = await t.run((ctx) => ctx.db.get(id as never)) as { ownerId?: string; claimedAt?: number };
    expect(d.ownerId).toBeUndefined();
    expect(d.claimedAt).toBeUndefined();
    expect(await alice().query(api.devices.mine, {})).toBeNull();
    const again = await t.mutation(internal.admin.issueClaimCode, { deviceCode: "SR-DEMO-001" });
    expect((await t.withIdentity({ subject: "user_bob" }).mutation(api.devices.claim, { code: again.code })).success).toBe(true);
  });

  test("claimForOwner and ingestForOwner wrap the same logic; deviceByOwner finds the device", async () => {
    const id = await t.mutation(internal.admin.createDevice, { deviceCode: "SR-DEMO-001", displayName: "Demo" });
    const { code } = await t.mutation(internal.admin.issueClaimCode, { deviceCode: "SR-DEMO-001" });
    expect(await t.mutation(internal.admin.claimForOwner, { ownerId: "user_carol", code: "nope" }))
      .toEqual({ success: false, error: "Enter the 32-character pairing code." });
    expect(await t.mutation(internal.admin.claimForOwner, { ownerId: "user_carol", code }))
      .toEqual({ success: true, device_id: id, display_name: "Demo" });
    expect(await t.query(internal.admin.deviceByOwner, { ownerId: "user_carol" })).toEqual({ id, display_name: "Demo" });
    expect(await t.query(internal.admin.deviceByOwner, { ownerId: "user_nobody" })).toBeNull();
    const r = await t.mutation(internal.admin.ingestForOwner, { ownerId: "user_carol", deviceId: id, telemetry: GPS });
    expect(r).toMatchObject({ success: true, fix: true });
    expect(await t.mutation(internal.admin.ingestForOwner, { ownerId: "user_dave", deviceId: id, telemetry: GPS }))
      .toEqual({ success: false, error: "Device not found." });
  });
});

describe("admin.issueClaimCode limits", () => {
  const MIN = 5 * 60_000;
  const MAX = 43200 * 60_000;

  test("ttlMinutes is clamped to 5 minutes..30 days", async () => {
    await t.mutation(internal.admin.createDevice, { deviceCode: "SR-A" });
    const at = async (ttlMinutes: number) => {
      const before = Date.now();
      const r = await t.mutation(internal.admin.issueClaimCode, { deviceCode: "SR-A", ttlMinutes });
      return r.expires_at - before;
    };
    for (const tiny of [1, 0, -50]) expect(await at(tiny)).toBeGreaterThanOrEqual(MIN);
    expect(await at(0)).toBeLessThan(MIN + 5_000);
    expect(await at(10_000_000)).toBeLessThanOrEqual(MAX + 5_000);
    expect(await at(10_000_000)).toBeGreaterThanOrEqual(MAX);
    expect(await at(60)).toBeLessThan(60 * 60_000 + 5_000); // in range: unchanged
  });

  test("a new code replaces earlier unused ones, which then stop working", async () => {
    const id = await t.mutation(internal.admin.createDevice, { deviceCode: "SR-A" });
    const first = await t.mutation(internal.admin.issueClaimCode, { deviceCode: "SR-A" });
    const second = await t.mutation(internal.admin.issueClaimCode, { deviceCode: "SR-A" });
    const rows = await codes();
    expect(rows.map((r) => r.codeHash)).toEqual([sha(second.code)]);
    expect((await alice().mutation(api.devices.claim, { code: first.code })).success).toBe(false);
    expect(await alice().mutation(api.devices.claim, { code: second.code })).toMatchObject({ success: true, device_id: id });
  });

  test("codes for other devices, and used codes, are kept", async () => {
    await t.mutation(internal.admin.createDevice, { deviceCode: "SR-A" });
    await t.mutation(internal.admin.createDevice, { deviceCode: "SR-B" });
    const b = await t.mutation(internal.admin.issueClaimCode, { deviceCode: "SR-B" });
    const a = await t.mutation(internal.admin.issueClaimCode, { deviceCode: "SR-A" });
    // Simulate a used code on A, then issue another: the used one stays as history.
    await t.run(async (ctx) => {
      for (const r of await ctx.db.query("claimCodes").collect()) if (r.codeHash === sha(a.code)) await ctx.db.patch(r._id, { usedAt: Date.now() });
    });
    const a2 = await t.mutation(internal.admin.issueClaimCode, { deviceCode: "SR-A" });
    expect((await codes()).map((r) => r.codeHash).sort()).toEqual([sha(a.code), sha(a2.code), sha(b.code)].sort());
  });
});
