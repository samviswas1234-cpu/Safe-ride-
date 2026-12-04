import type { MutationCtx } from "../_generated/server";
import { fail } from "./device";
import { sha256Hex } from "./hash";
import { normalizePairingCode } from "./validate";

const MAX_FAILURES = 5;
const WINDOW_MS = 15 * 60 * 1000;

/**
 * Claim a device with a pairing code for `ownerId`. Same order as the old claim-device
 * function: rate limit, format, code lookup, device check. Failures are returned (not
 * thrown) so the pairingAttempts row is committed.
 */
export async function claimForOwner(ctx: MutationCtx, ownerId: string, rawCode: unknown) {
  const now = Date.now();

  // Rate limit: max 5 failed attempts per user per 15 minutes.
  const recent = await ctx.db.query("pairingAttempts")
    .withIndex("by_owner_time", (q) => q.eq("ownerId", ownerId).gte("attemptedAt", now - WINDOW_MS))
    .take(MAX_FAILURES);
  if (recent.length >= MAX_FAILURES) return fail("Too many failed attempts. Wait 15 minutes and try again.");

  const recordFailure = () => ctx.db.insert("pairingAttempts", { ownerId, attemptedAt: now });

  const code = normalizePairingCode(rawCode);
  if (!code) {
    await recordFailure();
    return fail("Enter the 32-character pairing code.");
  }
  const hash = await sha256Hex(code);

  const candidates = await ctx.db.query("claimCodes")
    .withIndex("by_hash", (q) => q.eq("codeHash", hash)).collect();
  const claim = candidates.find((c) => c.usedAt === undefined && c.expiresAt > now);
  if (!claim) {
    await recordFailure();
    return fail("Pairing code is invalid, expired, or already used.");
  }

  // Not a wrong guess, so no failure is recorded and the code stays usable.
  const device = await ctx.db.get(claim.deviceId);
  if (!device || !device.isActive || device.ownerId !== undefined) {
    return fail("This device is already linked to an account or is inactive. Contact the project owner.");
  }

  await ctx.db.patch(claim._id, { usedAt: now });
  await ctx.db.patch(device._id, { ownerId, claimedAt: now });
  return { success: true as const, device_id: device._id as string, display_name: device.displayName };
}
