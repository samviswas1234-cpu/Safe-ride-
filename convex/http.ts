// HTTP endpoints for devices that upload directly (the ESP32 firmware). Served from the
// deployment's .convex.site URL. Each request carries the device's upload token:
//   POST /device/telemetry   Authorization: Bearer <token>   body: a firmware "gps" line
//   POST /device/event       Authorization: Bearer <token>   body: a firmware "event" line
// Responses are JSON in the same {success, error, ...} shape as the public mutations.
import { httpRouter } from "convex/server";
import { internal } from "./_generated/api";
import { httpAction, type ActionCtx } from "./_generated/server";
import { DEVICE_TOKEN_PATTERN } from "./lib/deviceToken";
import { sha256Hex } from "./lib/hash";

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

export default http;
