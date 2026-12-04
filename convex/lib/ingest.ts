import type { MutationCtx } from "../_generated/server";
import { fail, ownedDevice } from "./device";
import { Invalid, parseTelemetry, type ParsedTelemetry } from "./validate";

const MAX_CAPTURE_AGE_MS = 5000;
const PRUNE_BATCH = 20;

/**
 * Store a telemetry line for a device owned by `ownerId`. Same order as the old
 * ingest-telemetry function. `capturedAt` (ms) is when the client read the line; a
 * queued mutation replayed after a reconnect must not be stored as current.
 */
export async function ingestForOwner(
  ctx: MutationCtx,
  ownerId: string,
  args: { deviceId: string; telemetry?: unknown; capturedAt?: number },
) {
  const device = await ownedDevice(ctx, ownerId, args.deviceId);
  if (!device) return fail("Device not found.");
  if (!device.isActive) return fail("This device is inactive.");

  let t: ParsedTelemetry;
  try {
    t = parseTelemetry(args.telemetry);
  } catch (e) {
    if (e instanceof Invalid) return fail(e.message);
    throw e;
  }

  const now = Date.now();
  if (args.capturedAt !== undefined && now - args.capturedAt > MAX_CAPTURE_AGE_MS) {
    return fail("Reading is too old to store.");
  }

  // Latest state only: one row per device, overwritten on every line.
  const status = {
    deviceId: device._id,
    fix: t.fix,
    latitude: t.latitude ?? undefined,
    longitude: t.longitude ?? undefined,
    speedKmph: t.speedKmph ?? undefined,
    satellites: t.satellites ?? undefined,
    hdop: t.hdop ?? undefined,
    fixAgeMs: t.fixAgeMs ?? undefined,
    firmwareVersion: t.fw ?? undefined,
    receivedAt: now,
  };
  const existing = await ctx.db.query("deviceStatus")
    .withIndex("by_device", (q) => q.eq("deviceId", device._id)).unique();
  if (existing) await ctx.db.replace(existing._id, status);
  else await ctx.db.insert("deviceStatus", status);

  // Only touch the device row when the firmware changes (queries on it re-run on every write).
  if (t.fw && t.fw !== device.firmwareVersion) await ctx.db.patch(device._id, { firmwareVersion: t.fw });

  // History is opt-in per device and only for valid fixes.
  let storedHistory = false;
  if (device.storeHistory && t.fix) {
    await ctx.db.insert("gpsReadings", {
      deviceId: device._id,
      latitude: t.latitude!,
      longitude: t.longitude!,
      speedKmph: t.speedKmph ?? undefined,
      satellites: t.satellites ?? undefined,
      hdop: t.hdop ?? undefined,
      fixAgeMs: t.fixAgeMs ?? undefined,
      recordedAt: now,
    });
    storedHistory = true;
    // Inline prune, capped; the daily cron clears any larger backlog.
    const cutoff = now - device.historyRetentionDays * 864e5;
    const old = await ctx.db.query("gpsReadings")
      .withIndex("by_device_recorded", (q) => q.eq("deviceId", device._id).lt("recordedAt", cutoff))
      .take(PRUNE_BATCH);
    for (const row of old) await ctx.db.delete(row._id);
  }

  return { success: true as const, received_at: new Date(now).toISOString(), fix: t.fix, stored_history: storedHistory };
}
