// UNO + ESP32-CAM additions: boot ids, position age and GPS time on crash events, acknowledge,
// crash clips in file storage (upload, owner viewing, retention) and ESP32-CAM health.
import { convexTest } from "convex-test";
import { beforeEach, describe, expect, test } from "vitest";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { alertMessage, STALE_POSITION_MS } from "./lib/alerts";
import { CLIP_MAX_EVENT_AGE_MS, CLIP_RETENTION_MS, ORPHAN_CLIP_AGE_MS } from "./lib/clip";
import { parseEvent } from "./lib/validate";
import schema from "./schema";
import { CRASH, DAY, HEAD, seedDevice, type T, wire } from "./testHelpers";

const modules = import.meta.glob("./**/*.*s");

let t: T;
let D1: Id<"devices">;
const alice = () => t.withIdentity({ subject: "user_alice" });
const bob = () => t.withIdentity({ subject: "user_bob" });

const UNO = { device: "SafeRide-UNO", fw: "1.3.0", type: "event" };
const UNO_CRASH = { ...UNO, event: "crash", id: 3, boot: 42, source: "gps_decel", speed_before: 40, speed_after: 0, peak_g: null, lat: 9.14644, lon: 77.83164, fix_age_ms: 800, utc: null as string | null };
const UNO_CANCEL = { ...UNO, event: "crash_cancelled", id: 3, boot: 42 };
const HEALTH = { type: "health", cam: "ok", sd: "ok", sd_free_mb: 14980, last_segment_ago_s: 4, uno_link: true, fw: "0.2.0" };

beforeEach(async () => {
  t = convexTest(schema, modules);
  D1 = await seedDevice(t, { ownerId: "user_alice" });
});

const events = () => t.run((ctx) => ctx.db.query("emergencyEvents").collect());
const files = () => t.run((ctx) => ctx.db.system.query("_storage").collect());
const report = (event: unknown) => alice().mutation(api.events.report, wire({ deviceId: D1, event }));
const issue = async () => (await t.mutation(internal.admin.issueDeviceToken, { deviceCode: "SR-DEMO-001" })).token;

async function post(path: string, token: string, body: unknown) {
  const res = await t.fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() as Record<string, unknown> };
}

/** Upload `bytes` bytes to file storage, as the ESP32-CAM does with the upload URL. */
const upload = (bytes: number) => t.run((ctx) => ctx.storage.store(new Blob([new Uint8Array(bytes)], { type: "video/x-msvideo" })));

/** A crash (boot 42, id 3) with a clip requested and a file uploaded: returns the storage id. */
async function crashWithUpload(token: string, bytes = 1000) {
  await report(UNO_CRASH);
  expect((await post("/device/clip-url", token, { boot: 42, id: 3 })).status).toBe(200);
  return await upload(bytes);
}

describe("crash events with boot id, position age and GPS time", () => {
  test("the new fields are stored and returned by events.recent", async () => {
    const utc = new Date(Date.now() - 5000).toISOString().replace(/\.\d{3}Z$/, "Z");
    expect((await report({ ...UNO_CRASH, utc })).success).toBe(true);
    const [e] = await events();
    expect(e).toMatchObject({ bootId: 42, deviceEventId: 3, positionAgeMs: 800, deviceTime: Date.parse(utc) });
    const [row] = await alice().query(api.events.recent, { deviceId: D1 });
    expect(row).toMatchObject({ boot_id: 42, position_age_ms: 800, device_time: Date.parse(utc), has_clip: false, acknowledged_at: null });
  });

  test("bad boot, fix_age_ms and utc are refused; an implausible GPS date is ignored", async () => {
    for (const bad of [{ boot: -1 }, { boot: 70000 }, { boot: 1.5 }, { fix_age_ms: -3 }, { utc: "yesterday" }, { utc: "2026-12-07 16:20:31" }]) {
      expect((await report({ ...UNO_CRASH, ...bad })).success).toBe(false);
    }
    expect(await events()).toHaveLength(0);
    const now = Date.parse("2026-12-07T16:20:31Z");
    expect(parseEvent({ ...UNO_CRASH, utc: "1980-01-06T00:00:00Z" }, now)).toMatchObject({ deviceTime: null });
    expect(parseEvent({ ...UNO_CRASH, utc: "2026-12-07T16:20:00Z" }, now)).toMatchObject({ deviceTime: now - 31_000 });
  });

  test("a GPS with no date yet (utc 2000-00-00) does not get the crash refused", async () => {
    expect((await report({ ...UNO_CRASH, utc: "2000-00-00T00:00:00Z" })).success).toBe(true);
    const [e] = await events();
    expect(e.deviceTime).toBeUndefined();
  });

  test("with a boot id, a repeat is recognised by (boot, id) even if its readings differ", async () => {
    const first = await report(UNO_CRASH);
    const again = await report({ ...UNO_CRASH, speed_before: 41 });
    expect(again).toMatchObject({ success: true, duplicate: true, event_id: (first as { event_id: string }).event_id });
    expect(await events()).toHaveLength(1);
  });

  test("the same id after a reboot (new boot id) is a new crash, and cancel hits the right one", async () => {
    await report(UNO_CRASH);
    await report({ ...UNO_CRASH, boot: 43 });
    expect(await events()).toHaveLength(2);
    expect((await report(UNO_CANCEL)).success).toBe(true);
    const byBoot = Object.fromEntries((await events()).map((e) => [e.bootId, e.eventStatus]));
    expect(byBoot).toEqual({ 42: "cancelled", 43: "detected" });
  });

  test("old firmware without a boot id still deduplicates by readings", async () => {
    await report(CRASH);
    expect(await report(CRASH)).toMatchObject({ duplicate: true });
    expect(await report({ ...HEAD, event: "crash_cancelled", id: 3 })).toMatchObject({ success: true });
  });
});

