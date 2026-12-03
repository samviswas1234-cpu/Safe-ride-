import { assert, assertEquals } from "jsr:@std/assert@1";
import { db } from "./mock_supabase.ts";
import { loadHandler, makePost } from "./load.ts";

const handler = await loadHandler("report-event");
const call = makePost(handler, "http://x/report-event");

const D1 = "11111111-1111-4111-8111-111111111111";
const HEAD = { device: "SafeRide-UNO", fw: "1.2.0", type: "event" };
const CRASH = {
  ...HEAD, event: "crash", id: 3, source: "gps_decel",
  speed_before: 62.5, speed_after: 1.2, peak_g: null, lat: 8.7642, lon: 78.1348,
};
const CANCEL = { ...HEAD, event: "crash_cancelled", id: 3 };

function reset(device: Record<string, unknown> = {}) {
  db.users = { "jwt-alice": { id: "alice", email: "a@x" }, "jwt-bob": { id: "bob", email: "b@x" } };
  db.tables = {
    devices: [{ id: D1, owner_user_id: "alice", is_active: true, ...device }],
    emergency_events: [],
  };
}
const events = () => db.tables.emergency_events;
const send = (event: unknown, jwt = "jwt-alice", device_id = D1) => call({ device_id, event }, jwt);
const rejected = (r: { status: number; body: { success: boolean; error?: string } }) => {
  assertEquals(r.status, 200);
  assertEquals(r.body.success, false);
  assert(r.body.error);
  assertEquals(events().length, 0);
};

Deno.test("CORS preflight and non-POST", async () => {
  const r = await handler(new Request("http://x", { method: "OPTIONS" }));
  assertEquals(r.status, 200);
  assertEquals(r.headers.get("access-control-allow-origin"), "*");
  const g = await handler(new Request("http://x", { method: "GET" }));
  assertEquals(g.status, 200);
  assertEquals((await g.json()).success, false);
});

Deno.test("auth: missing, malformed and forged JWT rejected", async () => {
  reset();
  const none = await call({ device_id: D1, event: CRASH });
  assertEquals(none.body.error, "Sign in first.");
  rejected(none);
  const forged = await send(CRASH, "jwt-forged");
  assertEquals(forged.body.error, "Your session is invalid. Please sign in again.");
  rejected(forged);
  // "Authorization: jwt-alice" without the Bearer prefix is not accepted.
  const raw = await handler(new Request("http://x", {
    method: "POST", headers: { authorization: "jwt-alice" }, body: JSON.stringify({ device_id: D1, event: CRASH }),
  }));
  assertEquals((await raw.json()).success, false);
  assertEquals(events().length, 0);
});

Deno.test("bad device_id and unparseable body rejected", async () => {
  reset();
  rejected(await send(CRASH, "jwt-alice", "not-a-uuid"));
  rejected(await call({ event: CRASH }, "jwt-alice"));
  const bad = await handler(new Request("http://x", {
    method: "POST", headers: { authorization: "Bearer jwt-alice" }, body: "{nope",
  }));
  assertEquals((await bad.json()).error, "Invalid request.");
});

Deno.test("not owner / unknown device / unowned device rejected", async () => {
  reset();
  const bob = await send(CRASH, "jwt-bob");
  assertEquals(bob.body.error, "Device not found.");
  rejected(bob);
  rejected(await send(CRASH, "jwt-alice", "22222222-2222-4222-8222-222222222222"));
  reset({ owner_user_id: null });
  rejected(await send(CRASH));
});

Deno.test("inactive device rejected", async () => {
  reset({ is_active: false });
  const r = await send(CRASH);
  assertEquals(r.body.error, "This device is inactive.");
  rejected(r);
});

Deno.test("invalid event payloads rejected", async () => {
  reset();
  rejected(await send(undefined));
  rejected(await send("crash"));
  rejected(await send([CRASH]));
  rejected(await send({ ...CRASH, type: "gps" }));
  rejected(await send({ ...CRASH, type: undefined }));
  rejected(await send({ ...CRASH, event: "explosion" }));
  rejected(await send({ ...CRASH, event: undefined }));
  rejected(await send({ ...CRASH, id: -1 }));
  rejected(await send({ ...CRASH, id: 65536 }));
  rejected(await send({ ...CRASH, id: 1.5 }));
  rejected(await send({ ...CRASH, id: "3" }));
  rejected(await send({ ...CRASH, id: undefined }));
  rejected(await send({ ...CRASH, source: "meteor" }));
  rejected(await send({ ...CRASH, source: undefined }));
  rejected(await send({ ...CRASH, speed_before: -1 }));
  rejected(await send({ ...CRASH, speed_before: 501 }));
  rejected(await send({ ...CRASH, speed_after: "fast" }));
  rejected(await send({ ...CRASH, peak_g: -2 }));
  rejected(await send({ ...CRASH, peak_g: 201 }));
  rejected(await send({ ...CRASH, lat: 91 }));
  rejected(await send({ ...CRASH, lon: -181 }));
  rejected(await send({ ...CRASH, lat: null })); // lon without lat
  rejected(await send({ ...CRASH, lon: null })); // lat without lon
  rejected(await send({ ...CANCEL, id: 70000 }));
  rejected(await send({ ...CANCEL, id: undefined }));
});

