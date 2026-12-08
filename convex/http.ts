// HTTP endpoints for devices that upload directly (the ESP32 firmware). Served from the
// deployment's .convex.site URL. Each request carries the device's upload token:
//   POST /device/telemetry   Authorization: Bearer <token>   body: a firmware "gps" line
//   POST /device/event       Authorization: Bearer <token>   body: a firmware "event" line
//   POST /device/clip-url    Authorization: Bearer <token>   body: {boot, id}            (lib/clip.ts)
//   POST /device/clip        Authorization: Bearer <token>   body: {boot, id, storage_id, bytes, ...}
//   POST /device/health      Authorization: Bearer <token>   body: an ESP32-CAM "health" report
// Responses are JSON in the same {success, error, ...} shape as the public mutations.
//
// Crash-alert endpoints (see alerts.ts):
//   GET/POST /alerts/confirm       email contact opt-in (GET shows a button, POST confirms)
//   GET/POST /alerts/unsubscribe   remove an email contact (same pattern)
//   POST /telegram/webhook         Telegram bot updates (/start <code>, /stop)
// GET only ever shows a page: mail scanners open links, so the change needs a button press.
import { httpRouter } from "convex/server";
import { internal } from "./_generated/api";
import { httpAction, type ActionCtx } from "./_generated/server";
import { CANCEL_WINDOW_S, escapeHtml } from "./lib/alerts";
import { ERR_HAS_CLIP } from "./lib/clip";
import { DEVICE_TOKEN_PATTERN } from "./lib/deviceToken";
import { sameSecret, sha256Hex } from "./lib/hash";

/** Firmware lines are well under 512 bytes; anything much larger is not from a device. */
export const MAX_BODY_BYTES = 2048;

type Result = { success: boolean; error?: string };

function json(status: number, body: Result): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

/** Map an expected failure to an HTTP status the firmware can act on. */
function statusFor(r: Result): number {
  if (r.success) return 200;
  if (r.error === "Invalid device token.") return 401;
  if (r.error === "Too many requests.") return 429;
  if (r.error === ERR_HAS_CLIP) return 409;
  if (r.error === "This device is inactive." || r.error === "This device is not linked to an account yet.") return 403;
  return 400;
}

/** Check the token and body, then run the mutation with the token's hash (never the token). */
function deviceRoute(run: (ctx: ActionCtx, tokenHash: string, body: unknown) => Promise<Result>) {
  return httpAction(async (ctx, req) => {
    const m = /^Bearer ([0-9a-f]+)$/.exec(req.headers.get("Authorization") ?? "");
    if (!m || !DEVICE_TOKEN_PATTERN.test(m[1])) return json(401, { success: false, error: "Invalid device token." });
    const text = await req.text();
    if (new TextEncoder().encode(text).length > MAX_BODY_BYTES) {
      return json(413, { success: false, error: "Request body is too large." });
    }
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return json(400, { success: false, error: "Body must be JSON." });
    }
    const result = await run(ctx, await sha256Hex(m[1]), body);
    return json(statusFor(result), result);
  });
}

const http = httpRouter();

http.route({
  path: "/device/telemetry",
  method: "POST",
  handler: deviceRoute((ctx, tokenHash, telemetry) =>
    ctx.runMutation(internal.deviceApi.telemetry, { tokenHash, telemetry })
  ),
});

http.route({
  path: "/device/event",
  method: "POST",
  handler: deviceRoute((ctx, tokenHash, event) => ctx.runMutation(internal.deviceApi.event, { tokenHash, event })),
});

http.route({
  path: "/device/clip-url",
  method: "POST",
  handler: deviceRoute((ctx, tokenHash, body) => ctx.runMutation(internal.deviceApi.clipUrl, { tokenHash, body })),
});

http.route({
  path: "/device/clip",
  method: "POST",
  handler: deviceRoute((ctx, tokenHash, body) => ctx.runMutation(internal.deviceApi.clip, { tokenHash, body })),
});

http.route({
  path: "/device/health",
  method: "POST",
  handler: deviceRoute((ctx, tokenHash, body) => ctx.runMutation(internal.deviceApi.health, { tokenHash, body })),
});

// --------------------------------------------------------------- crash alerts ---

const CODE_PATTERN = /^[0-9a-f]{32}$/;

