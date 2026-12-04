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
    const issued = await t.mutation(internal.admin.issueClaimCode, { deviceCode: "SR-A", ttlMinutes: 1 });
    expect(issued.expires_at).toBeLessThan(before + 2 * 60_000);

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
