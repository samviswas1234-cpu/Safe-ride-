// The rider's emergency medical profile (one per account). Shown to emergency contacts in
// crash and SOS alerts only; see lib/alerts.ts. It belongs to the account, so releasing a
// device does not delete it.
import { v } from "convex/values";
import { mutation, query } from "./_generated/server";
import { fail } from "./lib/device";
import { getOwnerId } from "./lib/owner";
import { parseProfileInput } from "./lib/profile";

/** The signed-in user's profile (empty strings for unset text), or null if never saved. */
export const get = query({
  args: {},
  handler: async (ctx) => {
    const ownerId = await getOwnerId(ctx);
    if (!ownerId) return null;
    const p = await ctx.db.query("riderProfiles").withIndex("by_owner", (q) => q.eq("ownerId", ownerId)).unique();
    if (!p) return null;
    return {
      full_name: p.fullName ?? "",
      blood_group: p.bloodGroup ?? "",
      allergies: p.allergies ?? "",
      conditions: p.conditions ?? "",
      medications: p.medications ?? "",
      emergency_notes: p.emergencyNotes ?? "",
      date_of_birth: p.dateOfBirth ?? null,
      updated_at: p.updatedAt,
    };
  },
});

/** Save the profile. Omitted fields stay as they are; "" clears a field. */
export const save = mutation({
  args: {
    fullName: v.optional(v.string()),
    bloodGroup: v.optional(v.string()),
    allergies: v.optional(v.string()),
    conditions: v.optional(v.string()),
    medications: v.optional(v.string()),
    emergencyNotes: v.optional(v.string()),
    dateOfBirth: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const ownerId = await getOwnerId(ctx);
    if (!ownerId) return fail("Sign in first.");
    const parsed = parseProfileInput(args);
    if (!parsed.ok) return fail(parsed.error);
    // "" clears: patching a field to undefined removes it.
    const fields = Object.fromEntries(Object.entries(parsed.patch).map(([k, val]) => [k, val === "" ? undefined : val]));
    const updatedAt = Date.now();
    const existing = await ctx.db.query("riderProfiles").withIndex("by_owner", (q) => q.eq("ownerId", ownerId)).unique();
    if (existing) await ctx.db.patch(existing._id, { ...fields, updatedAt });
    else await ctx.db.insert("riderProfiles", { ownerId, ...fields, updatedAt });
    return { success: true as const, updated_at: updatedAt };
  },
});
