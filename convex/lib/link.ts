import type { Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { fail, ownedDevice } from "./device";
import { hmacSha256Hex, randomHex, sameSecret } from "./hash";

/** How long a challenge stays valid. Long enough for a BLE round trip, too short to hoard. */
export const LINK_CHALLENGE_TTL_MS = 2 * 60_000;

const PROOF_PATTERN = /^[0-9a-f]{64}$/;

async function liveTokenHashes(ctx: Pick<MutationCtx, "db">, deviceId: Id<"devices">): Promise<string[]> {
  const rows = await ctx.db.query("deviceTokens")
    .withIndex("by_device", (q) => q.eq("deviceId", deviceId))
    .filter((q) => q.eq(q.field("revokedAt"), undefined))
    .collect();
  return rows.map((r) => r.tokenHash);
}

/**
 * Link check, step 1. The phone is connected to a Bluetooth device and wants to know whether it
 * is really the owner's device `deviceId`. Returns a one-time challenge for the phone to send to
 * the device (`prove(<nonce>)` over BLE). Only a device that holds the upload token can answer,
 * so a lookalike advertising the same name cannot. A device with no token cannot be checked.
 */
export async function issueLinkChallenge(ctx: MutationCtx, ownerId: string, deviceId: string) {
  const device = await ownedDevice(ctx, ownerId, deviceId);
  if (!device) return fail("Device not found.");
  if (!device.isActive) return fail("This device is inactive.");
  if ((await liveTokenHashes(ctx, device._id)).length === 0) {
    return fail("This device has no upload token, so it cannot prove its identity. Provision it first.");
  }
  const nonce = randomHex(16);
  const expiresAt = Date.now() + LINK_CHALLENGE_TTL_MS;
  await ctx.db.patch(device._id, { linkNonce: nonce, linkNonceExpiresAt: expiresAt });
  return { success: true as const, nonce, expires_at: expiresAt };
}

/**
 * Link check, step 2. `proof` is what the device answered: HMAC-SHA256 of the nonce, keyed with
 * the hex SHA-256 of its upload token (the same value the server stores). The challenge is
 * single use: it is spent by the first answer, right or wrong.
 */
export async function verifyLinkForOwner(ctx: MutationCtx, ownerId: string, args: { deviceId: string; proof: string }) {
  const device = await ownedDevice(ctx, ownerId, args.deviceId);
  if (!device) return fail("Device not found.");
  const proof = args.proof.trim().toLowerCase();
  if (!PROOF_PATTERN.test(proof)) return fail("Proof must be 64 hex characters.");

  const nonce = device.linkNonce;
  if (nonce === undefined || device.linkNonceExpiresAt === undefined || device.linkNonceExpiresAt < Date.now()) {
    return fail("Ask for a new challenge first.");
  }
  await ctx.db.patch(device._id, { linkNonce: undefined, linkNonceExpiresAt: undefined });

  for (const tokenHash of await liveTokenHashes(ctx, device._id)) {
    if (sameSecret(await hmacSha256Hex(tokenHash, nonce), proof)) {
      return { success: true as const, device_id: device._id as string, verified: true as const };
    }
  }
  return fail("That Bluetooth device could not prove it is this device.");
}
