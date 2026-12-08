import { cronJobs } from "convex/server";
import { v } from "convex/values";
import { internal } from "./_generated/api";
import { internalMutation } from "./_generated/server";
import { CLIP_RETENTION_MS, ORPHAN_CLIP_AGE_MS, removeClip } from "./lib/clip";

const DELETE_BUDGET = 500; // deletes per run, well inside transaction limits
const DEVICE_PAGE = 25;
const DAY_MS = 864e5;

/**
 * Delete GPS readings older than each device's retention. Pages over devices, spends at
 * most DELETE_BUDGET deletes per run and reschedules itself while more remain.
 */
export const pruneHistory = internalMutation({
  args: { cursor: v.optional(v.union(v.string(), v.null())) },
  handler: async (ctx, args): Promise<{ deleted: number }> => {
    const now = Date.now();
    const page = await ctx.db.query("devices").paginate({ numItems: DEVICE_PAGE, cursor: args.cursor ?? null });
    let budget = DELETE_BUDGET;
    let exhausted = false;
    for (const device of page.page) {
      const cutoff = now - device.historyRetentionDays * DAY_MS;
      const old = await ctx.db.query("gpsReadings")
        .withIndex("by_device_recorded", (q) => q.eq("deviceId", device._id).lt("recordedAt", cutoff))
        .take(budget);
      for (const row of old) await ctx.db.delete(row._id);
      budget -= old.length;
      if (budget === 0) {
        exhausted = true;
        break;
      }
    }
    const deleted = DELETE_BUDGET - budget;
    if (exhausted) {
      // Run the same page again: devices already clean are cheap.
      await ctx.scheduler.runAfter(0, internal.crons.pruneHistory, { cursor: args.cursor ?? null });
    } else if (!page.isDone) {
      await ctx.scheduler.runAfter(0, internal.crons.pruneHistory, { cursor: page.continueCursor });
    }
    return { deleted };
  },
});

/**
 * Delete pairing attempts older than a day, and claim codes that expired or were used more
 * than 30 days ago. Bounded per run; reschedules itself while more remain. The tables are
 * tiny, so a filtered scan is fine.
 */
export const pruneAttempts = internalMutation({
  args: {},
  handler: async (ctx): Promise<{ deleted: number }> => {
    const now = Date.now();
    const staleAttempts = await ctx.db.query("pairingAttempts")
      .filter((q) => q.lt(q.field("attemptedAt"), now - DAY_MS))
      .take(DELETE_BUDGET);
    for (const row of staleAttempts) await ctx.db.delete(row._id);

    const room = DELETE_BUDGET - staleAttempts.length;
    const monthAgo = now - 30 * DAY_MS;
    const staleCodes = room > 0
      ? await ctx.db.query("claimCodes")
        .filter((q) =>
          q.or(
            q.lt(q.field("expiresAt"), monthAgo),
            q.and(q.neq(q.field("usedAt"), undefined), q.lt(q.field("usedAt"), monthAgo)),
          )
        )
        .take(room)
      : [];
    for (const row of staleCodes) await ctx.db.delete(row._id);

    const deleted = staleAttempts.length + staleCodes.length;
    if (deleted >= DELETE_BUDGET) await ctx.scheduler.runAfter(0, internal.crons.pruneAttempts, {});
    return { deleted };
  },
});

/**
 * Delete upload tokens revoked more than 30 days ago. A revoked token is refused the same way
 * as an unknown one, so the row only needs to stay long enough to be of use in an investigation.
 * Bounded per run; reschedules itself while more remain. The table is tiny, so a filtered scan
 * is fine.
 */
export const pruneTokens = internalMutation({
  args: {},
  handler: async (ctx): Promise<{ deleted: number }> => {
    const cutoff = Date.now() - 30 * DAY_MS;
    const stale = await ctx.db.query("deviceTokens")
      .filter((q) => q.and(q.neq(q.field("revokedAt"), undefined), q.lt(q.field("revokedAt"), cutoff)))
      .take(DELETE_BUDGET);
    for (const row of stale) await ctx.db.delete(row._id);
    if (stale.length >= DELETE_BUDGET) await ctx.scheduler.runAfter(0, internal.crons.pruneTokens, {});
    return { deleted: stale.length };
  },
});

/**
 * Delete expired contact invitations, invitation counters older than a day, and alert
 * delivery records older than 90 days. Bounded per run; reschedules itself while more remain.
 */
export const pruneAlerts = internalMutation({
  args: {},
  handler: async (ctx): Promise<{ deleted: number }> => {
    const now = Date.now();
    let budget = DELETE_BUDGET;
    const expired = await ctx.db.query("alertContacts")
      .filter((q) => q.and(q.eq(q.field("status"), "pending"), q.lt(q.field("linkExpiresAt"), now)))
      .take(budget);
    for (const row of expired) await ctx.db.delete(row._id);
    budget -= expired.length;
    const invites = budget > 0
      ? await ctx.db.query("alertInvites").filter((q) => q.lt(q.field("at"), now - DAY_MS)).take(budget)
      : [];
    for (const row of invites) await ctx.db.delete(row._id);
    budget -= invites.length;
    const old = budget > 0
      ? await ctx.db.query("alertDeliveries").filter((q) => q.lt(q.field("at"), now - 90 * DAY_MS)).take(budget)
      : [];
    for (const row of old) await ctx.db.delete(row._id);
    budget -= old.length;
    const deleted = DELETE_BUDGET - budget;
    if (budget === 0) await ctx.scheduler.runAfter(0, internal.crons.pruneAlerts, {});
    return { deleted };
  },
});

