import { createHash } from "node:crypto";
import { convexTest } from "convex-test";
import { describe, expect, test } from "vitest";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import schema from "./schema";
import { CODE, DAY, seedCode, seedDevice, type T } from "./testHelpers";

const modules = import.meta.glob("./**/*.*s");

// Same as the old provisioning SQL: encode(digest(lower(code),'sha256'),'hex'), via a separate implementation.
const sqlHash = (c: string) => createHash("sha256").update(c.toLowerCase(), "utf8").digest("hex");

let t: T;
let devId: Id<"devices">;
const alice = () => t.withIdentity({ subject: "user_alice" });
const bob = () => t.withIdentity({ subject: "user_bob" });
const dev = () => t.run((ctx) => ctx.db.get(devId));
const code = () => t.run((ctx) => ctx.db.query("claimCodes").first());
const attempts = () => t.run(async (ctx) => (await ctx.db.query("pairingAttempts").collect()).length);

async function reset(device = {}, codeOver = {}) {
  t = convexTest(schema, modules);
  devId = await seedDevice(t, device);
  await seedCode(t, devId, sqlHash(CODE), codeOver);
}

async function rejected(r: { success: boolean }) {
  expect(r.success).toBe(false);
}

describe("devices.claim", () => {
  test("signed-out callers are rejected", async () => {
    await reset();
    expect(await t.mutation(api.devices.claim, { code: CODE })).toEqual({ success: false, error: "Sign in first." });
    expect((await dev())!.ownerId).toBeUndefined();
    expect((await code())!.usedAt).toBeUndefined();
    expect(await attempts()).toBe(0);
  });

  test("valid code claims device; uppercase + spaces accepted", async () => {
    await reset();
    const r = await alice().mutation(api.devices.claim, { code: `  ${CODE.toUpperCase()} ` });
    expect(r).toEqual({ success: true, device_id: devId, display_name: "SafeRide classroom prototype" });
    const d = (await dev())!;
    expect(d.ownerId).toBe("user_alice");
    expect(d.claimedAt).toBeTypeOf("number");
    expect((await code())!.usedAt).toBeTypeOf("number");
  });

  test("code is single-use", async () => {
    await reset();
    await alice().mutation(api.devices.claim, { code: CODE });
    await rejected(await bob().mutation(api.devices.claim, { code: CODE }));
    expect((await dev())!.ownerId).toBe("user_alice");
    expect(await attempts()).toBe(1);
  });

  test("expired code is rejected", async () => {
    await reset({}, { expiresAt: Date.now() - 60_000 });
    const r = await alice().mutation(api.devices.claim, { code: CODE });
    expect(r).toEqual({ success: false, error: "Pairing code is invalid, expired, or already used." });
    expect((await dev())!.ownerId).toBeUndefined();
    expect(await attempts()).toBe(1);
  });

  test("already-owned device: error, code stays unused, no failure recorded", async () => {
    await reset({ ownerId: "user_bob" });
    const r = await alice().mutation(api.devices.claim, { code: CODE });
    await rejected(r);
    expect((r as { error: string }).error).toContain("already linked");
    expect((await dev())!.ownerId).toBe("user_bob");
    expect((await code())!.usedAt).toBeUndefined();
    expect(await attempts()).toBe(0);
  });

  test("inactive device is refused and code stays unused", async () => {
    await reset({ isActive: false });
    await rejected(await alice().mutation(api.devices.claim, { code: CODE }));
    expect((await dev())!.ownerId).toBeUndefined();
    expect((await code())!.usedAt).toBeUndefined();
    expect(await attempts()).toBe(0);
  });

  test("bad format is rejected and counted", async () => {
    await reset();
    const a = await alice().mutation(api.devices.claim, { code: "Kx7P-Qm2R-Zt9W" });
    expect(a).toEqual({ success: false, error: "Enter the 32-character pairing code." });
    await rejected(await alice().mutation(api.devices.claim, {}));
    await rejected(await alice().mutation(api.devices.claim, { code: 12345 }));
    await rejected(await alice().mutation(api.devices.claim, { code: {} }));
    expect(await attempts()).toBe(4);
    expect((await code())!.usedAt).toBeUndefined();
  });

  test("rate limit: 6th attempt blocked even with right code; other user unaffected", async () => {
    await reset();
    for (let i = 0; i < 5; i++) await rejected(await alice().mutation(api.devices.claim, { code: "f".repeat(32) }));
    const blocked = await alice().mutation(api.devices.claim, { code: CODE });
    expect(blocked).toEqual({ success: false, error: "Too many failed attempts. Wait 15 minutes and try again." });
    expect((await dev())!.ownerId).toBeUndefined();
    expect(await attempts()).toBe(5); // a blocked call records nothing
    expect((await bob().mutation(api.devices.claim, { code: CODE })).success).toBe(true);
    expect((await dev())!.ownerId).toBe("user_bob");
  });

  test("old attempts outside the 15 minute window do not count", async () => {
    await reset();
    await t.run(async (ctx) => {
      for (let i = 0; i < 5; i++) {
        await ctx.db.insert("pairingAttempts", { ownerId: "user_alice", attemptedAt: Date.now() - 16 * 60_000 });
      }
    });
    expect((await alice().mutation(api.devices.claim, { code: CODE })).success).toBe(true);
  });

  test("a failed attempt is kept even though the call returns an error", async () => {
    await reset();
    await rejected(await alice().mutation(api.devices.claim, { code: "e".repeat(32) }));
    const rows = await t.run((ctx) => ctx.db.query("pairingAttempts").collect());
    expect(rows).toHaveLength(1);
    expect(rows[0].ownerId).toBe("user_alice");
    expect(rows[0].attemptedAt).toBeGreaterThan(Date.now() - DAY);
  });
});
