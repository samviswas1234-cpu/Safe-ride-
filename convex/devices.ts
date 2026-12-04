import { v } from "convex/values";
import { mutation, query } from "./_generated/server";
import { claimForOwner } from "./lib/claim";
import { fail, ownedDevice } from "./lib/device";
import { issueToken, revokeTokens } from "./lib/deviceToken";
import { getOwnerId } from "./lib/owner";

/** The signed-in user's device (first one), or null. Live: replaces fetchOwnedDevice. */
export const mine = query({
  args: {},
  handler: async (ctx) => {
    const ownerId = await getOwnerId(ctx);
    if (!ownerId) return null;
    const device = await ctx.db.query("devices")
      .withIndex("by_owner", (q) => q.eq("ownerId", ownerId)).first();
    if (!device) return null;
    return {
      id: device._id as string,
      display_name: device.displayName,
      store_history: device.storeHistory,
      history_retention_days: device.historyRetentionDays,
    };
  },
});

/** Latest status of an owned device, or null (also for signed-out callers and other owners). */
export const status = query({
  args: { deviceId: v.string() },
  handler: async (ctx, args) => {
    const ownerId = await getOwnerId(ctx);
    if (!ownerId) return null;
    const device = await ownedDevice(ctx, ownerId, args.deviceId);
    if (!device) return null;
    const s = await ctx.db.query("deviceStatus")
      .withIndex("by_device", (q) => q.eq("deviceId", device._id)).unique();
    if (!s) return null;
    return {
      fix: s.fix,
      latitude: s.latitude ?? null,
      longitude: s.longitude ?? null,
      speed_kmph: s.speedKmph ?? null,
      satellites: s.satellites ?? null,
      hdop: s.hdop ?? null,
      fix_age_ms: s.fixAgeMs ?? null,
      firmware_version: s.firmwareVersion ?? null,
      received_at: s.receivedAt,
    };
  },
});

/** Pair a device with a one-time code. Failures are returned as {success:false, error}. */
export const claim = mutation({
  args: { code: v.optional(v.any()) },
  handler: async (ctx, args) => {
    const ownerId = await getOwnerId(ctx);
    if (!ownerId) return fail("Sign in first.");
    return await claimForOwner(ctx, ownerId, args.code);
  },
});

/** Owner-only: switch history on or off and set how many days it is kept (1 to 90). */
export const updateSettings = mutation({
  args: {
    deviceId: v.string(),
    storeHistory: v.optional(v.boolean()),
    historyRetentionDays: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const ownerId = await getOwnerId(ctx);
    if (!ownerId) return fail("Sign in first.");
    const device = await ownedDevice(ctx, ownerId, args.deviceId);
    if (!device) return fail("Device not found.");
    const days = args.historyRetentionDays;
    if (days !== undefined && (!Number.isInteger(days) || days < 1 || days > 90)) {
      return fail("Retention must be a whole number of days from 1 to 90.");
    }
    await ctx.db.patch(device._id, {
      ...(args.storeHistory !== undefined ? { storeHistory: args.storeHistory } : {}),
      ...(days !== undefined ? { historyRetentionDays: days } : {}),
    });
    return { success: true as const };
  },
});

/**
 * Issue an upload token for the caller's device, revoking any earlier one. The token is
 * returned once (to be flashed onto the ESP32) and only its hash is stored.
 */
export const issueUploadToken = mutation({
  args: { deviceId: v.string() },
  handler: async (ctx, args) => {
    const ownerId = await getOwnerId(ctx);
    if (!ownerId) return fail("Sign in first.");
    const device = await ownedDevice(ctx, ownerId, args.deviceId);
    if (!device) return fail("Device not found.");
    if (!device.isActive) return fail("This device is inactive.");
    return { success: true as const, token: await issueToken(ctx, device._id) };
  },
});

/** Revoke every upload token of the caller's device. */
export const revokeUploadTokens = mutation({
  args: { deviceId: v.string() },
  handler: async (ctx, args) => {
    const ownerId = await getOwnerId(ctx);
    if (!ownerId) return fail("Sign in first.");
    const device = await ownedDevice(ctx, ownerId, args.deviceId);
    if (!device) return fail("Device not found.");
    return { success: true as const, revoked: await revokeTokens(ctx, device._id) };
  },
});