Deno.test("detected crash is stored with status 'detected' and mapped fields", async () => {
  reset();
  const r = await send({ ...CRASH, extra: "ignored" });
  assertEquals(r.status, 200);
  assertEquals(r.body.success, true);
  assert(r.body.event_id);
  assertEquals(events().length, 1);
  const row = events()[0];
  assertEquals(row.device_id, D1);
  assertEquals(row.event_type, "crash");
  assertEquals(row.event_status, "detected");
  assertEquals(row.source, "gps_decel");
  assertEquals(row.device_event_id, 3);
  assertEquals(row.latitude, 8.7642);
  assertEquals(row.longitude, 78.1348);
  assertEquals(row.speed_before, 62.5);
  assertEquals(row.speed_after, 1.2);
  assertEquals(row.peak_g, null);
  assertEquals("extra" in row, false);
  assertEquals(row.event_id ?? row.id, r.body.event_id);
});

Deno.test("impact crash is 'detected'; simulated crash is 'test'", async () => {
  reset();
  await send({ ...CRASH, id: 1, source: "impact", peak_g: 9.5 });
  await send({ ...CRASH, id: 2, source: "simulated" });
  assertEquals(events()[0].event_status, "detected");
  assertEquals(events()[0].peak_g, 9.5);
  assertEquals(events()[1].event_status, "test");
  assertEquals(events()[1].source, "simulated");
});

Deno.test("crash without position or numbers stores nulls", async () => {
  reset();
  const r = await send({ ...HEAD, event: "crash", id: 0, source: "impact" });
  assertEquals(r.body.success, true);
  const row = events()[0];
  assertEquals(row.latitude, null);
  assertEquals(row.longitude, null);
  assertEquals(row.speed_before, null);
  assertEquals(row.peak_g, null);
  assertEquals(row.device_event_id, 0);
});

Deno.test("crash_cancelled cancels the matching crash", async () => {
  reset();
  await send(CRASH);
  await send({ ...CRASH, id: 4 });
  const r = await send(CANCEL);
  assertEquals(r.body.success, true);
  const [a, b] = events();
  assertEquals(a.event_status, "cancelled");
  assert(typeof a.cancelled_at === "string");
  assertEquals(b.event_status, "detected"); // a different device event id is untouched
  assertEquals(b.cancelled_at ?? null, null);
});

Deno.test("cancelling a simulated crash works and sets 'cancelled'", async () => {
  reset();
  await send({ ...CRASH, source: "simulated" });
  assertEquals((await send(CANCEL)).body.success, true);
  assertEquals(events()[0].event_status, "cancelled");
});

Deno.test("crash_cancelled with no matching crash fails", async () => {
  reset();
  const none = await send(CANCEL);
  assertEquals(none.status, 200);
  assertEquals(none.body, { success: false, error: "No matching crash to cancel." });
  await send({ ...CRASH, id: 9 });
  assertEquals((await send(CANCEL)).body.error, "No matching crash to cancel."); // wrong id
  assertEquals(events()[0].event_status, "detected");
});

Deno.test("cancel hits only the most recent open row when an id is reused", async () => {
  reset();
  await send(CRASH); // older, id 3
  await send(CRASH); // newer, id 3 (device rebooted and reused the id)
  assertEquals((await send(CANCEL)).body.success, true);
  assertEquals(events()[0].event_status, "detected");
  assertEquals(events()[1].event_status, "cancelled");
  assertEquals((await send(CANCEL)).body.success, true); // second cancel closes the older one
  assertEquals(events()[0].event_status, "cancelled");
  assertEquals((await send(CANCEL)).body.error, "No matching crash to cancel.");
});

Deno.test("cancel cannot touch another device's or another owner's crash", async () => {
  reset();
  db.tables.emergency_events.push({ id: 100, device_id: "other-device", event_type: "crash", device_event_id: 3, cancelled_at: null, event_status: "detected" });
  const r = await send(CANCEL);
  assertEquals(r.body.error, "No matching crash to cancel.");
  assertEquals(events()[0].event_status, "detected");
  const bob = await send(CANCEL, "jwt-bob");
  assertEquals(bob.body.error, "Device not found.");
});
