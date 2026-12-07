import { v } from "convex/values";
import { mutation, query } from "./_generated/server";
import { claimForOwner } from "./lib/claim";
import { fail, ownedDevice } from "./lib/device";
import { issueToken, revokeTokens } from "./lib/deviceToken";
import { issueLinkChallenge, verifyLinkForOwner } from "./lib/link";
import { getOwnerId } from "./lib/owner";
import { releaseDeviceData } from "./lib/release";

/** Most devices `list` returns. Pairing needs an admin-issued code, so nobody gets near this. */
const MAX_LISTED_DEVICES = 50;

/**
 * Every device the signed-in user owns, oldest first; [] when signed out. This is what a client
 * that supports more than one device (the phone app) should use. `mine` is the first of these.
 */
export const list = query({
  args: {},
  handler: async (ctx) => {
    const ownerId = await getOwnerId(ctx);
    if (!ownerId) return [];
    const rows = await ctx.db.query("devices")
      .withIndex("by_owner", (q) => q.eq("ownerId", ownerId)).take(MAX_LISTED_DEVICES);
    return rows.map((d) => ({
      id: d._id as string,
      device_code: d.deviceCode,
      display_name: d.displayName,
      is_active: d.isActive,
      store_history: d.storeHistory,
      history_retention_days: d.historyRetentionDays,
      claimed_at: d.claimedAt ?? null,
    }));
  },
});

/** The signed-in user's first device (see `list` for all of them), or null. */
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
      // ESP32-CAM health (null until the camera board reports it).
      cam_state: s.camState ?? null,
      sd_state: s.sdState ?? null,
      sd_free_mb: s.sdFreeMb ?? null,
      last_segment_ago_s: s.lastSegmentAgoS ?? null,
      uno_link: s.unoLink ?? null,
      cam_fw: s.camFw ?? null,
      health_at: s.healthAt ?? null,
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

/**
 * Owner-only "forget device": unlink the device from this account so it can be paired again, and
 * wipe what it holds for you (upload tokens, emergency contacts, last position, history, events).
 * This cannot be undone. Pairing it again needs a new pairing code from the project owner.
 */
export const release = mutation({
  args: { deviceId: v.string() },
  handler: async (ctx, args) => {
    const ownerId = await getOwnerId(ctx);
    if (!ownerId) return fail("Sign in first.");
    const device = await ownedDevice(ctx, ownerId, args.deviceId);
    if (!device) return fail("Device not found.");
    await releaseDeviceData(ctx, device);
    return { success: true as const };
  },
});

/**
 * Bluetooth link check, step 1: a one-time challenge to send to the connected Bluetooth device
 * as `prove(<nonce>)`. See `verifyLink`.
 */
export const linkChallenge = mutation({
  args: { deviceId: v.string() },
  handler: async (ctx, args) => {
    const ownerId = await getOwnerId(ctx);
    if (!ownerId) return fail("Sign in first.");
    return await issueLinkChallenge(ctx, ownerId, args.deviceId);
  },
});

/**
 * Bluetooth link check, step 2: pass the device's `proof` from its reply. Success means the
 * Bluetooth device holds this device's upload token, so it is the physical device of this record.
 */
export const verifyLink = mutation({
  args: { deviceId: v.string(), proof: v.string() },
  handler: async (ctx, args) => {
    const ownerId = await getOwnerId(ctx);
    if (!ownerId) return fail("Sign in first.");
    return await verifyLinkForOwner(ctx, ownerId, args);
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
