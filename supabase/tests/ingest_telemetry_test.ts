import { assert, assertEquals } from "jsr:@std/assert@1";
import { db } from "./mock_supabase.ts";
import { loadHandler, makePost } from "./load.ts";

const handler = await loadHandler("ingest-telemetry");
const call = makePost(handler, "http://x/ingest-telemetry");

const D1 = "11111111-1111-4111-8111-111111111111";
const GPS = { device: "SafeRide-UNO", fw: "1.0.0", type: "gps", fix: true, lat: 8.7642, lon: 78.1348, speed_kmph: 0.8, satellites: 7, hdop: 1.2, age_ms: 450 };

function reset(device: Record<string, unknown> = {}) {
  db.users = { "jwt-alice": { id: "alice", email: "a@x" }, "jwt-bob": { id: "bob", email: "b@x" } };
  db.tables = {
    devices: [{ id: D1, owner_user_id: "alice", is_active: true, store_history: false, history_retention_days: 7, last_seen_at: null, firmware_version: null, ...device }],
    device_status: [],
    gps_readings: [],
  };
}
const status = () => db.tables.device_status[0];
const send = (telemetry: unknown, jwt = "jwt-alice", device_id = D1) => call({ device_id, telemetry }, jwt);
const rejected = (r: { status: number; body: { success: boolean } }) => {
  assertEquals(r.status, 200);
  assertEquals(r.body.success, false);
  assertEquals(db.tables.device_status.length, 0);
};

Deno.test("CORS preflight", async () => {
  const r = await handler(new Request("http://x", { method: "OPTIONS" }));
  assertEquals(r.status, 200);
  assertEquals(r.headers.get("access-control-allow-origin"), "*");
});

Deno.test("auth: missing/forged JWT and bad device_id rejected", async () => {
  reset();
  rejected(await call({ device_id: D1, telemetry: GPS }));
  rejected(await send(GPS, "jwt-forged"));
  rejected(await send(GPS, "jwt-alice", "not-a-uuid"));
});

Deno.test("not owner / unknown device rejected", async () => {
  reset();
  rejected(await send(GPS, "jwt-bob"));
  rejected(await send(GPS, "jwt-alice", "22222222-2222-4222-8222-222222222222"));
  reset({ owner_user_id: null });
  rejected(await send(GPS));
});

Deno.test("inactive device rejected", async () => {
  reset({ is_active: false });
  rejected(await send(GPS));
});

Deno.test("invalid type rejected", async () => {
  reset();
  rejected(await send({ ...GPS, type: "status", status: "boot" }));
  rejected(await send({ ...GPS, type: undefined }));
  rejected(await send("nope"));
});

Deno.test("bad coordinates and numbers rejected", async () => {
  reset();
  rejected(await send({ ...GPS, lat: 91 }));
  rejected(await send({ ...GPS, lon: -181 }));
  rejected(await send({ ...GPS, lat: undefined }));
  rejected(await send({ ...GPS, lat: "8.7" }));
  rejected(await send({ ...GPS, lat: null }));
  rejected(await send({ ...GPS, fix: "true" }));
  rejected(await send({ ...GPS, speed_kmph: -1 }));
  rejected(await send({ ...GPS, satellites: 2.5 }));
  rejected(await send({ ...GPS, hdop: -0.1 }));
  rejected(await send({ ...GPS, fw: "x".repeat(33) }));
});

Deno.test("simulated readings are rejected and nothing is stored", async () => {
  reset({ store_history: true });
  for (const t of [GPS, { ...GPS, fix: false, satellites: 0 }]) {
    const r = await send({ ...t, sats_view: 9, sim: true });
    assertEquals(r.status, 200);
    assertEquals(r.body, { success: false, error: "Simulated readings are not stored." });
  }
  assertEquals(db.tables.device_status.length, 0);
  assertEquals(db.tables.gps_readings.length, 0);
  assertEquals(db.tables.devices[0].last_seen_at, null);
  rejected(await send({ ...GPS, sim: "true" })); // sim must be a boolean
  // An explicit sim:false is a real reading.
  assertEquals((await send({ ...GPS, sim: false })).body.success, true);
});

