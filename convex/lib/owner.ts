import type { QueryCtx } from "../_generated/server";

/** The signed-in user's id (Clerk subject), or null when signed out. */
export async function getOwnerId(ctx: Pick<QueryCtx, "auth">): Promise<string | null> {
  const identity = await ctx.auth.getUserIdentity();
  return identity?.subject ?? null;
}
