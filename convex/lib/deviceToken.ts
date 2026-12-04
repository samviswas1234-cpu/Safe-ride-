import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { fail, type Failure } from "./device";
import { randomHex, sha256Hex } from "./hash";

/** A device token is 32 random bytes as lowercase hex. */
export const DEVICE_TOKEN_PATTERN = /^[0-9a-f]{64}$/;

/** Revoke every live token of a device. Returns how many were revoked. */
export async function revokeTokens(ctx: MutationCtx, deviceId: Id<"devices">): Promise<number> {
  const live = await ctx.db.query("deviceTokens")
    .withIndex("by_device", (q) => q.eq("deviceId", deviceId))
    .filter((q) => q.eq(q.field("revokedAt"), undefined))
    .collect();
  const now = Date.now();
  for (const row of live) await ctx.db.patch(row._id, { revokedAt: now });
  return live.length;
}

/** Replace the device's token with a new one. Returns the raw token, which is never stored. */
export async function issueToken(ctx: MutationCtx, deviceId: Id<"devices">): Promise<string> {
  await revokeTokens(ctx, deviceId);
  const token = randomHex(32);
  await ctx.db.insert("deviceTokens", { deviceId, tokenHash: await sha256Hex(token), createdAt: Date.now() });
  return token;
}

/**
 * The device a token hash belongs to, if the token is live and the device is active and
 * linked to an account. Uploads are stored for that account, exactly as if its owner sent them.
 */
export async function deviceForToken(
  ctx: Pick<QueryCtx, "db">,
  tokenHash: string,
): Promise<{ device: Doc<"devices">; ownerId: string } | Failure> {
  const row = await ctx.db.query("deviceTokens").withIndex("by_hash", (q) => q.eq("tokenHash", tokenHash)).unique();
  if (!row || row.revokedAt !== undefined) return fail("Invalid device token.");
  const device = await ctx.db.get(row.deviceId);
  if (!device) return fail("Invalid device token.");
  if (!device.isActive) return fail("This device is inactive.");
  if (device.ownerId === undefined) return fail("This device is not linked to an account yet.");
  return { device, ownerId: device.ownerId };
}
