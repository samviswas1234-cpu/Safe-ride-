import { v } from "convex/values";
import { mutation, query } from "./_generated/server";
import type { Doc } from "./_generated/dataModel";
import type { QueryCtx } from "./_generated/server";
import { CLIP_RETENTION_MS, removeClip } from "./lib/clip";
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
      boot_id: e.bootId ?? null,
      position_age_ms: e.positionAgeMs ?? null,
      device_time: e.deviceTime ?? null,
      acknowledged_at: e.acknowledgedAt ?? null,
      has_clip: e.clipStorageId !== undefined,
      clip_bytes: e.clipBytes ?? null,
      clip_uploaded_at: e.clipUploadedAt ?? null,
      clip_requested_at: e.clipRequestedAt ?? null,
    }));
  },
});

/** The event with this id string, but only if `ownerId` owns its device. */
async function ownedEvent(ctx: Pick<QueryCtx, "db">, ownerId: string, eventId: string): Promise<Doc<"emergencyEvents"> | null> {
  const id = ctx.db.normalizeId("emergencyEvents", eventId);
  const event = id ? await ctx.db.get(id) : null;
  if (!event) return null;
  return (await ownedDevice(ctx, ownerId, event.deviceId)) ? event : null;
}

/**
 * A link to watch the crash clip, for the device's owner only; null for anyone else, or when
 * the event has no clip. Anyone holding the link can watch the clip, so it is never put in
 * alerts or shown to contacts.
 */
export const clipUrl = query({
  args: { eventId: v.string() },
  handler: async (ctx, args) => {
    const ownerId = await getOwnerId(ctx);
    if (!ownerId) return null;
    const event = await ownedEvent(ctx, ownerId, args.eventId);
    if (!event || event.clipStorageId === undefined || event.clipUploadedAt === undefined) return null;
    const url = await ctx.storage.getUrl(event.clipStorageId);
    if (!url) return null;
    return {
      url,
      bytes: event.clipBytes ?? null,
      uploaded_at: event.clipUploadedAt,
      expires_at: event.clipUploadedAt + CLIP_RETENTION_MS,
    };
  },
});

/** Delete the crash clip now (the event stays). */
export const deleteClip = mutation({
  args: { eventId: v.string() },
  handler: async (ctx, args) => {
    const ownerId = await getOwnerId(ctx);
    if (!ownerId) return fail("Sign in first.");
    const event = await ownedEvent(ctx, ownerId, args.eventId);
    if (!event) return fail("Event not found.");
    if (event.clipStorageId === undefined) return fail("This event has no clip.");
    await removeClip(ctx, event);
    return { success: true as const };
  },
});

/** Mark an event as handled by the owner. Repeats keep the first time. */
export const acknowledge = mutation({
  args: { eventId: v.string() },
  handler: async (ctx, args) => {
    const ownerId = await getOwnerId(ctx);
    if (!ownerId) return fail("Sign in first.");
    const event = await ownedEvent(ctx, ownerId, args.eventId);
    if (!event) return fail("Event not found.");
    if (event.acknowledgedAt !== undefined) {
      return { success: true as const, acknowledged_at: event.acknowledgedAt, duplicate: true as const };
    }
    const now = Date.now();
    await ctx.db.patch(event._id, { acknowledgedAt: now });
    return { success: true as const, acknowledged_at: now };
  },
});
