// Internal functions for the project owner and scripts: run with `npx convex run admin:<name>`.
// Nothing here is reachable from a browser client.
import { v } from "convex/values";
import { internalMutation, internalQuery, type QueryCtx } from "./_generated/server";
import { claimForOwner as claimHelper } from "./lib/claim";
import { issueToken, revokeTokens } from "./lib/deviceToken";
import { randomHex, sha256Hex } from "./lib/hash";
import { ingestForOwner as ingestHelper } from "./lib/ingest";
import { releaseDeviceData } from "./lib/release";

const DEFAULT_CODE_TTL_MINUTES = 7 * 24 * 60;
/** A pairing code lives 5 minutes to 30 days; a label printed on a box needs the long end. */
export const MIN_CODE_TTL_MINUTES = 5;
export const MAX_CODE_TTL_MINUTES = 30 * 24 * 60;

/** Create a device (idempotent on deviceCode). Returns its id. */
export const createDevice = internalMutation({
  args: { deviceCode: v.string(), displayName: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const existing = await ctx.db.query("devices")
      .withIndex("by_code", (q) => q.eq("deviceCode", args.deviceCode)).first();
    if (existing) return existing._id as string;
    const id = await ctx.db.insert("devices", {
      deviceCode: args.deviceCode,
      displayName: args.displayName ?? "SafeRide device",
      isActive: true,
      storeHistory: false,
      historyRetentionDays: 7,
      createdAt: Date.now(),
    });
    return id as string;
  },
});

async function deviceByCode(ctx: Pick<QueryCtx, "db">, deviceCode: string) {
  const device = await ctx.db.query("devices")
    .withIndex("by_code", (q) => q.eq("deviceCode", deviceCode)).first();
  if (!device) throw new Error(`No device with code ${deviceCode}.`);
  return device;
}

/**
 * Issue a one-time pairing code (16 random bytes as hex). Returns the code once; only its
 * SHA-256 hash is stored. Refuses owned or inactive devices. `ttlMinutes` is clamped to
 * 5 minutes..30 days. Earlier unused codes for the device are deleted.
 */
export const issueClaimCode = internalMutation({
  args: { deviceCode: v.string(), ttlMinutes: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const device = await deviceByCode(ctx, args.deviceCode);
    if (device.ownerId !== undefined) throw new Error("Device is already linked to an account.");
    if (!device.isActive) throw new Error("Device is inactive.");
    const now = Date.now();
    const ttl = Number.isFinite(args.ttlMinutes) ? (args.ttlMinutes as number) : DEFAULT_CODE_TTL_MINUTES;
    const expiresAt = now + Math.min(Math.max(ttl, MIN_CODE_TTL_MINUTES), MAX_CODE_TTL_MINUTES) * 60_000;
    // A new code replaces the earlier unused ones, so a lost or reprinted label cannot be
    // used to claim the device later. Used codes stay (history; the cron prunes them).
    const earlier = await ctx.db.query("claimCodes").withIndex("by_device", (q) => q.eq("deviceId", device._id)).collect();
    for (const row of earlier) if (row.usedAt === undefined) await ctx.db.delete(row._id);
    const code = randomHex(16);
    await ctx.db.insert("claimCodes", {
      deviceId: device._id,
      codeHash: await sha256Hex(code),
      expiresAt,
      createdAt: now,
    });
    return { code, device_id: device._id as string, expires_at: expiresAt };
  },
});

/** Activate or deactivate a device. */
export const setDeviceActive = internalMutation({
  args: { deviceCode: v.string(), isActive: v.boolean() },
  handler: async (ctx, args) => {
    const device = await deviceByCode(ctx, args.deviceCode);
    await ctx.db.patch(device._id, { isActive: args.isActive });
    return null;
  },
});

/**
 * Unlink a device from its owner so it can be paired again (the same as the owner's
 * devices.release). Upload tokens, unused pairing codes, emergency contacts, the last position
 * and, in the background, history and events are wiped too, so the next owner inherits nothing
 * of the old one's.
 */
export const releaseDevice = internalMutation({
  args: { deviceCode: v.string() },
  handler: async (ctx, args) => {
    const device = await deviceByCode(ctx, args.deviceCode);
    await releaseDeviceData(ctx, device);
    return null;
  },
});

/**
 * Issue an upload token for a device (ESP32 HTTP uploads), revoking any earlier one. Returns
 * the token once; only its SHA-256 hash is stored. It can be issued before the device is
 * paired: uploads are refused until the device is linked to an account.
 */
export const issueDeviceToken = internalMutation({
  args: { deviceCode: v.string() },
  handler: async (ctx, args) => {
    const device = await deviceByCode(ctx, args.deviceCode);
    if (!device.isActive) throw new Error("Device is inactive.");
    return { token: await issueToken(ctx, device._id), device_id: device._id as string };
  },
});

/** Revoke every upload token of a device. Returns how many were revoked. */
export const revokeDeviceTokens = internalMutation({
  args: { deviceCode: v.string() },
  handler: async (ctx, args) => {
    const device = await deviceByCode(ctx, args.deviceCode);
    return { revoked: await revokeTokens(ctx, device._id) };
  },
});

/** Claim on behalf of a user (for scripts); same logic as devices.claim. */
export const claimForOwner = internalMutation({
  args: { ownerId: v.string(), code: v.optional(v.any()) },
  handler: async (ctx, args) => await claimHelper(ctx, args.ownerId, args.code),
});

/** Ingest on behalf of a user (for scripts); same logic as telemetry.ingest. */
export const ingestForOwner = internalMutation({
  args: { ownerId: v.string(), deviceId: v.string(), telemetry: v.optional(v.any()) },
  handler: async (ctx, args) =>
    await ingestHelper(ctx, args.ownerId, { deviceId: args.deviceId, telemetry: args.telemetry }),
});

/** The first device owned by a user, or null. */
export const deviceByOwner = internalQuery({
  args: { ownerId: v.string() },
  handler: async (ctx, args) => {
    const device = await ctx.db.query("devices")
      .withIndex("by_owner", (q) => q.eq("ownerId", args.ownerId)).first();
    return device ? { id: device._id as string, display_name: device.displayName } : null;
  },
});
