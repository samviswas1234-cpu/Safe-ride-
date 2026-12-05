import { internal } from "../_generated/api";
import type { Doc } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { revokeTokens } from "./deviceToken";

/**
 * Hand a device back to the pool: unlink it from its owner and wipe what that owner left on it,
 * so the next owner starts clean. Used by the owner's "forget device" (devices.release) and by
 * the admin's releaseDevice, which must not leave the old owner's data behind either.
 *
 * Done at once, in this transaction: ownership, upload tokens (a token left on the old hardware
 * cannot post to the next owner's account), unused pairing codes, emergency contacts (they must
 * not get alerts, or locations, for someone else's ride), the last position, history settings
 * and any open link challenge. Done in the background: the history, events and delivery log,
 * which can be large (crons.purgeDevice, bounded per run). Only rows up to now are purged, so a
 * quick re-pairing never loses the new owner's data.
 */
export async function releaseDeviceData(ctx: MutationCtx, device: Doc<"devices">): Promise<void> {
  const id = device._id;
  await ctx.db.patch(id, {
    ownerId: undefined,
    claimedAt: undefined,
    storeHistory: false,
    historyRetentionDays: 7,
    lastTestAlertAt: undefined,
    linkNonce: undefined,
    linkNonceExpiresAt: undefined,
  });
  await revokeTokens(ctx, id);

  const contacts = await ctx.db.query("alertContacts").withIndex("by_device", (q) => q.eq("deviceId", id)).collect();
  for (const row of contacts) await ctx.db.delete(row._id);
  const codes = await ctx.db.query("claimCodes").withIndex("by_device", (q) => q.eq("deviceId", id)).collect();
  for (const row of codes) await ctx.db.delete(row._id);
  const status = await ctx.db.query("deviceStatus").withIndex("by_device", (q) => q.eq("deviceId", id)).collect();
  for (const row of status) await ctx.db.delete(row._id);

  await ctx.scheduler.runAfter(0, internal.crons.purgeDevice, { deviceId: id, before: Date.now() });
}
