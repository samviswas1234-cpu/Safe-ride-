import type { MutationCtx } from "../_generated/server";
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
  return { success: true as const, event_id: open._id as string };
}
