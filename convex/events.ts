import { v } from "convex/values";
import { mutation, query } from "./_generated/server";
import { clampLimit, fail, ownedDevice } from "./lib/device";
import { getOwnerId } from "./lib/owner";
import { reportForOwner } from "./lib/report";
import { sendNowForOwner, sosForOwner } from "./lib/sos";

/** SOS from the phone app: alerts every active contact at once (repeat presses within 60 s count once). */
export const sos = mutation({
  args: { deviceId: v.string(), latitude: v.optional(v.number()), longitude: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const ownerId = await getOwnerId(ctx);
    if (!ownerId) return fail("Sign in first.");
    return await sosForOwner(ctx, ownerId, args);
  },
});

/** Alert contacts about a detected crash now instead of waiting for the end of the cancel window. */
export const sendNow = mutation({
  args: { deviceId: v.string(), eventId: v.string() },
  handler: async (ctx, args) => {
    const ownerId = await getOwnerId(ctx);
    if (!ownerId) return fail("Sign in first.");
    return await sendNowForOwner(ctx, ownerId, args);
  },
});

/** Record a crash event, or cancel the newest open crash with the same id. */
export const report = mutation({
  args: { deviceId: v.string(), event: v.optional(v.any()) },
  handler: async (ctx, args) => {
    const ownerId = await getOwnerId(ctx);
    if (!ownerId) return fail("Sign in first.");
    return await reportForOwner(ctx, ownerId, args);
  },
});

/** Newest events of an owned device (default 10, max 50); [] for anyone else. */
export const recent = query({
  args: { deviceId: v.string(), limit: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const ownerId = await getOwnerId(ctx);
    if (!ownerId) return [];
    const device = await ownedDevice(ctx, ownerId, args.deviceId);
    if (!device) return [];
    const rows = await ctx.db.query("emergencyEvents")
      .withIndex("by_device_created", (q) => q.eq("deviceId", device._id))
      .order("desc")
      .take(clampLimit(args.limit, 10, 50));
    return rows.map((e) => ({
      id: e._id as string,
      event_type: e.eventType,
      event_status: e.eventStatus,
      source: e.source ?? null,
      device_event_id: e.deviceEventId ?? null,
      latitude: e.latitude ?? null,
      longitude: e.longitude ?? null,
      speed_before: e.speedBefore ?? null,
      speed_after: e.speedAfter ?? null,
      peak_g: e.peakG ?? null,
      cancelled_at: e.cancelledAt ?? null,
      created_at: e.createdAt,
    }));
  },
});
