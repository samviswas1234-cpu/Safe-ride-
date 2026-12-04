import { internal } from "../_generated/api";
import type { MutationCtx } from "../_generated/server";
import { hasActiveContact } from "../alerts";
import { ALERT_DELAY_MS } from "./alerts";
import { fail, ownedDevice } from "./device";
import { Invalid, parseEvent, type ParsedEvent } from "./validate";

/** Record a crash event, or cancel the newest open crash with the same device event id. */
export async function reportForOwner(
  ctx: MutationCtx,
  ownerId: string,
  args: { deviceId: string; event?: unknown },
) {
  const device = await ownedDevice(ctx, ownerId, args.deviceId);
  if (!device) return fail("Device not found.");
  if (!device.isActive) return fail("This device is inactive.");

  let ev: ParsedEvent;
  try {
    ev = parseEvent(args.event);
  } catch (e) {
    if (e instanceof Invalid) return fail(e.message);
    throw e;
  }

  const now = Date.now();
  if (ev.kind === "crash") {
    // A simulated crash is a test, never a detected one.
    const id = await ctx.db.insert("emergencyEvents", {
      deviceId: device._id,
      eventType: "crash",
      eventStatus: ev.source === "simulated" ? "test" : "detected",
      source: ev.source,
      deviceEventId: ev.id,
      latitude: ev.latitude ?? undefined,
      longitude: ev.longitude ?? undefined,
      speedBefore: ev.speedBefore ?? undefined,
      speedAfter: ev.speedAfter ?? undefined,
      peakG: ev.peakG ?? undefined,
      createdAt: now,
    });
    // Alert the emergency contacts once the rider's cancel window has passed, unless cancelled
    // by then. Simulated crashes (tests) never alert anyone.
    if (ev.source !== "simulated" && (await hasActiveContact(ctx, device._id))) {
      await ctx.scheduler.runAfter(ALERT_DELAY_MS, internal.alertsSend.deliver, {
        deviceId: device._id,
        eventId: id,
        kind: "crash",
      });
    }
    return { success: true as const, event_id: id as string };
  }

  // crash_cancelled: close the newest still-open crash with this device event id.
  const open = await ctx.db.query("emergencyEvents")
    .withIndex("by_device_event_created", (q) => q.eq("deviceId", device._id).eq("deviceEventId", ev.id))
    .order("desc")
    .filter((q) => q.and(q.eq(q.field("eventType"), "crash"), q.eq(q.field("cancelledAt"), undefined)))
    .first();
  if (!open) return fail("No matching crash to cancel.");
  await ctx.db.patch(open._id, { eventStatus: "cancelled", cancelledAt: now });
  // Cancelled after the alert already went out: tell the contacts it is a false alarm.
  const alerted = await ctx.db.query("alertDeliveries").withIndex("by_event", (q) => q.eq("eventId", open._id))
    .filter((q) => q.and(q.eq(q.field("kind"), "crash"), q.eq(q.field("ok"), true))).first();
  if (alerted) {
    await ctx.scheduler.runAfter(0, internal.alertsSend.deliver, { deviceId: device._id, eventId: open._id, kind: "cancelled" });
  }
  return { success: true as const, event_id: open._id as string };
}