function page(status: number, title: string, body: string): Response {
  const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title></head>
<body style="font-family:sans-serif;max-width:32rem;margin:3rem auto;padding:0 1rem;line-height:1.5">
<h1 style="font-size:1.4rem">${escapeHtml(title)}</h1>${body}</body></html>`;
  return new Response(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "X-Frame-Options": "DENY",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'",
    },
  });
}

/** A page whose only action is a POST of `value` back to the same path. */
function buttonPage(path: string, field: string, value: string, title: string, text: string, button: string) {
  return page(200, title, `<p>${escapeHtml(text)}</p>
<form method="post" action="${path}"><input type="hidden" name="${field}" value="${escapeHtml(value)}">
<button type="submit" style="font-size:1rem;padding:.6rem 1.2rem">${escapeHtml(button)}</button></form>`);
}

async function formValue(req: Request, field: string): Promise<string> {
  const text = await req.text();
  if (text.length > 1024) return "";
  return new URLSearchParams(text).get(field) ?? "";
}

const invalidLink = () =>
  page(400, "Link not valid", "<p>This link is invalid, expired or already used. Ask the device owner to send a new invitation.</p>");

http.route({
  path: "/alerts/confirm",
  method: "GET",
  handler: httpAction(async (_ctx, req) => {
    const code = new URL(req.url).searchParams.get("code") ?? "";
    if (!CODE_PATTERN.test(code)) return invalidLink();
    return buttonPage("/alerts/confirm", "code", code, "Become an emergency contact",
      `You will get an email with the rider's location only if their SafeRide device detects a crash that is not cancelled within ${CANCEL_WINDOW_S} seconds.`,
      "Confirm");
  }),
});

http.route({
  path: "/alerts/confirm",
  method: "POST",
  handler: httpAction(async (ctx, req) => {
    const code = await formValue(req, "code");
    if (!CODE_PATTERN.test(code)) return invalidLink();
    const r = await ctx.runMutation(internal.alerts.confirmEmail, { codeHash: await sha256Hex(code) });
    if (!r.ok) return invalidLink();
    return page(200, "Confirmed", `<p>You are now an emergency contact for "${escapeHtml(r.deviceName)}". Every alert email has a link to stop them.</p>`);
  }),
});

http.route({
  path: "/alerts/unsubscribe",
  method: "GET",
  handler: httpAction(async (_ctx, req) => {
    const token = new URL(req.url).searchParams.get("token") ?? "";
    if (!CODE_PATTERN.test(token)) return invalidLink();
    return buttonPage("/alerts/unsubscribe", "token", token, "Stop crash alerts",
      "You will no longer get crash alerts from this SafeRide device.", "Stop alerts");
  }),
});

http.route({
  path: "/alerts/unsubscribe",
  method: "POST",
  handler: httpAction(async (ctx, req) => {
    const token = await formValue(req, "token");
    if (!CODE_PATTERN.test(token)) return invalidLink();
    await ctx.runMutation(internal.alerts.unsubscribe, { token });
    // Same answer whether or not it existed: the page reveals nothing about other contacts.
    return page(200, "Alerts stopped", "<p>You will not get any more crash alerts from this device.</p>");
  }),
});

/** Answer a Telegram update by returning a Bot API call as the webhook response. */
function telegramReply(chatId: number | string, text: string): Response {
  return new Response(JSON.stringify({ method: "sendMessage", chat_id: chatId, text }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

const TELEGRAM_HELP =
  "This is the SafeRide crash alert bot. To get alerts, open the invitation link the device owner sent you. Send /stop to stop all alerts.";

http.route({
  path: "/telegram/webhook",
  method: "POST",
  handler: httpAction(async (ctx, req) => {
    const secret = process.env.TELEGRAM_WEBHOOK_SECRET;
    if (!secret) return new Response("Telegram is not configured.", { status: 503 });
    if (!sameSecret(req.headers.get("X-Telegram-Bot-Api-Secret-Token") ?? "", secret)) {
      return new Response("Forbidden", { status: 403 });
    }
    const text = await req.text();
    if (text.length > 65536) return new Response(null, { status: 200 });
    let update: { message?: { chat?: { id?: number }; text?: string } };
    try {
      update = JSON.parse(text);
    } catch {
      return new Response(null, { status: 200 });
    }
    const chatId = update.message?.chat?.id;
    const msg = (update.message?.text ?? "").trim();
    // Anything else (edits, joins, stickers) is acknowledged and ignored, so Telegram does not retry.
    if (typeof chatId !== "number" || !msg) return new Response(null, { status: 200 });

    const start = /^\/start(?:@\w+)?(?:\s+(\S+))?$/.exec(msg);
    if (start) {
      const code = start[1] ?? "";
      if (!CODE_PATTERN.test(code)) return telegramReply(chatId, TELEGRAM_HELP);
      const r = await ctx.runMutation(internal.alerts.linkTelegram, { codeHash: await sha256Hex(code), chatId: String(chatId) });
      if (!r.ok) return telegramReply(chatId, "This invitation link is invalid, expired or already used. Ask the device owner for a new one.");
      return telegramReply(chatId,
        `You are now an emergency contact for "${r.deviceName}". You will get a message here with the rider's location if a crash is detected and not cancelled within ${CANCEL_WINDOW_S} seconds. Send /stop to stop all alerts.`);
    }
    if (/^\/stop(?:@\w+)?$/.test(msg)) {
      const r = await ctx.runMutation(internal.alerts.stopTelegram, { chatId: String(chatId) });
      return telegramReply(chatId, r.removed > 0 ? "Done. You will not get any more SafeRide alerts." : "You were not getting any SafeRide alerts.");
    }
    return telegramReply(chatId, TELEGRAM_HELP);
  }),
});

export default http;
