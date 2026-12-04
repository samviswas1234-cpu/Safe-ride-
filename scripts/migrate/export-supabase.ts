// Read-only export of the SafeRide data from Supabase Postgres, for import-convex.ts.
//
//   $env:SUPABASE_DB_URL = Read-Host -MaskInput "Supabase Postgres connection string"
//   deno run --allow-net --allow-env --allow-read --allow-write scripts/migrate/export-supabase.ts
//
// Writes .saferide/migration/supabase-export.json (git-ignored; holds location data, delete it
// after the migration). Everything runs in one READ ONLY transaction. Password hashes are NOT
// exported: user accounts move with the Clerk CLI (see README.md). The connection string is
// read from the environment only and never printed.
import postgres from "npm:postgres@3";
import { type SupabaseExport, usersThatWillNotMove } from "./transform.ts";

const url = Deno.env.get("SUPABASE_DB_URL");
if (!url) {
  console.error('ERROR: set SUPABASE_DB_URL first.\n  PowerShell: $env:SUPABASE_DB_URL = Read-Host -MaskInput "connection string"');
  Deno.exit(1);
}
const sql = postgres(url, { max: 1, onnotice: () => {}, connect_timeout: 20 });

const iso = (d: unknown) => (d === null || d === undefined ? null : new Date(d as string | Date).toISOString());
// deno-lint-ignore no-explicit-any
type Row = Record<string, any>;
const num = (x: unknown) => (x === null || x === undefined ? null : Number(x));

let out: SupabaseExport;
try {
  out = await sql.begin("read only", async (tx: postgres.TransactionSql) => {
    const devices: Row[] = await tx`
      select id, device_code, display_name, owner_user_id, is_active, firmware_version, claimed_at,
             store_history, history_retention_days, created_at
      from public.devices order by created_at`;
    const status: Row[] = await tx`select * from public.device_status`;
    // Only history inside each device's retention window (and only for devices that keep history).
    const readings: Row[] = await tx`
      select r.id, r.device_id, r.latitude, r.longitude, r.speed_kmph, r.satellites, r.hdop, r.fix_age_ms, r.recorded_at
      from public.gps_readings r join public.devices d on d.id = r.device_id
      where r.recorded_at >= now() - make_interval(days => d.history_retention_days)
      order by r.id`;
    const events: Row[] = await tx`select * from public.emergency_events order by created_at`;
    const codes: Row[] = await tx`
      select id, device_id, code_hash, expires_at, used_at, created_at
      from public.device_claim_codes where used_at is null and expires_at > now()`;
    const users: Row[] = await tx`
      select id, email, email_confirmed_at, coalesce(encrypted_password, '') <> '' as has_password
      from auth.users order by created_at`;

    return {
      exported_at: new Date().toISOString(),
      devices: devices.map((d) => ({
        id: d.id, device_code: d.device_code, display_name: d.display_name, owner_user_id: d.owner_user_id,
        is_active: d.is_active, firmware_version: d.firmware_version, claimed_at: iso(d.claimed_at),
        store_history: d.store_history, history_retention_days: Number(d.history_retention_days), created_at: iso(d.created_at),
      })),
      device_status: status.map((s) => ({
        device_id: s.device_id, fix: s.fix, latitude: num(s.latitude), longitude: num(s.longitude),
        speed_kmph: num(s.speed_kmph), satellites: num(s.satellites), hdop: num(s.hdop), fix_age_ms: num(s.fix_age_ms),
        firmware_version: s.firmware_version, received_at: iso(s.received_at),
      })),
      gps_readings: readings.map((r) => ({
        id: String(r.id), device_id: r.device_id, latitude: Number(r.latitude), longitude: Number(r.longitude),
        speed_kmph: num(r.speed_kmph), satellites: num(r.satellites), hdop: num(r.hdop), fix_age_ms: num(r.fix_age_ms),
        recorded_at: iso(r.recorded_at),
      })),
      emergency_events: events.map((e) => ({
        id: e.id, device_id: e.device_id, event_type: e.event_type, event_status: e.event_status, source: e.source,
        device_event_id: num(e.device_event_id), latitude: num(e.latitude), longitude: num(e.longitude),
        speed_before: num(e.speed_before), speed_after: num(e.speed_after), peak_g: num(e.peak_g),
        cancelled_at: iso(e.cancelled_at), created_at: iso(e.created_at),
      })),
      device_claim_codes: codes.map((c) => ({
        id: c.id, device_id: c.device_id, code_hash: c.code_hash, expires_at: iso(c.expires_at),
        used_at: iso(c.used_at), created_at: iso(c.created_at),
      })),
      users: users.map((u) => ({ id: u.id, email: u.email, email_confirmed: u.email_confirmed_at !== null, has_password: Boolean(u.has_password) })),
    } satisfies SupabaseExport;
  });
} catch (e) {
  // Never echo the connection string: report only the driver's message.
  console.error(`ERROR: export failed: ${(e as Error).message}`);
  Deno.exit(1);
} finally {
  await sql.end({ timeout: 5 });
}

const dir = new URL("../../.saferide/migration/", import.meta.url);
Deno.mkdirSync(dir, { recursive: true });
const file = new URL("supabase-export.json", dir);
Deno.writeTextFileSync(file, JSON.stringify(out, null, 2) + "\n");

console.log("Exported to .saferide/migration/supabase-export.json");
const counts = {
  devices: out.devices.length, device_status: out.device_status.length, gps_readings: out.gps_readings.length,
  emergency_events: out.emergency_events.length, device_claim_codes: out.device_claim_codes.length, users: out.users.length,
};
for (const [t, n] of Object.entries(counts)) console.log(`  ${t.padEnd(20)} ${n}`);
const skipped = usersThatWillNotMove(out.users);
console.log(`\nUsers that will NOT move to Clerk (${skipped.length}):`);
for (const u of skipped) console.log(`  ${u.email ?? u.id}: ${u.reasons.join(", ")}`);
const ownedBySkipped = out.devices.filter((d) => skipped.some((u) => u.id === d.owner_user_id)).length;
if (ownedBySkipped) console.log(`\n${ownedBySkipped} device(s) belong to those users; import-convex.ts needs --allow-unowned for them.`);
console.log("\nDelete .saferide/migration/ when the migration is done: it holds location data.");
