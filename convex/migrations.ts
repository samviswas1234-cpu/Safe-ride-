// One-off import of the old Supabase data. The export script writes JSON lines to a
// staging file, `npx convex import --table legacyImport <file> --append` loads them, and
// `migrations:apply` turns them into real rows. Each staging row is
// {kind, legacyId, row}; `row` is one of (all *_ms fields are epoch milliseconds, nulls ok):
//   device     owner_id (Clerk user id), device_code, display_name, is_active, firmware_version,
//              claimed_at_ms, store_history, history_retention_days, created_at_ms
//   status     device_legacy_id, fix, latitude, longitude, speed_kmph, satellites, hdop,
//              fix_age_ms, firmware_version, received_at_ms
//   reading    device_legacy_id, latitude, longitude, speed_kmph, satellites, hdop,
//              fix_age_ms, recorded_at_ms
//   event      device_legacy_id, event_type, event_status, source, device_event_id, latitude,
//              longitude, speed_before, speed_after, peak_g, cancelled_at_ms, created_at_ms
//   claimCode  device_legacy_id, code_hash, expires_at_ms, used_at_ms, created_at_ms
// apply is safe to run twice: rows that already exist are skipped. Afterwards check
// `migrations:counts`, then run `migrations:clearStaging`.
import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { internalMutation, internalQuery, type MutationCtx } from "./_generated/server";

const PAGE_SIZE = 100;
const CLEAR_BUDGET = 500;
const PHASES = ["device", "status", "reading", "event", "claimCode"] as const;
type Phase = (typeof PHASES)[number];
const phaseValidator = v.union(
  v.literal("device"),
  v.literal("status"),
  v.literal("reading"),
  v.literal("event"),
  v.literal("claimCode"),
);

type Tally = { inserted: number; skipped: number; orphaned: number };

// null -> undefined, so the field is left out of the document.
const opt = <T>(x: T | null | undefined): T | undefined => x ?? undefined;

async function deviceIdFor(ctx: MutationCtx, legacyId: string) {
  const d = await ctx.db.query("devices").withIndex("by_legacy_id", (q) => q.eq("legacyId", legacyId)).first();
  return d?._id ?? null;
}

async function applyRow(ctx: MutationCtx, kind: Phase, legacyId: string, r: any, tally: Tally) {
  if (kind === "device") {
    if (await deviceIdFor(ctx, legacyId)) return void tally.skipped++;
    const sameCode = await ctx.db.query("devices").withIndex("by_code", (q) => q.eq("deviceCode", r.device_code)).first();
    if (sameCode) {
      // Already created by hand: adopt it so the other rows can find it.
      if (sameCode.legacyId === undefined) await ctx.db.patch(sameCode._id, { legacyId });
      return void tally.skipped++;
    }
    await ctx.db.insert("devices", {
      deviceCode: r.device_code,
      displayName: r.display_name ?? "SafeRide device",
      ownerId: opt(r.owner_id),
      isActive: r.is_active ?? true,
      firmwareVersion: opt(r.firmware_version),
      claimedAt: opt(r.claimed_at_ms),
      storeHistory: r.store_history ?? false,
      historyRetentionDays: r.history_retention_days ?? 7,
      createdAt: r.created_at_ms ?? Date.now(),
      legacyId,
    });
    return void tally.inserted++;
  }

  const deviceId = await deviceIdFor(ctx, r.device_legacy_id);
  if (!deviceId) return void tally.orphaned++;

  if (kind === "status") {
    const doc = {
      deviceId,
      fix: r.fix,
      latitude: opt<number>(r.latitude),
      longitude: opt<number>(r.longitude),
      speedKmph: opt<number>(r.speed_kmph),
      satellites: opt<number>(r.satellites),
      hdop: opt<number>(r.hdop),
      fixAgeMs: opt<number>(r.fix_age_ms),
      firmwareVersion: opt<string>(r.firmware_version),
      receivedAt: r.received_at_ms,
    };
    const existing = await ctx.db.query("deviceStatus").withIndex("by_device", (q) => q.eq("deviceId", deviceId)).unique();
    if (existing) {
      await ctx.db.replace(existing._id, doc);
      return void tally.skipped++;
    }
    await ctx.db.insert("deviceStatus", doc);
    return void tally.inserted++;
  }

  if (kind === "reading") {
    const dup = await ctx.db.query("gpsReadings")
      .withIndex("by_device_recorded", (q) => q.eq("deviceId", deviceId).eq("recordedAt", r.recorded_at_ms)).first();
    if (dup) return void tally.skipped++;
    await ctx.db.insert("gpsReadings", {
      deviceId,
      latitude: r.latitude,
      longitude: r.longitude,
      speedKmph: opt<number>(r.speed_kmph),
      satellites: opt<number>(r.satellites),
      hdop: opt<number>(r.hdop),
      fixAgeMs: opt<number>(r.fix_age_ms),
      recordedAt: r.recorded_at_ms,
    });
    return void tally.inserted++;
  }

  if (kind === "event") {
    const sameTime = await ctx.db.query("emergencyEvents")
      .withIndex("by_device_created", (q) => q.eq("deviceId", deviceId).eq("createdAt", r.created_at_ms)).collect();
    if (sameTime.some((e: Doc<"emergencyEvents">) => e.legacyId === legacyId)) return void tally.skipped++;
    await ctx.db.insert("emergencyEvents", {
      deviceId,
      eventType: r.event_type,
      eventStatus: r.event_status,
      source: opt(r.source),
      deviceEventId: opt<number>(r.device_event_id),
      latitude: opt<number>(r.latitude),
      longitude: opt<number>(r.longitude),
      speedBefore: opt<number>(r.speed_before),
      speedAfter: opt<number>(r.speed_after),
      peakG: opt<number>(r.peak_g),
      cancelledAt: opt<number>(r.cancelled_at_ms),
      createdAt: r.created_at_ms,
      legacyId,
    });
    return void tally.inserted++;
  }

  // claimCode
  const dup = await ctx.db.query("claimCodes").withIndex("by_hash", (q) => q.eq("codeHash", r.code_hash)).first();
  if (dup) return void tally.skipped++;
  await ctx.db.insert("claimCodes", {
    deviceId,
    codeHash: r.code_hash,
    expiresAt: r.expires_at_ms,
    usedAt: opt<number>(r.used_at_ms),
    createdAt: r.created_at_ms ?? Date.now(),
  });
  tally.inserted++;
}