describe("alerts say how old the crash position is", () => {
  const base = {
    kind: "crash" as const, deviceName: "Bike", at: 0, latitude: 9.1, longitude: 77.8, positionSource: "event" as const,
    speedBefore: null, speedAfter: null, peakG: null, medical: null,
  };
  test("a fresh position reads as from the crash report, a stale one as last known with its age", () => {
    expect(alertMessage({ ...base, positionAgeMs: 800 }).lines.join("\n")).toContain("Location (from the crash report)");
    expect(alertMessage({ ...base, positionAgeMs: null }).lines.join("\n")).toContain("Location (from the crash report)");
    const stale = alertMessage({ ...base, positionAgeMs: STALE_POSITION_MS + 10 * 60_000 }).lines.join("\n");
    expect(stale).toContain("last known position, 12 min before the crash");
  });

  test("alertPayload passes the event's position age and GPS time", async () => {
    await t.run((ctx) => ctx.db.insert("alertContacts", { deviceId: D1, channel: "email", email: "a@example.com", status: "active", unsubscribeToken: "x", createdAt: 0 }));
    const deviceTime = Date.now() - 60_000;
    const eventId = await t.run((ctx) =>
      ctx.db.insert("emergencyEvents", {
        deviceId: D1, eventType: "crash", eventStatus: "detected", source: "gps_decel", deviceEventId: 3, bootId: 42,
        latitude: 9.1, longitude: 77.8, positionAgeMs: 600_000, deviceTime, createdAt: Date.now(),
      })
    );
    const p = await t.query(internal.alerts.alertPayload, { deviceId: D1, eventId, kind: "crash" });
    expect("info" in p && p.info).toMatchObject({ positionSource: "event", positionAgeMs: 600_000, at: deviceTime });
  });
});

describe("events.acknowledge", () => {
  test("the owner marks an event handled once; others cannot", async () => {
    const { event_id } = await report(UNO_CRASH) as { event_id: string };
    expect(await bob().mutation(api.events.acknowledge, { eventId: event_id })).toEqual({ success: false, error: "Event not found." });
    expect(await t.mutation(api.events.acknowledge, { eventId: event_id })).toEqual({ success: false, error: "Sign in first." });
    const first = await alice().mutation(api.events.acknowledge, { eventId: event_id }) as { acknowledged_at: number };
    expect(first.acknowledged_at).toBeGreaterThan(0);
    expect(await alice().mutation(api.events.acknowledge, { eventId: event_id })).toEqual({ success: true, acknowledged_at: first.acknowledged_at, duplicate: true });
    expect(await alice().mutation(api.events.acknowledge, { eventId: "nope" })).toEqual({ success: false, error: "Event not found." });
  });
});

