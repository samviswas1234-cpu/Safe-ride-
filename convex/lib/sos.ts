import { internal } from "../_generated/api";
import type { MutationCtx } from "../_generated/server";
import { hasActiveContact } from "../alerts";
import { SOS_DEDUPE_MS } from "./alerts";
import { fail, ownedDevice } from "./device";

function coordinate(v: number | undefined, limit: number): number | null | "bad" {
  if (v === undefined) return null;
  return Number.isFinite(v) && Math.abs(v) <= limit ? v : "bad";
}

/**
 * The owner pressed SOS in the phone app. Unlike a crash there is no cancel window: contacts
 * are alerted at once. A second press within a minute counts once. `latitude`/`longitude`
 * are the phone's position; without them the alert falls back to the device's last position.
 */
export async function sosForOwner(
  ctx: MutationCtx,
  ownerId: string,
  args: { deviceId: string; latitude?: number; longitude?: number },
) {
  const device = await ownedDevice(ctx, ownerId, args.deviceId);
  if (!device) return fail("Device not found.");
  if (!device.isActive) return fail("This device is inactive.");
  const lat = coordinate(args.latitude, 90);
  const lon = coordinate(args.longitude, 180);
  if (lat === "bad") return fail("Invalid latitude.");
  if (lon === "bad") return fail("Invalid longitude.");
  if ((lat === null) !== (lon === null)) return fail("latitude and longitude must be given together.");

  const now = Date.now();
  const recent = await ctx.db.query("emergencyEvents")
    .withIndex("by_device_created", (q) => q.eq("deviceId", device._id).gte("createdAt", now - SOS_DEDUPE_MS))
    .filter((q) => q.eq(q.field("eventType"), "sos"))
    .first();
  if (recent) return { success: true as const, event_id: recent._id as string, duplicate: true as const };

  const id = await ctx.db.insert("emergencyEvents", {
    deviceId: device._id,
    eventType: "sos",
    eventStatus: "confirmed",
    source: "app",
    latitude: lat ?? undefined,
    longitude: lon ?? undefined,
    createdAt: now,
  });
  if (!(await hasActiveContact(ctx, device._id))) {
    return { success: true as const, event_id: id as string, no_contacts: true as const };
  }
  await ctx.scheduler.runAfter(0, internal.alertsSend.deliver, { deviceId: device._id, eventId: id, kind: "sos" });
  return { success: true as const, event_id: id as string };
}

/**
 * Skip the rest of the cancel window for a detected crash: alert contacts now. The scheduled
 * delivery still runs at 15 s but finds every contact already alerted (alerts.alertPayload).
 */
export async function sendNowForOwner(ctx: MutationCtx, ownerId: string, args: { deviceId: string; eventId: string }) {
  const device = await ownedDevice(ctx, ownerId, args.deviceId);
  if (!device) return fail("Device not found.");
  const eventId = ctx.db.normalizeId("emergencyEvents", args.eventId);
  const event = eventId ? await ctx.db.get(eventId) : null;
  if (!event || event.deviceId !== device._id || event.eventType !== "crash") return fail("Crash not found.");
  if (event.source === "simulated") return fail("Simulated crashes never alert anyone.");
  if (event.eventStatus !== "detected" || event.cancelledAt !== undefined) return fail("This crash was cancelled.");
  if (!(await hasActiveContact(ctx, device._id))) return fail("Add and confirm an emergency contact first.");
  await ctx.scheduler.runAfter(0, internal.alertsSend.deliver, { deviceId: device._id, eventId: event._id, kind: "crash" });
  return { success: true as const, event_id: event._id as string };
}