Deno.test("sats_view is accepted when valid and rejected when not", async () => {
  reset();
  const ok = await send({ ...GPS, sats_view: 9 });
  assertEquals(ok.body.success, true);
  assertEquals("sats_view" in status(), false); // validated, not stored
  assertEquals((await send({ ...GPS, sats_view: null })).body.success, true);
  assertEquals((await send({ ...GPS, sats_view: 0 })).body.success, true);
  reset();
  rejected(await send({ ...GPS, sats_view: -1 }));
  rejected(await send({ ...GPS, sats_view: 2.5 }));
  rejected(await send({ ...GPS, sats_view: "9" }));
});

Deno.test("valid fix updates status, last_seen_at and firmware_version", async () => {
  reset();
  const r = await send({ ...GPS, extra: "ignored" });
  assertEquals(r.status, 200);
  assertEquals(r.body.success, true);
  assertEquals(r.body.fix, true);
  assertEquals(r.body.stored_history, false);
  assert(r.body.received_at);
  assertEquals(status().latitude, 8.7642);
  assertEquals(status().longitude, 78.1348);
  assertEquals(status().speed_kmph, 0.8);
  assertEquals(status().satellites, 7);
  assertEquals(status().fix_age_ms, 450);
  assertEquals(status().firmware_version, "1.0.0");
  assertEquals("extra" in status(), false);
  assert(db.tables.devices[0].last_seen_at);
  assertEquals(db.tables.devices[0].firmware_version, "1.0.0");
  await send({ ...GPS, lat: 9 });
  assertEquals(db.tables.device_status.length, 1); // upsert keeps one row per device
  assertEquals(status().latitude, 9);
});

Deno.test("fix=false stores no coordinates", async () => {
  reset();
  const r = await send({ device: "SafeRide-UNO", fw: "1.0.0", type: "gps", fix: false, satellites: 0, hdop: null, age_ms: null, lat: 8.7, lon: 78.1 });
  assertEquals(r.body.success, true);
  assertEquals(r.body.fix, false);
  assertEquals(status().fix, false);
  assertEquals(status().latitude, null);
  assertEquals(status().longitude, null);
  assertEquals(status().speed_kmph, null);
  assertEquals(status().hdop, null);
  assertEquals(status().satellites, 0);
});

Deno.test("stale fix (age_ms 5000) is downgraded to fix=false without coordinates", async () => {
  reset({ store_history: true });
  const r = await send({ ...GPS, age_ms: 5000 });
  assertEquals(r.body.success, true);
  assertEquals(r.body.fix, false);
  assertEquals(r.body.stored_history, false);
  assertEquals(status().fix, false);
  assertEquals(status().latitude, null);
  assertEquals(status().fix_age_ms, 5000);
  assertEquals(db.tables.gps_readings.length, 0);
  assertEquals((await send({ ...GPS, age_ms: 2000 })).body.fix, true); // boundary is still fresh
});

Deno.test("store_history=false writes no gps_readings", async () => {
  reset();
  await send(GPS);
  assertEquals(db.tables.gps_readings.length, 0);
});

Deno.test("store_history=true writes history and prunes old rows", async () => {
  reset({ store_history: true, history_retention_days: 7 });
  const old = new Date(Date.now() - 8 * 864e5).toISOString();
  const recent = new Date(Date.now() - 6 * 864e5).toISOString();
  db.tables.gps_readings = [
    { id: 1, device_id: D1, recorded_at: old },
    { id: 2, device_id: D1, recorded_at: recent },
    { id: 3, device_id: "other", recorded_at: old },
  ];
  const r = await send(GPS);
  assertEquals(r.body.stored_history, true);
  const rows = db.tables.gps_readings;
  assertEquals(rows.length, 3); // old row of this device pruned, new row added
  const row = rows.find((x) => x.latitude === 8.7642)!;
  assertEquals(row.device_id, D1);
  assertEquals(row.longitude, 78.1348);
  assertEquals(row.accuracy_m, null);
  assertEquals(row.speed_kmph, 0.8);
  assertEquals(row.satellites, 7);
  assertEquals(row.hdop, 1.2);
  assertEquals(row.fix_age_ms, 450);
  assert(row.recorded_at);
  // other device's old row untouched, this device's old row gone
  assert(rows.some((x) => x.id === 3));
  assert(!rows.some((x) => x.id === 1));
});