describe("crash clip upload", () => {
  test("upload URL, upload, attach: the owner can watch it, nobody else can", async () => {
    const token = await issue();
    await report(UNO_CRASH);
    const url = await post("/device/clip-url", token, { boot: 42, id: 3 });
    expect(url.status).toBe(200);
    expect(typeof url.body.upload_url).toBe("string");
    const storageId = await upload(1234);
    const attach = await post("/device/clip", token, { boot: 42, id: 3, storage_id: storageId, bytes: 1234, seq: 17, offset_ms: 12400 });
    expect(attach.status).toBe(200);
    const [e] = await events();
    expect(e).toMatchObject({ clipStorageId: storageId, clipBytes: 1234, clipOffsetMs: 12400 });

    const clip = await alice().query(api.events.clipUrl, { eventId: e._id });
    expect(clip?.url).toBeTruthy();
    expect(clip?.expires_at).toBe((e.clipUploadedAt as number) + CLIP_RETENTION_MS);
    expect(await bob().query(api.events.clipUrl, { eventId: e._id })).toBeNull();
    expect(await t.query(api.events.clipUrl, { eventId: e._id })).toBeNull();
    expect((await alice().query(api.events.recent, { deviceId: D1 }))[0]).toMatchObject({ has_clip: true, clip_bytes: 1234 });

    // A retry of the same attach (lost reply) is fine; a second clip for the crash is 409.
    expect((await post("/device/clip", token, { boot: 42, id: 3, storage_id: storageId, bytes: 1234 })).body).toMatchObject({ success: true, duplicate: true });
    expect((await post("/device/clip-url", token, { boot: 42, id: 3 })).status).toBe(409);
    const other = await upload(1234);
    expect((await post("/device/clip", token, { boot: 42, id: 3, storage_id: other, bytes: 1234 })).status).toBe(409);
    expect((await files()).map((f) => f._id)).toEqual([storageId]);
  });

  test("no URL for an unknown, too old or other device's crash; bad bodies are 400", async () => {
    const token = await issue();
    expect((await post("/device/clip-url", token, { boot: 42, id: 3 })).body.error).toBe("No matching crash.");
    await report(UNO_CRASH);
    expect((await post("/device/clip-url", token, { boot: 41, id: 3 })).status).toBe(400);
    for (const bad of [{}, { boot: 42 }, { boot: "42", id: 3 }, { boot: 42, id: -1 }, [1, 2]]) {
      expect((await post("/device/clip-url", token, bad)).status).toBe(400);
    }
    await t.run(async (ctx) => {
      for (const e of await ctx.db.query("emergencyEvents").collect()) await ctx.db.patch(e._id, { createdAt: Date.now() - CLIP_MAX_EVENT_AGE_MS - 1000 });
    });
    expect((await post("/device/clip-url", token, { boot: 42, id: 3 })).body.error).toBe("Crash is too old for a clip.");

    // Another device's token cannot reach this crash.
    const D2 = await seedDevice(t, { deviceCode: "SR-B", ownerId: "user_bob" });
    const tokenB = (await t.mutation(internal.admin.issueDeviceToken, { deviceCode: "SR-B" })).token;
    await t.run((ctx) => ctx.db.insert("emergencyEvents", { deviceId: D2, eventType: "crash", eventStatus: "detected", deviceEventId: 9, bootId: 1, createdAt: Date.now() }));
    expect((await post("/device/clip-url", tokenB, { boot: 42, id: 3 })).body.error).toBe("No matching crash.");
    expect((await post("/device/clip-url", "ab".repeat(32), { boot: 42, id: 3 })).status).toBe(401);
  });

  test("asking for upload URLs too fast is 429", async () => {
    const token = await issue();
    await report(UNO_CRASH);
    expect((await post("/device/clip-url", token, { boot: 42, id: 3 })).status).toBe(200);
    expect((await post("/device/clip-url", token, { boot: 42, id: 3 })).status).toBe(429);
  });

  test("a wrong size, missing request or unknown file is refused and the upload is deleted", async () => {
    const token = await issue();
    const storageId = await crashWithUpload(token, 1000);
    expect((await post("/device/clip", token, { boot: 42, id: 3, storage_id: storageId, bytes: 999 })).body.error).toBe("Clip size does not match.");
    expect(await files()).toHaveLength(0);
    expect((await events())[0].clipStorageId).toBeUndefined();

    expect((await post("/device/clip", token, { boot: 42, id: 3, storage_id: "garbage", bytes: 10 })).body.error).toBe("Invalid storage_id.");
    // A crash whose upload URL was never asked for cannot get a clip.
    await report({ ...UNO_CRASH, id: 4 });
    const stray = await upload(10);
    expect((await post("/device/clip", token, { boot: 42, id: 4, storage_id: stray, bytes: 10 })).body.error).toBe("No upload was started for this crash.");
    expect(await files()).toHaveLength(0);
  });

  test("the owner can delete a clip; the event stays", async () => {
    const token = await issue();
    const storageId = await crashWithUpload(token);
    await post("/device/clip", token, { boot: 42, id: 3, storage_id: storageId, bytes: 1000 });
    const [e] = await events();
    expect(await bob().mutation(api.events.deleteClip, { eventId: e._id })).toEqual({ success: false, error: "Event not found." });
    expect(await alice().mutation(api.events.deleteClip, { eventId: e._id })).toEqual({ success: true });
    expect(await files()).toHaveLength(0);
    expect(await events()).toHaveLength(1);
    expect(await alice().mutation(api.events.deleteClip, { eventId: e._id })).toEqual({ success: false, error: "This event has no clip." });
  });
});

