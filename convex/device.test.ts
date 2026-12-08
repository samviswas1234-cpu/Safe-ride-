// The ESP32 upload path: http.ts endpoints, upload tokens (admin and owner), revocation.
import { convexTest } from "convex-test";
import { beforeEach, describe, expect, test } from "vitest";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { sha256Hex } from "./lib/hash";
import schema from "./schema";
import { CANCEL, CRASH, GPS, seedDevice, type T } from "./testHelpers";

const modules = import.meta.glob("./**/*.*s");

let t: T;
let D1: Id<"devices">;
const alice = () => t.withIdentity({ subject: "user_alice" });
const bob = () => t.withIdentity({ subject: "user_bob" });

async function reset(device = {}) {
  t = convexTest(schema, modules);
  D1 = await seedDevice(t, { ownerId: "user_alice", ...device });
}
const issue = async () => (await t.mutation(internal.admin.issueDeviceToken, { deviceCode: "SR-DEMO-001" })).token;
const statuses = () => t.run((ctx) => ctx.db.query("deviceStatus").collect());
const events = () => t.run((ctx) => ctx.db.query("emergencyEvents").collect());

async function post(path: string, token: string | null, body: unknown, raw = false) {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (token !== null) headers.Authorization = `Bearer ${token}`;
  const res = await t.fetch(path, { method: "POST", headers, body: raw ? (body as string) : JSON.stringify(body) });
  return { status: res.status, body: await res.json() as { success: boolean; error?: string } };
}
/** Make the last status old enough that the per-device rate limit lets the next post through. */
const ageStatus = () =>
  t.run(async (ctx) => {
    for (const s of await ctx.db.query("deviceStatus").collect()) await ctx.db.patch(s._id, { receivedAt: 0 });
  });

/** Move the device's events 2 s into the past so the 1-per-second event limit lets the next post through. */
const ageEvents = () =>
  t.run(async (ctx) => {
    for (const e of await ctx.db.query("emergencyEvents").collect()) {
      await ctx.db.patch(e._id, { createdAt: e.createdAt - 2000, cancelledAt: e.cancelledAt === undefined ? undefined : e.cancelledAt - 2000 });
    }
  });

beforeEach(() => reset());

describe("POST /device/telemetry", () => {
  test("stores the reading for the device's owner", async () => {
    const r = await post("/device/telemetry", await issue(), GPS);
    expect(r.status).toBe(200);
    expect(r.body.success).toBe(true);
    const [s] = await statuses();
    expect(s.deviceId).toBe(D1);
    expect(s.latitude).toBe(GPS.lat);
    // The owner sees it through the normal live query.
    expect((await alice().query(api.devices.status, { deviceId: D1 }))?.fix).toBe(true);
  });

  test("missing, malformed and unknown tokens get 401 and store nothing", async () => {
    await issue();
    for (const token of [null, "", "not-hex", "ab".repeat(16), "f".repeat(64)]) {
      const r = await post("/device/telemetry", token, GPS);
      expect(r.status).toBe(401);
      expect(r.body.error).toBe("Invalid device token.");
    }
    expect(await statuses()).toHaveLength(0);
  });

  test("a device that is not paired yet is refused with 403", async () => {
    await reset({ ownerId: undefined });
    const r = await post("/device/telemetry", await issue(), GPS);
    expect(r.status).toBe(403);
    expect(r.body.error).toBe("This device is not linked to an account yet.");
  });

  test("an inactive device is refused with 403", async () => {
    const token = await issue();
    await t.run((ctx) => ctx.db.patch(D1, { isActive: false }));
    expect((await post("/device/telemetry", token, GPS)).status).toBe(403);
  });

  test("bad bodies get 400 or 413", async () => {
    const token = await issue();
    expect((await post("/device/telemetry", token, "{not json", true)).status).toBe(400);
    expect((await post("/device/telemetry", token, CRASH)).status).toBe(400); // an event is not telemetry
    expect((await post("/device/telemetry", token, { ...GPS, pad: "x".repeat(4000) })).status).toBe(413);
    expect(await statuses()).toHaveLength(0);
  });

  test("posts faster than once a second get 429", async () => {
    const token = await issue();
    expect((await post("/device/telemetry", token, GPS)).status).toBe(200);
    const r = await post("/device/telemetry", token, GPS);
    expect(r.status).toBe(429);
    await ageStatus();
    expect((await post("/device/telemetry", token, GPS)).status).toBe(200);
  });

  test("history is stored only when the owner opted in", async () => {
    await reset({ ownerId: "user_alice", storeHistory: true });
    await post("/device/telemetry", await issue(), GPS);
    expect(await t.run((ctx) => ctx.db.query("gpsReadings").collect())).toHaveLength(1);
  });
});