/**
 * Delete what a released device kept from its previous owner: GPS history, events (with their
 * crash clips) and alert delivery log, up to `before` (the moment of release, so a new owner's rows survive).
 * Bounded per run; reschedules itself while more remain. Scheduled by lib/release.ts.
 */
export const purgeDevice = internalMutation({
  args: { deviceId: v.id("devices"), before: v.number() },
  handler: async (ctx, args): Promise<{ deleted: number }> => {
    let budget = DELETE_BUDGET;
    const readings = await ctx.db.query("gpsReadings")
      .withIndex("by_device_recorded", (q) => q.eq("deviceId", args.deviceId).lte("recordedAt", args.before))
      .take(budget);
    for (const row of readings) await ctx.db.delete(row._id);
    budget -= readings.length;
    const events = budget > 0
      ? await ctx.db.query("emergencyEvents")
        .withIndex("by_device_created", (q) => q.eq("deviceId", args.deviceId).lte("createdAt", args.before))
        .take(budget)
      : [];
    for (const row of events) {
      if (row.clipStorageId !== undefined && (await ctx.db.system.get(row.clipStorageId))) {
        await ctx.storage.delete(row.clipStorageId);
      }
      await ctx.db.delete(row._id);
    }
    budget -= events.length;
    const deliveries = budget > 0
      ? await ctx.db.query("alertDeliveries")
        .withIndex("by_device_at", (q) => q.eq("deviceId", args.deviceId).lte("at", args.before))
        .take(budget)
      : [];
    for (const row of deliveries) await ctx.db.delete(row._id);
    budget -= deliveries.length;
    if (budget === 0) await ctx.scheduler.runAfter(0, internal.crons.purgeDevice, args);
    return { deleted: DELETE_BUDGET - budget };
  },
});

/** Delete crash clips older than CLIP_RETENTION_MS (the events stay). Bounded per run. */
export const pruneClips = internalMutation({
  args: {},
  handler: async (ctx): Promise<{ deleted: number }> => {
    const cutoff = Date.now() - CLIP_RETENTION_MS;
    const old = await ctx.db.query("emergencyEvents")
      .withIndex("by_clip_uploaded", (q) => q.gte("clipUploadedAt", 0).lt("clipUploadedAt", cutoff))
      .take(DELETE_BUDGET);
    for (const row of old) await removeClip(ctx, row);
    if (old.length >= DELETE_BUDGET) await ctx.scheduler.runAfter(0, internal.crons.pruneClips, {});
    return { deleted: old.length };
  },
});

/**
 * Delete uploaded files that never became a crash clip: the device uploaded but its
 * /device/clip call never arrived. File storage holds nothing but clips, so any file older than
 * ORPHAN_CLIP_AGE_MS that no event points at is one of these. Bounded per run.
 */
export const pruneOrphanClips = internalMutation({
  args: { cursor: v.optional(v.union(v.string(), v.null())) },
  handler: async (ctx, args): Promise<{ deleted: number }> => {
    const cutoff = Date.now() - ORPHAN_CLIP_AGE_MS;
    // Pages through the old files (most are attached clips) so the sweep always reaches the end.
    const page = await ctx.db.system.query("_storage")
      .withIndex("by_creation_time", (q) => q.lt("_creationTime", cutoff))
      .paginate({ numItems: 200, cursor: args.cursor ?? null });
    let deleted = 0;
    for (const f of page.page) {
      const used = await ctx.db.query("emergencyEvents").withIndex("by_clip", (q) => q.eq("clipStorageId", f._id)).first();
      if (used) continue;
      await ctx.storage.delete(f._id);
      deleted++;
    }
    if (!page.isDone) await ctx.scheduler.runAfter(0, internal.crons.pruneOrphanClips, { cursor: page.continueCursor });
    return { deleted };
  },
});

const crons = cronJobs();
crons.daily("prune history", { hourUTC: 3, minuteUTC: 0 }, internal.crons.pruneHistory, {});
crons.hourly("prune attempts and claim codes", { minuteUTC: 17 }, internal.crons.pruneAttempts, {});
crons.hourly("prune alert invitations and logs", { minuteUTC: 41 }, internal.crons.pruneAlerts, {});
crons.daily("prune revoked upload tokens", { hourUTC: 3, minuteUTC: 30 }, internal.crons.pruneTokens, {});
crons.daily("prune crash clips", { hourUTC: 3, minuteUTC: 45 }, internal.crons.pruneClips, {});
crons.hourly("prune unattached clip uploads", { minuteUTC: 53 }, internal.crons.pruneOrphanClips, {});
export default crons;