describe("clip retention and clean-up", () => {
  test("pruneClips deletes clips older than 30 days and keeps newer ones", async () => {
    const token = await issue();
    const oldId = await crashWithUpload(token);
    await post("/device/clip", token, { boot: 42, id: 3, storage_id: oldId, bytes: 1000 });
    await t.run(async (ctx) => {
      for (const e of await ctx.db.query("emergencyEvents").collect()) await ctx.db.patch(e._id, { clipUploadedAt: Date.now() - CLIP_RETENTION_MS - DAY });
    });
    await report({ ...UNO_CRASH, id: 5 });
    await t.run(async (ctx) => {
      for (const e of await ctx.db.query("emergencyEvents").collect()) if (e.deviceEventId === 5) await ctx.db.patch(e._id, { clipRequestedAt: 0 });
    });
    const newId = await upload(500);
    await post("/device/clip", token, { boot: 42, id: 5, storage_id: newId, bytes: 500 });

    expect(await t.mutation(internal.crons.pruneClips, {})).toEqual({ deleted: 1 });
    expect((await files()).map((f) => f._id)).toEqual([newId]);
    expect(await events()).toHaveLength(2);
  });

  test("pruneOrphanClips deletes old unattached uploads only", async () => {
    const token = await issue();
    const attached = await crashWithUpload(token);
    await post("/device/clip", token, { boot: 42, id: 3, storage_id: attached, bytes: 1000 });
    const orphan = await upload(10);
    // Nothing is old enough yet.
    expect(await t.mutation(internal.crons.pruneOrphanClips, {})).toEqual({ deleted: 0 });
    // convex-test stamps _creationTime with the real clock: run the sweep "later" by faking Date.now.
    const realNow = Date.now;
    Date.now = () => realNow() + ORPHAN_CLIP_AGE_MS + 60_000;
    try {
      expect(await t.mutation(internal.crons.pruneOrphanClips, {})).toEqual({ deleted: 1 });
    } finally {
      Date.now = realNow;
    }
    const left = (await files()).map((f) => f._id);
    expect(left).toEqual([attached]);
    expect(left).not.toContain(orphan);
  });

  test("releasing the device deletes its clips with its events", async () => {
    const token = await issue();
    const storageId = await crashWithUpload(token);
    await post("/device/clip", token, { boot: 42, id: 3, storage_id: storageId, bytes: 1000 });
    expect((await alice().mutation(api.devices.release, { deviceId: D1 })).success).toBe(true);
    await t.finishAllScheduledFunctions(() => {});
    expect(await events()).toHaveLength(0);
    expect(await files()).toHaveLength(0);
  });
});

describe("POST /device/health", () => {
  test("stores ESP32-CAM health on the status row, readable by the owner only", async () => {
    const token = await issue();
    const r = await post("/device/health", token, HEALTH);
    expect(r.status).toBe(200);
    const s = await alice().query(api.devices.status, { deviceId: D1 });
    expect(s).toMatchObject({ fix: false, cam_state: "ok", sd_state: "ok", sd_free_mb: 14980, last_segment_ago_s: 4, uno_link: true, cam_fw: "0.2.0" });
    expect(await bob().query(api.devices.status, { deviceId: D1 })).toBeNull();
  });

  test("keeps the GPS fields of an existing status row, and limits the rate", async () => {
    const token = await issue();
    await post("/device/telemetry", token, { device: "SafeRide-UNO", fw: "1.3.0", type: "gps", fix: true, lat: 9.1, lon: 77.8, age_ms: 300 });
    expect((await post("/device/health", token, { ...HEALTH, sd: "full" })).status).toBe(200);
    expect((await post("/device/health", token, HEALTH)).status).toBe(429);
    expect(await alice().query(api.devices.status, { deviceId: D1 })).toMatchObject({ fix: true, latitude: 9.1, sd_state: "full" });
  });

  test("UNO 1.3.0 gps lines with utc and sats_view are accepted", async () => {
    const token = await issue();
    const r = await post("/device/telemetry", token, {
      device: "SafeRide-UNO", fw: "1.3.0", type: "gps", fix: true, lat: 9.14644, lon: 77.83164, speed_kmph: 32.4,
      satellites: 7, sats_view: 11, hdop: 1.2, age_ms: 450, utc: "2026-12-07T16:20:31Z",
    });
    expect(r.status).toBe(200);
    expect(await alice().query(api.devices.status, { deviceId: D1 })).toMatchObject({ fix: true, satellites: 7 });
  });

  test("invalid reports are 400", async () => {
    const token = await issue();
    for (const bad of [{ ...HEALTH, type: "gps" }, { ...HEALTH, cam: "broken" }, { ...HEALTH, sd: "gone" }, { ...HEALTH, uno_link: "yes" }, { ...HEALTH, sd_free_mb: -1 }]) {
      expect((await post("/device/health", token, bad)).status).toBe(400);
    }
  });
});
