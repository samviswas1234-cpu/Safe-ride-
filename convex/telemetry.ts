import { v } from "convex/values";
import { mutation, query } from "./_generated/server";
import { clampLimit, fail, ownedDevice } from "./lib/device";
import { ingestForOwner } from "./lib/ingest";
import { getOwnerId } from "./lib/owner";

/**
 * Store one telemetry line for an owned device. Always writes the status row (its
 * receivedAt drives the UI); the free-plan call budget is protected by the client's
 * forwarding interval, not by skipping writes here.
 */
export const ingest = mutation({
  args: {
    deviceId: v.string(),
    telemetry: v.optional(v.any()),
    capturedAt: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const ownerId = await getOwnerId(ctx);
    if (!ownerId) return fail("Sign in first.");
    return await ingestForOwner(ctx, ownerId, args);
  },
});

/** Newest stored GPS readings of an owned device (max 200); [] for anyone else. */
export const history = query({
  args: { deviceId: v.string(), limit: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const ownerId = await getOwnerId(ctx);
    if (!ownerId) return [];
    const device = await ownedDevice(ctx, ownerId, args.deviceId);
    if (!device) return [];
    const rows = await ctx.db.query("gpsReadings")
      .withIndex("by_device_recorded", (q) => q.eq("deviceId", device._id))
      .order("desc")
      .take(clampLimit(args.limit, 50, 200));
    return rows.map((r) => ({
      id: r._id as string,
      latitude: r.latitude,
      longitude: r.longitude,
      speed_kmph: r.speedKmph ?? null,
      satellites: r.satellites ?? null,
      hdop: r.hdop ?? null,
      fix_age_ms: r.fixAgeMs ?? null,
      recorded_at: r.recordedAt,
    }));
  },
});
