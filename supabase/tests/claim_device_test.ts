import { assert, assertEquals } from "jsr:@std/assert@1";
import { createHash } from "node:crypto";
import { FunctionsClient } from "npm:@supabase/functions-js@2";
import { db } from "./mock_supabase.ts";
import { loadHandler, makePost } from "./load.ts";

const handler = await loadHandler("claim-device");
const call = makePost(handler, "http://x/claim-device");

const CODE = "0123456789abcdef0123456789abcdef";
// Same as the provisioning SQL: encode(digest(lower(code),'sha256'),'hex'), via a separate implementation.
const sqlHash = (c: string) => createHash("sha256").update(c.toLowerCase(), "utf8").digest("hex");
const future = () => new Date(Date.now() + 7 * 864e5).toISOString();
const past = () => new Date(Date.now() - 60_000).toISOString();

function reset() {
  db.users = { "jwt-alice": { id: "alice", email: "a@x" }, "jwt-bob": { id: "bob", email: "b@x" } };
  db.tables = {
    devices: [{ id: "dev1", device_code: "SR-DEMO-001", display_name: "SafeRide classroom prototype", owner_user_id: null, is_active: true, claimed_at: null }],
    device_claim_codes: [{ id: "c1", device_id: "dev1", code_hash: sqlHash(CODE), expires_at: future(), used_at: null }],
    pairing_attempts: [],
  };
}
const dev = () => db.tables.devices[0];
const code = () => db.tables.device_claim_codes[0];
const attempts = () => db.tables.pairing_attempts.length;
const rejected = (r: { status: number; body: { success: boolean } }) => {
  assertEquals(r.status, 200);
  assertEquals(r.body.success, false);
};

Deno.test("CORS preflight", async () => {
  const r = await handler(new Request("http://x", { method: "OPTIONS" }));
  assertEquals(r.status, 200);
  assertEquals(await r.text(), "ok");
  assertEquals(r.headers.get("access-control-allow-origin"), "*");
});

Deno.test("no / bad JWT is rejected", async () => {
  reset();
  rejected(await call({ code: CODE }));
  rejected(await call({ code: CODE }, "jwt-forged"));
  assertEquals(dev().owner_user_id, null);
  assertEquals(code().used_at, null);
});

Deno.test("valid code claims device; uppercase + spaces accepted", async () => {
  reset();
  const r = await call({ code: `  ${CODE.toUpperCase()} ` }, "jwt-alice");
  assertEquals(r, { status: 200, body: { success: true, device_id: "dev1", display_name: "SafeRide classroom prototype" } });
  assertEquals(dev().owner_user_id, "alice");
  assert(dev().claimed_at);
  assert(code().used_at);
});

Deno.test("code is single-use", async () => {
  reset();
  await call({ code: CODE }, "jwt-alice");
  rejected(await call({ code: CODE }, "jwt-bob"));
  assertEquals(dev().owner_user_id, "alice");
  assertEquals(attempts(), 1);
});

Deno.test("expired code is rejected", async () => {
  reset(); code().expires_at = past();
  rejected(await call({ code: CODE }, "jwt-alice"));
  assertEquals(dev().owner_user_id, null);
  assertEquals(attempts(), 1);
});

Deno.test("already-owned device: error and code released again", async () => {
  reset(); dev().owner_user_id = "bob";
  const r = await call({ code: CODE }, "jwt-alice");
  rejected(r);
  assert(String((r.body as { error: string }).error).includes("already linked"));
  assertEquals(dev().owner_user_id, "bob");
  assertEquals(code().used_at, null);
});

Deno.test("inactive device is refused and code released", async () => {
  reset(); dev().is_active = false;
  rejected(await call({ code: CODE }, "jwt-alice"));
  assertEquals(dev().owner_user_id, null);
  assertEquals(code().used_at, null);
});

Deno.test("bad format is rejected and counted", async () => {
  reset();
  rejected(await call({ code: "Kx7P-Qm2R-Zt9W" }, "jwt-alice"));
  rejected(await call({}, "jwt-alice"));
  rejected(await call({ code: 12345 }, "jwt-alice"));
  assertEquals(attempts(), 3);
  assertEquals(code().used_at, null);
});

Deno.test("rate limit: 6th attempt blocked even with right code; other user unaffected", async () => {
  reset();
  for (let i = 0; i < 5; i++) rejected(await call({ code: "f".repeat(32) }, "jwt-alice"));
  const blocked = await call({ code: CODE }, "jwt-alice");
  rejected(blocked);
  assert(String((blocked.body as { error: string }).error).includes("Too many"));
  assertEquals(dev().owner_user_id, null);
  assertEquals((await call({ code: CODE }, "jwt-bob")).body.success, true);
  assertEquals(dev().owner_user_id, "bob");
});

Deno.test("old attempts outside the 15 minute window do not count", async () => {
  reset();
  db.tables.pairing_attempts = Array.from({ length: 5 }, (_, i) => ({ id: i, user_id: "alice", attempted_at: new Date(Date.now() - 16 * 60_000).toISOString() }));
  assertEquals((await call({ code: CODE }, "jwt-alice")).body.success, true);
});

Deno.test("real supabase-js invoke receives failures as data, not a non-2xx error", async () => {
  const server = Deno.serve({ port: 54331, hostname: "127.0.0.1", onListen() {} }, handler);
  const invoke = (jwt: string, c: string) =>
    new FunctionsClient("http://127.0.0.1:54331/functions/v1", { headers: { Authorization: `Bearer ${jwt}` } })
      .invoke("claim-device", { body: { code: c } });
  try {
    reset();
    const bad = await invoke("jwt-alice", "f".repeat(32));
    assertEquals(bad.error, null);
    assertEquals((bad.data as { success: boolean }).success, false);
    assert((bad.data as { error: string }).error.includes("invalid"));
    for (let i = 0; i < 4; i++) await invoke("jwt-alice", "e".repeat(32));
    const limited = await invoke("jwt-alice", CODE);
    assertEquals(limited.error, null);
    assert((limited.data as { error: string }).error.includes("Too many"));
    const noAuth = await invoke("jwt-forged", CODE);
    assertEquals(noAuth.error, null);
    assertEquals((noAuth.data as { success: boolean }).success, false);
    const ok = await invoke("jwt-bob", CODE);
    assertEquals(ok.error, null);
    assertEquals((ok.data as { success: boolean }).success, true);
  } finally {
    await server.shutdown();
  }
});
