import type { Doc } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";

/** Result of a public mutation that failed in an expected way. */
export type Failure = { success: false; error: string };
export const fail = (error: string): Failure => ({ success: false, error });

/** The device with this id string, but only if `ownerId` owns it. Garbage ids give null. */
export async function ownedDevice(
  ctx: Pick<QueryCtx, "db">,
  ownerId: string,
  deviceId: string,
): Promise<Doc<"devices"> | null> {
  const id = ctx.db.normalizeId("devices", deviceId);
  if (!id) return null;
  const device = await ctx.db.get(id);
  return device && device.ownerId === ownerId ? device : null;
}

/** Clamp an optional client-supplied limit to a whole number in 1..max. */
export function clampLimit(limit: number | undefined, fallback: number, max: number): number {
  const n = Number.isFinite(limit) ? Math.floor(limit as number) : fallback;
  return Math.min(Math.max(n, 1), max);
}
