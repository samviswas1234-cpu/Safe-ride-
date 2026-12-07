import { convexTest } from "convex-test";
import { beforeEach, describe, expect, test } from "vitest";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { DUPLICATE_WINDOW_MS } from "./lib/report";
import schema from "./schema";
import { CANCEL, CRASH, deletedDeviceId, HEAD, seedDevice, type T, type TI, wire } from "./testHelpers";

const modules = import.meta.glob("./**/*.*s");

let t: T;
let D1: Id<"devices">;
const alice = () => t.withIdentity({ subject: "user_alice" });
const bob = () => t.withIdentity({ subject: "user_bob" });

async function reset(device = {}) {
  t = convexTest(schema, modules);
  D1 = await seedDevice(t, { ownerId: "user_alice", ...device });
}
const events = () => t.run((ctx) => ctx.db.query("emergencyEvents").collect());
const send = (event: unknown, who: () => TI = alice, deviceId: string = D1) =>
  who().mutation(api.events.report, wire({ deviceId, event }));
async function rejected(r: { success: boolean; error?: string }) {
  expect(r.success).toBe(false);
  expect(r.error).toBeTruthy();
  expect(await events()).toHaveLength(0);
}

beforeEach(() => reset());

describe("events.report", () => {
  test("auth: signed-out rejected", async () => {
    const none = await t.mutation(api.events.report, { deviceId: D1, event: CRASH });
    expect(none).toEqual({ success: false, error: "Sign in first." });
    await rejected(none);
  });

  test("bad device id rejected", async () => {
    await rejected(await send(CRASH, alice, "not-a-uuid"));
    expect(await send(CRASH, alice, "not-a-uuid")).toEqual({ success: false, error: "Device not found." });
  });

  test("not owner / unknown device / unowned device rejected", async () => {
    const other = await send(CRASH, bob);
    expect(other).toEqual({ success: false, error: "Device not found." });
    await rejected(other);
    await rejected(await send(CRASH, alice, await deletedDeviceId(t)));
    await reset({ ownerId: undefined });
    await rejected(await send(CRASH));
  });

  test("inactive device rejected", async () => {
    await reset({ isActive: false });
    const r = await send(CRASH);
    expect(r).toEqual({ success: false, error: "This device is inactive." });
    await rejected(r);
  });

  test("invalid event payloads rejected", async () => {
    await rejected(await send(undefined));
    await rejected(await send("crash"));
    await rejected(await send([CRASH]));
    await rejected(await send({ ...CRASH, type: "gps" }));
    await rejected(await send({ ...CRASH, type: undefined }));
    await rejected(await send({ ...CRASH, event: "explosion" }));
    await rejected(await send({ ...CRASH, event: undefined }));
    expect(await send({ ...CRASH, id: -1 })).toEqual({ success: false, error: "id must be an integer from 0 to 65535." });
    await rejected(await send({ ...CRASH, id: 65536 }));
    await rejected(await send({ ...CRASH, id: 1.5 }));
    await rejected(await send({ ...CRASH, id: "3" }));
    await rejected(await send({ ...CRASH, id: undefined }));
    expect(await send({ ...CRASH, source: "meteor" })).toEqual({ success: false, error: "Invalid source." });
    await rejected(await send({ ...CRASH, source: undefined }));
    await rejected(await send({ ...CRASH, speed_before: -1 }));
    await rejected(await send({ ...CRASH, speed_before: 501 }));
    await rejected(await send({ ...CRASH, speed_after: "fast" }));
    await rejected(await send({ ...CRASH, peak_g: -2 }));
    await rejected(await send({ ...CRASH, peak_g: 201 }));
    await rejected(await send({ ...CRASH, lat: 91 }));
    await rejected(await send({ ...CRASH, lon: -181 }));
    const lonOnly = await send({ ...CRASH, lat: null }); // lon without lat
    expect(lonOnly).toEqual({ success: false, error: "lat and lon must be given together." });
    await rejected(lonOnly);
    await rejected(await send({ ...CRASH, lon: null })); // lat without lon
    await rejected(await send({ ...CANCEL, id: 70000 }));
    await rejected(await send({ ...CANCEL, id: undefined }));
  });

  test("detected crash is stored with status 'detected' and mapped fields", async () => {
    const r = await send({ ...CRASH, extra: "ignored" });
    expect(r.success).toBe(true);
    const rows = await events();
    expect(rows).toHaveLength(1);
    const row = rows[0];
    expect(row).toMatchObject({
      deviceId: D1, eventType: "crash", eventStatus: "detected", source: "gps_decel", deviceEventId: 3,
      latitude: 8.7642, longitude: 78.1348, speedBefore: 62.5, speedAfter: 1.2,
    });
    expect(row.peakG).toBeUndefined();
    expect(row.createdAt).toBeTypeOf("number");
    expect("extra" in row).toBe(false);
    expect((r as { event_id: string }).event_id).toBe(row._id);
  });

  test("impact crash is 'detected'; simulated crash is 'test'", async () => {
    await send({ ...CRASH, id: 1, source: "impact", peak_g: 9.5 });
    await send({ ...CRASH, id: 2, source: "simulated" });
    const rows = await events();
    expect(rows[0].eventStatus).toBe("detected");
    expect(rows[0].peakG).toBe(9.5);
    expect(rows[1].eventStatus).toBe("test");
    expect(rows[1].source).toBe("simulated");
  });

  test("crash without position or numbers stores nothing for them", async () => {
    const r = await send({ ...HEAD, event: "crash", id: 0, source: "impact" });
    expect(r.success).toBe(true);
    const row = (await events())[0];
    expect(row.latitude).toBeUndefined();
    expect(row.longitude).toBeUndefined();
    expect(row.speedBefore).toBeUndefined();
    expect(row.peakG).toBeUndefined();
    expect(row.deviceEventId).toBe(0);
  });

  test("crash_cancelled cancels the matching crash", async () => {
    await send(CRASH);
    await send({ ...CRASH, id: 4 });
    const r = await send(CANCEL);
    expect(r.success).toBe(true);
    const [a, b] = await events();
    expect(a.eventStatus).toBe("cancelled");
    expect(a.cancelledAt).toBeTypeOf("number");
    expect((r as { event_id: string }).event_id).toBe(a._id);
    expect(b.eventStatus).toBe("detected"); // a different device event id is untouched
    expect(b.cancelledAt).toBeUndefined();
  });

  test("cancelling a simulated crash keeps it a test and records when it was cancelled", async () => {
    await send({ ...CRASH, source: "simulated" });
    expect((await send(CANCEL)).success).toBe(true);
    const [e] = await events();
    expect(e.eventStatus).toBe("test");
    expect(e.cancelledAt).toBeTypeOf("number");
    // Same as a real one: a repeat of the cancel is a duplicate, and the status does not change.
    expect(await send(CANCEL)).toMatchObject({ success: true, duplicate: true });
    expect((await events())[0].eventStatus).toBe("test");
    expect((await alice().query(api.events.recent, { deviceId: D1 }))[0]).toMatchObject({ event_status: "test" });
    expect((await alice().query(api.events.recent, { deviceId: D1 }))[0].cancelled_at).toBeTypeOf("number");
  });

  test("crash_cancelled with no matching crash fails", async () => {
    expect(await send(CANCEL)).toEqual({ success: false, error: "No matching crash to cancel." });
    await send({ ...CRASH, id: 9 });
    expect((await send(CANCEL) as { error: string }).error).toBe("No matching crash to cancel."); // wrong id
    expect((await events())[0].eventStatus).toBe("detected");
  });

  test("cancel hits only the newest crash when an id is reused", async () => {
    await send(CRASH); // older, id 3
    await send({ ...CRASH, speed_before: 40 }); // newer, id 3 (device rebooted and reused the id)
    expect((await send(CANCEL)).success).toBe(true);
    expect((await events())[0].eventStatus).toBe("detected");
    expect((await events())[1].eventStatus).toBe("cancelled");
    // The same cancel again (from a second path) is a no-op: it never reaches the older crash.
    expect(await send(CANCEL)).toMatchObject({ success: true, duplicate: true });
    expect((await events())[0].eventStatus).toBe("detected");
    // Long after the cancel, a stray cancel is refused again.
    await t.run(async (ctx) => {
      const [, newer] = await ctx.db.query("emergencyEvents").collect();
      await ctx.db.patch(newer._id, { cancelledAt: Date.now() - DUPLICATE_WINDOW_MS - 1 });
    });
    expect((await send(CANCEL) as { error: string }).error).toBe("No matching crash to cancel.");
  });

  test("the same crash from two paths (device and phone) is stored once", async () => {
    const a = await send(CRASH) as { event_id: string };
    const b = await send(CRASH);
    expect(b).toEqual({ success: true, event_id: a.event_id, duplicate: true });
    expect(await events()).toHaveLength(1);
  });

  test("same id with different readings is a new crash (the id restarts after a reboot)", async () => {
    await send(CRASH);
    for (const change of [{ speed_before: 40 }, { speed_after: 0 }, { peak_g: 4.2 }, { lat: 8.7 }, { source: "impact" }]) {
      expect(await send({ ...CRASH, ...change })).not.toHaveProperty("duplicate");
    }
    expect(await events()).toHaveLength(6);
  });

  test("a repeat more than 10 minutes later is a new crash", async () => {
    await send(CRASH);
    await t.run(async (ctx) => {
      const [row] = await ctx.db.query("emergencyEvents").collect();
      await ctx.db.patch(row._id, { createdAt: Date.now() - DUPLICATE_WINDOW_MS - 1 });
    });
    expect(await send(CRASH)).not.toHaveProperty("duplicate");
    expect(await events()).toHaveLength(2);
  });

  test("the same cancel twice is applied once; a late repeat of the crash stays cancelled", async () => {
    await send(CRASH);
    const first = await send(CANCEL) as { event_id: string };
    expect(await send(CANCEL)).toEqual({ success: true, event_id: first.event_id, duplicate: true });
    expect(await send(CRASH)).toMatchObject({ success: true, event_id: first.event_id, duplicate: true });
    const rows = await events();
    expect(rows).toHaveLength(1);
    expect(rows[0].eventStatus).toBe("cancelled");
  });

  test("cancel cannot touch another device's or another owner's crash", async () => {
    const other = await seedDevice(t, { deviceCode: "SR-OTHER", ownerId: "user_bob" });
    await t.run((ctx) =>
      ctx.db.insert("emergencyEvents", {
        deviceId: other, eventType: "crash", eventStatus: "detected", deviceEventId: 3, createdAt: Date.now(),
      })
    );
    const r = await send(CANCEL);
    expect((r as { error: string }).error).toBe("No matching crash to cancel.");
    expect((await events())[0].eventStatus).toBe("detected");
    const bobCancel = await send(CANCEL, bob);
    expect((bobCancel as { error: string }).error).toBe("Device not found.");
  });

  test("recent returns newest first, snake_case, with a limit", async () => {
    await send({ ...CRASH, id: 1 });
    await send({ ...CRASH, id: 2, source: "simulated" });
    await send({ ...CRASH, id: 5 });
    await send({ ...CANCEL, id: 1 });
    const rows = await alice().query(api.events.recent, { deviceId: D1 });
    expect(rows.map((r) => r.device_event_id)).toEqual([5, 2, 1]);
    expect(rows[2]).toMatchObject({
      event_type: "crash", event_status: "cancelled", source: "gps_decel", peak_g: null, latitude: 8.7642,
    });
    expect(rows[2].cancelled_at).toBeTypeOf("number");
    expect(rows[1].event_status).toBe("test");
    const one = await alice().query(api.events.recent, { deviceId: D1, limit: 1 });
    expect(one.map((r) => r.device_event_id)).toEqual([5]);
  });
});
