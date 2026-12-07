import { internal } from "../_generated/api";
import type { MutationCtx } from "../_generated/server";
import { hasActiveContact } from "../alerts";
import { ALERT_CAP_WINDOW_MS, ALERT_DELAY_MS, MAX_ALERTED_CRASHES } from "./alerts";
import { fail, ownedDevice } from "./device";
import { Invalid, parseEvent, type ParsedEvent } from "./validate";

/**
 * The same crash can arrive twice: from the device over Wi-Fi and from the owner's phone (or a
 * laptop) forwarding the same line. A repeat within this long counts once. It matches the
 * firmware's 10 minutes of retries (EVENT_GIVE_UP_MS).
 */
export const DUPLICATE_WINDOW_MS = 10 * 60_000;

const same = (a: number | null | undefined, b: number | null | undefined) => (a ?? null) === (b ?? null);

/**
 * Record a crash event, or cancel the device's newest crash with the same device event id.
 * A repeat of either (same crash reported by a second path) returns the first one with
 * `duplicate: true` and changes nothing, so contacts are alerted once and one cancel stops it.
 */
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
    // The crash id restarts at 0 on every boot, so a repeat must also be recent and carry the
    // same readings: a new crash after a reboot that reuses the id is still recorded.
    const recent = await ctx.db.query("emergencyEvents")
      .withIndex("by_device_event_created", (q) =>
        q.eq("deviceId", device._id).eq("deviceEventId", ev.id).gte("createdAt", now - DUPLICATE_WINDOW_MS))
      .collect();
    // With a boot counter (UNO 1.3.0+), (boot, id) names the crash, so a repeat is recognised
    // directly. Without one, fall back to comparing the readings.
    const first = ev.boot !== null
      ? recent.find((e) => e.eventType === "crash" && e.bootId === ev.boot)
      : recent.find((e) =>
        e.eventType === "crash" && e.bootId === undefined && e.source === ev.source &&
        same(e.latitude, ev.latitude) && same(e.longitude, ev.longitude) &&
        same(e.speedBefore, ev.speedBefore) && same(e.speedAfter, ev.speedAfter) && same(e.peakG, ev.peakG)
      );
    if (first) return { success: true as const, event_id: first._id as string, duplicate: true as const };

    // Alert only if there is someone to alert, the crash is real, and this device has not
    // already had its share of alerts: a faulty sensor must not wake contacts again and again.
    // A repeat of the same crash returned above, so it never counts twice.
    let alert = ev.source !== "simulated" && (await hasActiveContact(ctx, device._id));
    let suppressed = false;
    if (alert) {
      const alerted = await ctx.db.query("emergencyEvents")
        .withIndex("by_device_created", (q) => q.eq("deviceId", device._id).gte("createdAt", now - ALERT_CAP_WINDOW_MS))
        .filter((q) => q.eq(q.field("alertScheduled"), true))
        .take(MAX_ALERTED_CRASHES);
      if (alerted.length >= MAX_ALERTED_CRASHES) {
        alert = false;
        suppressed = true;
      }
    }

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
      bootId: ev.boot ?? undefined,
      positionAgeMs: ev.fixAgeMs ?? undefined,
      deviceTime: ev.deviceTime ?? undefined,
      alertScheduled: alert ? true : undefined,
      createdAt: now,
    });
    // Alert the emergency contacts once the rider's cancel window has passed, unless cancelled
    // by then. Simulated crashes (tests) never alert anyone.
    if (alert) {
      await ctx.scheduler.runAfter(ALERT_DELAY_MS, internal.alertsSend.deliver, {
        deviceId: device._id,
        eventId: id,
        kind: "crash",
      });
    }
    return suppressed
      ? { success: true as const, event_id: id as string, alert_suppressed: true as const }
      : { success: true as const, event_id: id as string };
  }

  // crash_cancelled: the device can only cancel its current alert, which is the newest crash
  // with this id. Older ones with the same id are from before a reboot and are left alone.
  const open = await ctx.db.query("emergencyEvents")
    .withIndex("by_device_event_created", (q) => q.eq("deviceId", device._id).eq("deviceEventId", ev.id))
    .order("desc")
    .filter((q) =>
      ev.boot === null
        ? q.eq(q.field("eventType"), "crash")
        : q.and(q.eq(q.field("eventType"), "crash"), q.eq(q.field("bootId"), ev.boot))
    )
    .first();
  if (!open) return fail("No matching crash to cancel.");
  if (open.cancelledAt !== undefined) {
    // The same cancel from a second path: already done, and no second "all clear".
    if (now - open.cancelledAt <= DUPLICATE_WINDOW_MS) {
      return { success: true as const, event_id: open._id as string, duplicate: true as const };
    }
    return fail("No matching crash to cancel.");
  }
  // A simulated crash stays a test: it must never read as a real crash that was cancelled.
  await ctx.db.patch(open._id, { eventStatus: open.eventStatus === "test" ? "test" : "cancelled", cancelledAt: now });
  // Cancelled after the alert already went out: tell the contacts it is a false alarm.
  const alerted = await ctx.db.query("alertDeliveries").withIndex("by_event", (q) => q.eq("eventId", open._id))
    .filter((q) => q.and(q.eq(q.field("kind"), "crash"), q.eq(q.field("ok"), true))).first();
  if (alerted) {
    await ctx.scheduler.runAfter(0, internal.alertsSend.deliver, { deviceId: device._id, eventId: open._id, kind: "cancelled" });
  }
  return { success: true as const, event_id: open._id as string };
}
