// Creates a SafeRide account, saves its login locally, and pairs it with a device
// through the real claim-device Edge Function.
//
//   $env:SUPABASE_SERVICE_ROLE_KEY = Read-Host -MaskInput "service role key"
//   deno run --allow-net --allow-env --allow-read --allow-write scripts/setup-account.ts --email you@example.com
//
// Options:
//   --email <address>      required
//   --device-id <uuid>     pair this existing, unowned device (default: register a new one)
//   --device-name <text>   display name for a newly registered device (default "SafeRide UNO")
//
// The password is random, never printed, and saved with the device id in
// .saferide/account.json (git-ignored). Keep that file private.
// The service role key is read from the environment only and never saved.
import { createClient } from "npm:@supabase/supabase-js@2.120.0";
import { parseArgs } from "jsr:@std/cli@1/parse-args";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "https://zplvezdjerigobugubgc.supabase.co";
// Publishable keys are public by design (the same key ships in index.html).
const PUBLISHABLE_KEY = Deno.env.get("SUPABASE_PUBLISHABLE_KEY") ?? "sb_publishable_QsJ0AImM2FvquYIYaa8NKw_Oa4BT0_0";
const ACCOUNT_FILE = new URL("../.saferide/account.json", import.meta.url);

type SavedAccount = {
  email: string;
  password: string;
  user_id: string;
  device_id?: string;
  supabase_url: string;
  created_at: string;
};

function die(message: string): never {
  console.error(`\nERROR: ${message}`);
  Deno.exit(1);
}

const randomHex = (bytes: number) =>
  Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (b) => b.toString(16).padStart(2, "0")).join("");

async function sha256Hex(text: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

function generatePassword() {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function loadSaved(): SavedAccount | null {
  try { return JSON.parse(Deno.readTextFileSync(ACCOUNT_FILE)); } catch { return null; }
}

function save(account: SavedAccount) {
  Deno.mkdirSync(new URL("../.saferide/", import.meta.url), { recursive: true });
  Deno.writeTextFileSync(ACCOUNT_FILE, JSON.stringify(account, null, 2) + "\n");
}

// deno-lint-ignore no-explicit-any
async function findUserByEmail(admin: any, email: string) {
  for (let page = 1; page <= 50; page++) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 200 });
    if (error) die(`Could not list users: ${error.message}`);
    const hit = data.users.find((u: { email?: string }) => u.email?.toLowerCase() === email);
    if (hit) return hit;
    if (data.users.length < 200) return null;
  }
  return null;
}

const args = parseArgs(Deno.args, { string: ["email", "device-id", "device-name"] });
const email = (args.email ?? "").trim().toLowerCase();
if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) die("Pass --email <address>.");
const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
if (!serviceKey) {
  die(
    "Set SUPABASE_SERVICE_ROLE_KEY first (Supabase dashboard > Project Settings > API keys > service_role / secret).\n" +
      '  PowerShell: $env:SUPABASE_SERVICE_ROLE_KEY = Read-Host -MaskInput "service role key"',
  );
}

const admin = createClient(SUPABASE_URL, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
const user = createClient(SUPABASE_URL, PUBLISHABLE_KEY, { auth: { persistSession: false, autoRefreshToken: false } });

// 1. Account ---------------------------------------------------------------
let saved = loadSaved();
if (saved && saved.email !== email) {
  die(`.saferide/account.json already holds a different account (${saved.email}). Move it away first.`);
}
const existing = await findUserByEmail(admin, email);
if (existing && !saved) {
  die(`An account for ${email} already exists, but its password is not saved here. Sign in through the app instead.`);
}
if (!existing) {
  const password = generatePassword();
  const { data, error } = await admin.auth.admin.createUser({ email, password, email_confirm: true });
  if (error || !data.user) die(`Could not create the account: ${error?.message}`);
  saved = { email, password, user_id: data.user.id, supabase_url: SUPABASE_URL, created_at: new Date().toISOString() };
  save(saved); // save before anything else can fail, so the login is never lost
  console.log(`[1/4] Account created for ${email} (email pre-confirmed). Login saved to .saferide/account.json`);
} else {
  console.log(`[1/4] Account for ${email} already exists; using the saved login.`);
}
const account = saved!;

// 2. Sign in as the user (the same way the app does) -------------------------
const { data: signIn, error: signInError } = await user.auth.signInWithPassword({ email, password: account.password });
if (signInError || !signIn.session) die(`Sign-in failed: ${signInError?.message}`);
console.log(`[2/4] Signed in as ${email}.`);

// 3. Device + one-time pairing code -------------------------------------------
const { data: owned } = await user.from("devices").select("id, display_name").eq("owner_user_id", signIn.user.id);
if (owned && owned.length > 0) {
  account.device_id = owned[0].id;
  save(account);
  console.log(`[3/4] Already paired with "${owned[0].display_name}" (${owned[0].id}). Nothing to pair.`);
  console.log(`[4/4] Done.`);
  Deno.exit(0);
}

let deviceId = args["device-id"];
if (deviceId) {
  const { data: dev, error } = await admin.from("devices").select("id, owner_user_id, is_active").eq("id", deviceId).maybeSingle();
  if (error || !dev) die(`Device ${deviceId} not found.`);
  if (dev.owner_user_id) die(`Device ${deviceId} is already owned by another account.`);
  if (!dev.is_active) die(`Device ${deviceId} is inactive.`);
} else {
  const { data: dev, error } = await admin.from("devices")
    .insert({ device_code: `saferide-uno-${randomHex(4)}`, display_name: args["device-name"] ?? "SafeRide UNO" })
    .select("id").single();
  if (error || !dev) die(`Could not register a device: ${error?.message}`);
  deviceId = dev.id;
}

const code = randomHex(16); // 32 hex chars, same format the app accepts
const { error: codeError } = await admin.from("device_claim_codes").insert({
  device_id: deviceId,
  code_hash: await sha256Hex(code),
  expires_at: new Date(Date.now() + 15 * 60_000).toISOString(),
});
if (codeError) die(`Could not create a pairing code: ${codeError.message}`);
console.log(`[3/4] Device ${deviceId} ready, one-time pairing code issued (expires in 15 min).`);

// 4. Pair through the real Edge Function, then verify --------------------------
const { data: claim, error: claimError } = await user.functions.invoke("claim-device", { body: { code } });
if (claimError || !claim?.success) die(`claim-device refused: ${claim?.error ?? claimError?.message}`);
const { data: check } = await user.from("devices").select("id, display_name, owner_user_id").eq("id", deviceId).maybeSingle();
if (!check || check.owner_user_id !== signIn.user.id) die("claim-device said success, but the device is not owned by this account.");
account.device_id = deviceId;
save(account);
console.log(`[4/4] Paired: "${check.display_name}" (${deviceId}) now belongs to ${email}.`);
