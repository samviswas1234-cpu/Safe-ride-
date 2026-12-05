// Creates a SafeRide test account in Clerk, registers a device in Convex, issues a pairing
// code and claims it as that user. The login is saved locally.
//
//   $env:CLERK_SECRET_KEY = Read-Host -MaskInput "Clerk dev secret key"
//   $env:CONVEX_URL = "https://<name>.convex.cloud"     # or CONVEX_URL in .env.local at the repo root
//   node scripts/setup-account.ts --email you@example.com
//
// Options:
//   --email <address>      required
//   --device-code <text>   register/use this device code (default: new "saferide-esp32-<hex>")
//   --device-name <text>   display name for a new device (default "SafeRide ESP32")
//   --prod                 run the Convex CLI against the production deployment
//   --direct-claim         skip the Clerk token path and claim with the internal admin:claimForOwner
//
// Needs a Clerk DEVELOPMENT instance (the Backend API session/token calls are a testing
// feature) with the Convex integration enabled. If minting a token fails, the script falls back
// to admin:claimForOwner and says so. The password is random, never printed, and saved with the
// ids in .saferide/account.json (git-ignored). CLERK_SECRET_KEY is read from the environment only.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { anyApi, clerk, convexRun, die, resolveConvexUrl, SAFERIDE_DIR, userClient } from "./convex-cli.ts";

const ACCOUNT_FILE = new URL("account.json", SAFERIDE_DIR);

type SavedAccount = {
  email: string;
  password: string;
  user_id: string; // Clerk user id
  device_id?: string;
  convex_url: string;
  created_at: string;
};

const randomHex = (bytes: number) =>
  Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (b) => b.toString(16).padStart(2, "0")).join("");

function generatePassword() {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "") + "aA1!";
}

function loadSaved(): SavedAccount | null {
  try { return JSON.parse(readFileSync(ACCOUNT_FILE, "utf8")); } catch { return null; }
}

function save(account: SavedAccount) {
  mkdirSync(SAFERIDE_DIR, { recursive: true });
  writeFileSync(ACCOUNT_FILE, JSON.stringify(account, null, 2) + "\n");
}

type ClerkUser = { id: string };

if (import.meta.main) {
  const { values: args } = parseArgs({
    args: process.argv.slice(2),
    options: { email: { type: "string" }, "device-code": { type: "string" }, "device-name": { type: "string" }, prod: { type: "boolean" }, "direct-claim": { type: "boolean" } },
    allowPositionals: true,
    strict: true,
  });
  const email = (args.email ?? "").trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) die("Pass --email <address>.");
  const secret = process.env.CLERK_SECRET_KEY;
  if (!secret) {
    die('Set CLERK_SECRET_KEY first (Clerk dashboard > API keys, dev instance).\n  PowerShell: $env:CLERK_SECRET_KEY = Read-Host -MaskInput "Clerk secret key"');
  }
  if (secret.startsWith("sk_live_")) die("This script is for a Clerk development instance (sk_test_...). Refusing a live key.");
  const convexUrl = resolveConvexUrl();
  if (!convexUrl) die("Set CONVEX_URL, or CONVEX_URL in .env.local at the repo root.");
  const prod = args.prod === true;

  // 1. Clerk user -------------------------------------------------------------
  let saved = loadSaved();
  if (saved && saved.email !== email) {
    die(`.saferide/account.json already holds a different account (${saved.email}). Move it away first.`);
  }
  const found = await clerk<ClerkUser[]>(secret, "GET", `/users?email_address=${encodeURIComponent(email)}`);
  if (found.length > 0 && !saved) {
    die(`A Clerk user for ${email} already exists, but its password is not saved here. Sign in through the app instead.`);
  }
  let userId: string;
  if (found.length === 0) {
    const password = generatePassword();
    // Users created through the Backend API have their email address marked verified (Clerk docs; not re-verified here).
    const created = await clerk<ClerkUser>(secret, "POST", "/users", { email_address: [email], password });
    userId = created.id;
    saved = { email, password, user_id: userId, convex_url: convexUrl, created_at: new Date().toISOString() };
    save(saved); // save before anything else can fail, so the login is never lost
    console.log(`[1/4] Clerk user created for ${email}. Login saved to .saferide/account.json`);
  } else {
    userId = found[0].id;
    console.log(`[1/4] Clerk user for ${email} already exists; using the saved login.`);
  }
  const account = saved!;
  account.user_id = userId;
  account.convex_url = convexUrl;

  // 2. Already paired? --------------------------------------------------------
  const owned = await convexRun<{ id: string; display_name: string } | null>("admin:deviceByOwner", { ownerId: userId }, prod);
  if (owned) {
    account.device_id = owned.id;
    save(account);
    console.log(`[2/4] Already paired with "${owned.display_name}" (${owned.id}). Nothing to pair.`);
    console.log("[4/4] Done.");
    process.exit(0);
  }

  // 3. Device + one-time pairing code -----------------------------------------
  const deviceCode = args["device-code"] ?? `saferide-esp32-${randomHex(4)}`;
  const deviceId = await convexRun<string>("admin:createDevice", { deviceCode, displayName: args["device-name"] ?? "SafeRide ESP32" }, prod);
  const issued = await convexRun<{ code: string; device_id: string; expires_at: number }>(
    "admin:issueClaimCode", { deviceCode, ttlMinutes: 15 }, prod);
  console.log(`[3/4] Device ${deviceId} ready, one-time pairing code issued (expires in 15 min).`);

  // 4. Claim as the user, then verify -----------------------------------------
  let method = "devices:claim as the Clerk user";
  let claim: { success: boolean; error?: string };
  let client: Awaited<ReturnType<typeof userClient>> | null = null;
  if (args["direct-claim"]) {
    method = "admin:claimForOwner (--direct-claim)";
    claim = await convexRun("admin:claimForOwner", { ownerId: userId, code: issued.code }, prod);
  } else {
    try {
      client = await userClient(convexUrl, secret, userId);
      claim = await client.mutation(anyApi.devices.claim, { code: issued.code });
    } catch (e) {
      console.log(`      Token path failed (${(e as Error).message.slice(0, 200)}).`);
      console.log("      Falling back to admin:claimForOwner.");
      client = null;
      method = "admin:claimForOwner (fallback: token path failed)";
      claim = await convexRun("admin:claimForOwner", { ownerId: userId, code: issued.code }, prod);
    }
  }
  if (!claim.success) die(`claim refused: ${claim.error}`);
  const check = await convexRun<{ id: string; display_name: string } | null>("admin:deviceByOwner", { ownerId: userId }, prod);
  if (!check || check.id !== deviceId) die("claim said success, but the device is not owned by this account.");
  account.device_id = deviceId;
  save(account);
  console.log(`[4/4] Paired via ${method}: "${check.display_name}" (${deviceId}) now belongs to ${email}.`);
}
