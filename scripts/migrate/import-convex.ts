// Imports the Supabase export into Convex: maps owners to Clerk users, writes the staging
// file, loads it with the Convex CLI, applies it, and compares counts with the export.
//
//   $env:CLERK_SECRET_KEY = Read-Host -MaskInput "Clerk secret key"   # the instance users were imported into
//   node scripts/migrate/import-convex.ts [--dry-run] [--prod] [--allow-unowned]
//
//   --dry-run         write .saferide/migration/staging.jsonl only; touch nothing
//   --prod            run the Convex CLI against the production deployment
//   --allow-unowned   devices whose owner has no Clerk user import without an owner
//
// Expects a fresh Convex deployment (counts are totals per table). Afterwards run
//   npx convex run migrations:clearStaging     (from the repo root, add --prod if needed)
// and delete .saferide/migration/ and .clerk/migrate/.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { clerk, convexRun, die, REPO_DIR, runConvexCli } from "../convex-cli.ts";
import { type ExpectedCounts, type SupabaseExport, toJsonl, transform } from "./transform.ts";

const { values: args } = parseArgs({
  args: process.argv.slice(2),
  options: { "dry-run": { type: "boolean" }, prod: { type: "boolean" }, "allow-unowned": { type: "boolean" } },
  allowPositionals: true,
  strict: true,
});
const prod = args.prod === true;
const dir = new URL("../../.saferide/migration/", import.meta.url);

let exp: SupabaseExport;
try { exp = JSON.parse(readFileSync(new URL("supabase-export.json", dir), "utf8")); } catch {
  die("Could not read .saferide/migration/supabase-export.json. Run scripts/migrate/export-supabase.ts first.");
}

const secret = process.env.CLERK_SECRET_KEY;
if (!secret) die('Set CLERK_SECRET_KEY first.\n  PowerShell: $env:CLERK_SECRET_KEY = Read-Host -MaskInput "Clerk secret key"');

// Supabase uuid -> Clerk user id, via external_id (set by `clerk migrate import --source supabase`).
const ownerMap = new Map<string, string>();
for (let offset = 0;; offset += 500) {
  const page = await clerk<{ id: string; external_id: string | null }[]>(secret, "GET", `/users?limit=500&offset=${offset}&order_by=created_at`);
  for (const u of page) if (u.external_id) ownerMap.set(u.external_id, u.id);
  if (page.length < 500) break;
}
console.log(`Clerk users with an external_id: ${ownerMap.size}`);

const result = transform(exp, ownerMap, { allowUnowned: args["allow-unowned"] });
if (result.unmappedOwners.length > 0 && !args["allow-unowned"]) {
  console.error(`\nERROR: ${result.unmappedOwners.length} device owner(s) have no Clerk user (external_id):`);
  for (const id of result.unmappedOwners) {
    const u = exp.users.find((x) => x.id === id);
    console.error(`  ${id}  ${u?.email ?? "(unknown email)"}${u && (!u.email_confirmed || !u.has_password) ? "  (not moved: unconfirmed or passwordless)" : ""}`);
  }
  console.error("\nImport them into Clerk first, or re-run with --allow-unowned to import their devices without an owner.");
  process.exit(1);
}
if (result.unownedDeviceIds.length) console.log(`${result.unownedDeviceIds.length} device(s) will import UNOWNED (--allow-unowned).`);

mkdirSync(dir, { recursive: true });
const stagingFile = new URL("staging.jsonl", dir);
writeFileSync(stagingFile, toJsonl(result.rows));
console.log(`Wrote ${result.rows.length} staging rows to .saferide/migration/staging.jsonl`);
if (args["dry-run"]) {
  console.log("Dry run: nothing sent to Convex.");
  process.exit(0);
}

console.log("\nLoading staging table...");
await runConvexCli(["import", "--table", "legacyImport", fileURLToPath(stagingFile), "--append", "-y"], prod);
console.log("Applying (scheduled in pages; waiting for the counts to settle)...");
await convexRun("migrations:apply", {}, prod);

type Counts = { devices: number; deviceStatus: number; gpsReadings: number; emergencyEvents: number; claimCodes: number };
const keys: (keyof ExpectedCounts)[] = ["devices", "deviceStatus", "gpsReadings", "emergencyEvents", "claimCodes"];
const same = (a: Counts, b: ExpectedCounts) => keys.every((k) => a[k] === b[k]);
// migrations.apply gives no "finished" signal to a caller, so poll counts until they match
// the export, or stop changing for 10 polls (20 s), or 10 minutes pass.
let counts = await convexRun<Counts>("migrations:counts", {}, prod);
let stable = 0;
const deadline = Date.now() + 10 * 60_000;
while (!same(counts, result.expected) && stable < 10 && Date.now() < deadline) {
  await new Promise((r) => setTimeout(r, 2000));
  const next = await convexRun<Counts>("migrations:counts", {}, prod);
  stable = keys.every((k) => next[k] === counts[k]) ? stable + 1 : 0;
  counts = next;
}

console.log("\ntable             expected   actual");
let mismatch = false;
for (const k of keys) {
  const bad = counts[k] !== result.expected[k];
  mismatch ||= bad;
  console.log(`${k.padEnd(17)} ${String(result.expected[k]).padStart(8)} ${String(counts[k]).padStart(8)}${bad ? "  MISMATCH" : ""}`);
}
if (mismatch) {
  console.error("\nCounts do not match. apply is idempotent: investigate, then re-run `npx convex run migrations:apply '{}'` from the repo root.");
  process.exit(1);
}
console.log(`\nAll counts match. Now, from ${REPO_DIR}${prod ? " (with --prod)" : ""}:`);
console.log("  npx convex run migrations:clearStaging");
console.log("and delete .saferide/migration/ and .clerk/migrate/ (they hold location data and password hashes).");