/**
 * Apply one page of staged rows, in dependency order (device, status, reading, event,
 * claimCode), then schedule the next page until everything is done. Returns the tally of
 * this page.
 */
export const apply = internalMutation({
  args: { phase: v.optional(phaseValidator), cursor: v.optional(v.union(v.string(), v.null())) },
  handler: async (ctx, args): Promise<{ phase: Phase; inserted: number; skipped: number; orphaned: number; done: boolean }> => {
    const phase: Phase = args.phase ?? PHASES[0];
    const page = await ctx.db.query("legacyImport")
      .withIndex("by_kind", (q) => q.eq("kind", phase))
      .paginate({ numItems: PAGE_SIZE, cursor: args.cursor ?? null });
    const tally: Tally = { inserted: 0, skipped: 0, orphaned: 0 };
    for (const staged of page.page) await applyRow(ctx, phase, staged.legacyId, staged.row, tally);

    let done = false;
    if (!page.isDone) {
      await ctx.scheduler.runAfter(0, internal.migrations.apply, { phase, cursor: page.continueCursor });
    } else if (PHASES.indexOf(phase) < PHASES.length - 1) {
      await ctx.scheduler.runAfter(0, internal.migrations.apply, { phase: PHASES[PHASES.indexOf(phase) + 1], cursor: null });
    } else {
      done = true;
    }
    return { phase, ...tally, done };
  },
});

/** Row counts of every table, and of each staged kind, to compare with the export. */
export const counts = internalQuery({
  args: {},
  handler: async (ctx) => {
    const n = async (rows: Promise<unknown[]>) => (await rows).length;
    const staged: Record<string, number> = {};
    for (const kind of PHASES) {
      staged[kind] = await n(ctx.db.query("legacyImport").withIndex("by_kind", (q) => q.eq("kind", kind)).collect());
    }
    return {
      devices: await n(ctx.db.query("devices").collect()),
      deviceStatus: await n(ctx.db.query("deviceStatus").collect()),
      gpsReadings: await n(ctx.db.query("gpsReadings").collect()),
      emergencyEvents: await n(ctx.db.query("emergencyEvents").collect()),
      claimCodes: await n(ctx.db.query("claimCodes").collect()),
      pairingAttempts: await n(ctx.db.query("pairingAttempts").collect()),
      legacyImport: staged,
    };
  },
});

/** Delete the staging rows (bounded per run; reschedules itself). Run after counts match. */
export const clearStaging = internalMutation({
  args: {},
  handler: async (ctx): Promise<{ deleted: number }> => {
    const rows = await ctx.db.query("legacyImport").take(CLEAR_BUDGET);
    for (const row of rows) await ctx.db.delete(row._id);
    if (rows.length === CLEAR_BUDGET) await ctx.scheduler.runAfter(0, internal.migrations.clearStaging, {});
    return { deleted: rows.length };
  },
});