describe("POST /device/event", () => {
  test("records a crash and its cancel", async () => {
    const token = await issue();
    expect((await post("/device/event", token, CRASH)).status).toBe(200);
    expect((await events())[0].eventStatus).toBe("detected");
    await ageEvents();
    expect((await post("/device/event", token, CANCEL)).status).toBe(200);
    expect((await events())[0].eventStatus).toBe("cancelled");
  });

  test("the same crash and cancel from the device and the owner's phone count once", async () => {
    const token = await issue();
    const viaPhone = (event: unknown) => alice().mutation(api.events.report, { deviceId: D1, event });
    expect((await post("/device/event", token, CRASH)).status).toBe(200);
    expect(await viaPhone(CRASH)).toMatchObject({ success: true, duplicate: true });
    expect(await viaPhone(CANCEL)).toMatchObject({ success: true });
    await ageEvents();
    const again = await post("/device/event", token, CANCEL); // 200, so the device stops retrying
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ success: true, duplicate: true });
    const rows = await events();
    expect(rows).toHaveLength(1);
    expect(rows[0].eventStatus).toBe("cancelled");
  });

  test("a cancel with no open crash is a 400", async () => {
    const r = await post("/device/event", await issue(), CANCEL);
    expect(r.status).toBe(400);
    expect(r.body.error).toBe("No matching crash to cancel.");
  });

  test("events are limited to one a second per device, separately from telemetry", async () => {
    const token = await issue();
    expect((await post("/device/telemetry", token, GPS)).status).toBe(200);
    expect((await post("/device/event", token, CRASH)).status).toBe(200); // telemetry does not count
    const r = await post("/device/event", token, { ...CRASH, id: 4 });
    expect(r.status).toBe(429);
    expect(r.body.error).toBe("Too many requests.");
    expect(await events()).toHaveLength(1); // the refused one stored nothing
    // The same crash sent again at once is refused too; the firmware retries it later.
    expect((await post("/device/event", token, CRASH)).status).toBe(429);
    // A cancel counts as activity as well.
    await ageEvents();
    expect((await post("/device/event", token, CANCEL)).status).toBe(200);
    expect((await post("/device/event", token, { ...CRASH, id: 5 })).status).toBe(429);
    await ageEvents();
    expect((await post("/device/event", token, { ...CRASH, id: 5 })).status).toBe(200);
  });

  test("the event limit is per device", async () => {
    const token = await issue();
    const other = await seedDevice(t, { deviceCode: "SR-OTHER", ownerId: "user_alice" });
    const otherToken = (await t.mutation(internal.admin.issueDeviceToken, { deviceCode: "SR-OTHER" })).token;
    expect(other).toBeTruthy();
    expect((await post("/device/event", token, CRASH)).status).toBe(200);
    expect((await post("/device/event", otherToken, CRASH)).status).toBe(200);
  });
});

describe("upload tokens", () => {
  test("only the SHA-256 hash is stored", async () => {
    const token = await issue();
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    const rows = await t.run((ctx) => ctx.db.query("deviceTokens").collect());
    expect(rows).toHaveLength(1);
    expect(rows[0].tokenHash).toBe(await sha256Hex(token));
    expect(JSON.stringify(rows)).not.toContain(token);
  });

  test("issuing again revokes the old token", async () => {
    const first = await issue();
    const second = await issue();
    expect((await post("/device/telemetry", first, GPS)).status).toBe(401);
    expect((await post("/device/telemetry", second, GPS)).status).toBe(200);
  });

  test("releasing a device revokes its tokens", async () => {
    const token = await issue();
    await t.mutation(internal.admin.releaseDevice, { deviceCode: "SR-DEMO-001" });
    // Even after someone else pairs it, the old token stays dead.
    await t.run((ctx) => ctx.db.patch(D1, { ownerId: "user_bob" }));
    expect((await post("/device/telemetry", token, GPS)).status).toBe(401);
  });

  test("admin revoke", async () => {
    const token = await issue();
    expect(await t.mutation(internal.admin.revokeDeviceTokens, { deviceCode: "SR-DEMO-001" })).toEqual({ revoked: 1 });
    expect((await post("/device/telemetry", token, GPS)).status).toBe(401);
  });

  test("owners issue and revoke tokens for their own device only", async () => {
    expect(await t.mutation(api.devices.issueUploadToken, { deviceId: D1 })).toEqual({
      success: false,
      error: "Sign in first.",
    });
    expect(await bob().mutation(api.devices.issueUploadToken, { deviceId: D1 })).toEqual({
      success: false,
      error: "Device not found.",
    });
    expect((await bob().mutation(api.devices.issueUploadToken, { deviceId: "garbage" })).success).toBe(false);

    const r = await alice().mutation(api.devices.issueUploadToken, { deviceId: D1 });
    if (!r.success) throw new Error(r.error);
    expect((await post("/device/telemetry", r.token, GPS)).status).toBe(200);

    expect((await bob().mutation(api.devices.revokeUploadTokens, { deviceId: D1 })).success).toBe(false);
    expect(await alice().mutation(api.devices.revokeUploadTokens, { deviceId: D1 })).toEqual({
      success: true,
      revoked: 1,
    });
    await ageStatus();
    expect((await post("/device/telemetry", r.token, GPS)).status).toBe(401);
  });
});
