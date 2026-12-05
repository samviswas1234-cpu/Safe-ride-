// Points your Telegram bot at this Convex deployment's webhook and sets its command list.
// Run once per deployment (dev and prod each need it), after setting the Convex env vars:
//
//   $env:TELEGRAM_BOT_TOKEN = "<token from @BotFather>"        # this shell only; never commit it
//   $env:TELEGRAM_WEBHOOK_SECRET = "<same value as on Convex>"
//   node scripts/setup-telegram-webhook.ts --site https://<name>.convex.site
//
// --site defaults to CONVEX_SITE_URL in .env.local. The token and secret are read from the
// environment and never printed.
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { die } from "./convex-cli.ts";

const { values: args } = parseArgs({ args: process.argv.slice(2), options: { site: { type: "string" } }, allowPositionals: true, strict: true });
const token = process.env.TELEGRAM_BOT_TOKEN;
const secret = process.env.TELEGRAM_WEBHOOK_SECRET;
if (!token) die("Set TELEGRAM_BOT_TOKEN in this shell.");
if (!secret || !/^[A-Za-z0-9_-]{16,256}$/.test(secret)) {
  die("Set TELEGRAM_WEBHOOK_SECRET: 16-256 characters of A-Z, a-z, 0-9, _ or - (Telegram's rule).");
}

let site = args.site;
if (!site) {
  try {
    const env = readFileSync(new URL("../.env.local", import.meta.url), "utf8");
    site = env.match(/^\s*CONVEX_SITE_URL\s*=\s*["']?([^"'\s#]+)/m)?.[1];
  } catch { /* no .env.local */ }
}
if (!site || !/^https:\/\/[^/]+\.convex\.site\/?$/.test(site)) die("Pass --site https://<name>.convex.site (or set CONVEX_SITE_URL in .env.local).");
const url = `${site.replace(/\/+$/, "")}/telegram/webhook`;

async function call(method: string, body: unknown) {
  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json.ok) die(`${method} failed (${res.status}): ${json.description ?? "no description"}`);
  return json.result;
}

const me = await call("getMe", {});
await call("setWebhook", { url, secret_token: secret, allowed_updates: ["message"], drop_pending_updates: true });
await call("setMyCommands", {
  commands: [
    { command: "start", description: "Link this chat with an invitation code" },
    { command: "stop", description: "Stop all SafeRide alerts to this chat" },
  ],
});
const info = await call("getWebhookInfo", {});
console.log(`Bot @${me.username} now posts to ${info.url}`);
console.log(`Set TELEGRAM_BOT_USERNAME=${me.username} on the Convex deployment if you have not yet.`);
if (info.last_error_message) console.log(`Telegram's last delivery error: ${info.last_error_message}`);
