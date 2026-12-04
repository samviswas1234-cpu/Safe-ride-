// What the HTTP endpoints in http.ts run. Internal: only reachable through those endpoints
// (which check the token's shape and hash it) or `npx convex run`.
import { v } from "convex/values";
import { internalMutation } from "./_generated/server";
import { deviceForToken } from "./lib/deviceToken";
import { fail } from "./lib/device";
import { ingestForOwner } from "./lib/ingest";
import { reportForOwner } from "./lib/report";

/** A device may post telemetry at most this often; the firmware sends every 5 s. */
export const MIN_TELEMETRY_INTERVAL_MS = 1000;

export const telemetry = internalMutation({
  args: { tokenHash: v.string(), telemetry: v.optional(v.any()) },
  handler: async (ctx, args) => {
    const found = await deviceForToken(ctx, args.tokenHash);
    if ("success" in found) return found;
    const last = await ctx.db.query("deviceStatus")
      .withIndex("by_device", (q) => q.eq("deviceId", found.device._id)).unique();
    if (last && Date.now() - last.receivedAt < MIN_TELEMETRY_INTERVAL_MS) return fail("Too many requests.");
    // The request arrives as it is sent (the firmware does not queue readings), so it is current.
    return await ingestForOwner(ctx, found.ownerId, { deviceId: found.device._id, telemetry: args.telemetry });
  },
});

export const event = internalMutation({
  args: { tokenHash: v.string(), event: v.optional(v.any()) },
  handler: async (ctx, args) => {
    const found = await deviceForToken(ctx, args.tokenHash);
    if ("success" in found) return found;
    return await reportForOwner(ctx, found.ownerId, { deviceId: found.device._id, event: args.event });
  },
});
