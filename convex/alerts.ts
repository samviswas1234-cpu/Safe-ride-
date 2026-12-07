// Crash alerts: emergency contacts (owner-managed), and the internal functions the sender
// (alertsSend.ts) and the HTTP endpoints (http.ts) use. Contacts must opt in before they get
// anything, and they only ever receive a location when a crash is not cancelled.
import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { internalMutation, internalQuery, mutation, query, type MutationCtx } from "./_generated/server";
import {
  type AlertInfo,
  cleanName,
  LINK_TTL_MS,
  MAX_CONTACTS,
  MAX_INVITES_PER_DAY,
  normalizeEmail,
  TEST_COOLDOWN_MS,
} from "./lib/alerts";
import { clampLimit, fail, ownedDevice } from "./lib/device";
import { randomHex, sha256Hex } from "./lib/hash";
import { getOwnerId } from "./lib/owner";
import { loadMedicalInfo } from "./lib/profile";

const DAY_MS = 864e5;
const channelV = v.union(v.literal("email"), v.literal("telegram"));
const kindV = v.union(v.literal("crash"), v.literal("cancelled"), v.literal("test"), v.literal("sos"));

// ------------------------------------------------------------------ owner API ---

/** The owner's emergency contacts for a device; [] for anyone else. */
export const contacts = query({
  args: { deviceId: v.string() },
  handler: async (ctx, args) => {
    const ownerId = await getOwnerId(ctx);
    if (!ownerId) return [];
    const device = await ownedDevice(ctx, ownerId, args.deviceId);
    if (!device) return [];
    const rows = await ctx.db.query("alertContacts").withIndex("by_device", (q) => q.eq("deviceId", device._id)).collect();
    return rows.map((c) => ({
      id: c._id as string,
      channel: c.channel,
      name: c.name ?? null,
      email: c.email ?? null,
      status: c.status,
      link_expires_at: c.status === "pending" ? c.linkExpiresAt ?? null : null,
      // Why the last confirmation email did not go out; the owner can resend it.
      confirm_error: c.status === "pending" && c.channel === "email" ? c.confirmError ?? null : null,
      created_at: c.createdAt,
    }));
  },
});

/** Checks shared by both "add contact" mutations. Returns the device, or a Failure. */
async function canInvite(ctx: MutationCtx, ownerId: string, deviceId: string) {
  const device = await ownedDevice(ctx, ownerId, deviceId);
  if (!device) return fail("Device not found.");
  const existing = await ctx.db.query("alertContacts").withIndex("by_device", (q) => q.eq("deviceId", device._id)).collect();
  // Expired invitations do not hold a slot.
  const live = existing.filter((c) => c.status === "active" || (c.linkExpiresAt ?? 0) > Date.now());
  if (live.length >= MAX_CONTACTS) return fail(`A device can have at most ${MAX_CONTACTS} emergency contacts.`);
  if (await inviteLimitReached(ctx, ownerId)) return fail("Too many invitations today. Try again tomorrow.");
  return { device, existing };
}

/** The owner has used up today's invitations (new contacts and resends share the limit). */
async function inviteLimitReached(ctx: MutationCtx, ownerId: string): Promise<boolean> {
  const since = Date.now() - DAY_MS;
  const invites = await ctx.db.query("alertInvites")
    .withIndex("by_owner_time", (q) => q.eq("ownerId", ownerId).gt("at", since)).take(MAX_INVITES_PER_DAY);
  return invites.length >= MAX_INVITES_PER_DAY;
}

/**
 * A fresh single-use link code for a pending contact, counted against the owner's invitation
 * limit. Returns the raw code once, and the fields to store (only the hash is kept).
 */
async function newLinkCode(ctx: MutationCtx, ownerId: string, now: number) {
  const code = randomHex(16);
  await ctx.db.insert("alertInvites", { ownerId, at: now });
  return { code, link: { linkHash: await sha256Hex(code), linkExpiresAt: now + LINK_TTL_MS } };
}

/** Insert a pending contact with a fresh single-use link code. Returns the raw code once. */
async function insertPending(
  ctx: MutationCtx,
  ownerId: string,
  device: Doc<"devices">,
  fields: { channel: "email" | "telegram"; email?: string; name?: string },
) {
  const now = Date.now();
  const { code, link } = await newLinkCode(ctx, ownerId, now);
  const contactId = await ctx.db.insert("alertContacts", {
    deviceId: device._id,
    ...fields,
    status: "pending",
    ...link,
    unsubscribeToken: randomHex(16),
    createdAt: now,
  });
  return { contactId, code };
}

function telegramLink(bot: string, code: string): string {
  return `https://t.me/${bot.replace(/^@/, "")}?start=${code}`;
}

/** Add an email contact. They get a confirmation email and receive nothing until they confirm. */
export const addEmailContact = mutation({
  args: { deviceId: v.string(), email: v.string(), name: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const ownerId = await getOwnerId(ctx);
    if (!ownerId) return fail("Sign in first.");
    const email = normalizeEmail(args.email);
    if (!email) return fail("Enter a valid email address.");
    const ok = await canInvite(ctx, ownerId, args.deviceId);
    if ("success" in ok) return ok;
    if (ok.existing.some((c) => c.email === email)) return fail("That email is already a contact for this device.");
    const { contactId, code } = await insertPending(ctx, ownerId, ok.device, {
      channel: "email",
      email,
      name: cleanName(args.name),
    });
    await ctx.scheduler.runAfter(0, internal.alertsSend.sendEmailConfirmation, { contactId, code });
    return { success: true as const, contact_id: contactId as string };
  },
});

/**
 * Add a Telegram contact. Returns a t.me link for the owner to pass on; the contact opens it
 * and taps Start, which links their chat. The link works once, for 48 hours.
 */
export const addTelegramContact = mutation({
  args: { deviceId: v.string(), name: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const ownerId = await getOwnerId(ctx);
    if (!ownerId) return fail("Sign in first.");
    const bot = process.env.TELEGRAM_BOT_USERNAME;
    if (!bot) return fail("Telegram alerts are not configured.");
    const ok = await canInvite(ctx, ownerId, args.deviceId);
    if ("success" in ok) return ok;
    const { contactId, code } = await insertPending(ctx, ownerId, ok.device, {
      channel: "telegram",
      name: cleanName(args.name),
    });
    return {
      success: true as const,
      contact_id: contactId as string,
      link: telegramLink(bot, code),
    };
  },
});

/**
 * Send a pending contact a new confirmation: a new code, valid for 48 hours (the old one stops
 * working). Email contacts get the email again; Telegram contacts get a new t.me link to pass
 * on. Counts against the daily invitation limit.
 */
export const resendConfirmation = mutation({
  args: { deviceId: v.string(), contactId: v.string() },
  handler: async (ctx, args) => {
    const ownerId = await getOwnerId(ctx);
    if (!ownerId) return fail("Sign in first.");
    const device = await ownedDevice(ctx, ownerId, args.deviceId);
    const id = ctx.db.normalizeId("alertContacts", args.contactId);
    const contact = device && id ? await ctx.db.get(id) : null;
    if (!device || !contact || contact.deviceId !== device._id) return fail("Contact not found.");
    if (contact.status !== "pending") return fail("This contact is already confirmed.");
    const bot = process.env.TELEGRAM_BOT_USERNAME;
    if (contact.channel === "telegram" && !bot) return fail("Telegram alerts are not configured.");
    if (await inviteLimitReached(ctx, ownerId)) return fail("Too many invites. Try again later.");

    const { code, link } = await newLinkCode(ctx, ownerId, Date.now());
    await ctx.db.patch(contact._id, { ...link, confirmError: undefined });
    if (contact.channel === "email") {
      await ctx.scheduler.runAfter(0, internal.alertsSend.sendEmailConfirmation, { contactId: contact._id, code });
      return { success: true as const, channel: "email" as const };
    }
    return { success: true as const, channel: "telegram" as const, link: telegramLink(bot!, code) };
  },
});

/** Remove one of the owner's contacts. */
export const removeContact = mutation({
  args: { contactId: v.string() },
  handler: async (ctx, args) => {
    const ownerId = await getOwnerId(ctx);
    if (!ownerId) return fail("Sign in first.");
    const id = ctx.db.normalizeId("alertContacts", args.contactId);
    const contact = id ? await ctx.db.get(id) : null;
    if (!contact || !(await ownedDevice(ctx, ownerId, contact.deviceId))) return fail("Contact not found.");
    await ctx.db.delete(contact._id);
    return { success: true as const };
  },
});

/** Send a clearly marked test alert to the device's active contacts (once a minute at most). */
export const sendTest = mutation({
  args: { deviceId: v.string() },
  handler: async (ctx, args) => {
    const ownerId = await getOwnerId(ctx);
    if (!ownerId) return fail("Sign in first.");
    const device = await ownedDevice(ctx, ownerId, args.deviceId);
    if (!device) return fail("Device not found.");
    if (!(await hasActiveContact(ctx, device._id))) return fail("Add and confirm an emergency contact first.");
    const now = Date.now();
    if (device.lastTestAlertAt !== undefined && now - device.lastTestAlertAt < TEST_COOLDOWN_MS) {
      return fail("Wait a minute between test alerts.");
    }
    // Same transaction as the check, so double-clicks cannot queue two tests.
    await ctx.db.patch(device._id, { lastTestAlertAt: now });
    await ctx.scheduler.runAfter(0, internal.alertsSend.deliver, { deviceId: device._id, kind: "test" });
    return { success: true as const };
  },
});

/** Recent alert messages for an owned device, newest first; [] for anyone else. */
export const deliveries = query({
  args: { deviceId: v.string(), limit: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const ownerId = await getOwnerId(ctx);
    if (!ownerId) return [];
    const device = await ownedDevice(ctx, ownerId, args.deviceId);
    if (!device) return [];
    const rows = await ctx.db.query("alertDeliveries")
      .withIndex("by_device_at", (q) => q.eq("deviceId", device._id)).order("desc")
      .take(clampLimit(args.limit, 20, 100));
    return rows.map((d) => ({
      kind: d.kind,
      channel: d.channel,
      contact_id: d.contactId as string,
      event_id: (d.eventId as string | undefined) ?? null,
      ok: d.ok,
      error: d.error ?? null,
      at: d.at,
    }));
  },
});

// ------------------------------------------------------- crash hooks (lib/report) ---

export async function hasActiveContact(ctx: Pick<MutationCtx, "db">, deviceId: Id<"devices">) {
  const rows = await ctx.db.query("alertContacts").withIndex("by_device", (q) => q.eq("deviceId", deviceId)).collect();
  return rows.some((c) => c.status === "active");
}

// ------------------------------------------------------------------- internal ---

export type AlertPayload = { skip: string } | { info: AlertInfo; recipients: Recipient[] };
export type PendingEmail = { email: string; name: string | null; deviceName: string } | null;
export type Recipient = { id: Id<"alertContacts">; channel: "email" | "telegram"; email?: string; chatId?: string; unsubscribeToken: string };

/**
 * Everything the sender needs for one alert, or a reason to skip it. A crash alert is skipped
 * when the crash was cancelled in the meantime; contacts that already got this message are left out.
 */
export const alertPayload = internalQuery({
  args: { deviceId: v.id("devices"), eventId: v.optional(v.id("emergencyEvents")), kind: kindV },
  handler: async (ctx, args): Promise<AlertPayload> => {
    const device = await ctx.db.get(args.deviceId);
    if (!device) return { skip: "device gone" };
    const event = args.eventId ? await ctx.db.get(args.eventId) : null;
    if (args.kind !== "test" && !event) return { skip: "event gone" };
    if (args.kind === "crash" && (event!.eventStatus !== "detected" || event!.cancelledAt !== undefined)) {
      return { skip: "crash cancelled" };
    }

    const already = new Set<string>();
    // Contacts that really got the crash alert: only they hear that it was a false alarm.
    const alerted = new Set<string>();
    if (event) {
      const sent = await ctx.db.query("alertDeliveries").withIndex("by_event", (q) => q.eq("eventId", event._id)).collect();
      for (const d of sent) {
        if (!d.ok) continue;
        if (d.kind === args.kind) already.add(d.contactId);
        if (d.kind === "crash") alerted.add(d.contactId);
      }
    }
    const recipients = (await ctx.db.query("alertContacts").withIndex("by_device", (q) => q.eq("deviceId", device._id)).collect())
      .filter((c) => c.status === "active" && !already.has(c._id) && (args.kind !== "cancelled" || alerted.has(c._id)))
      .map((c) => ({ id: c._id, channel: c.channel, email: c.email, chatId: c.telegramChatId, unsubscribeToken: c.unsubscribeToken }));
    if (recipients.length === 0) return { skip: "no recipients" };

    let latitude = event?.latitude ?? null;
    let longitude = event?.longitude ?? null;
    let positionSource: AlertInfo["positionSource"] = latitude !== null && longitude !== null ? "event" : null;
    // A device that reports how old its fix was (UNO 1.3.0+) lets the alert say so.
    let positionAgeMs: number | null = positionSource === "event" ? event?.positionAgeMs ?? null : null;
    if ((args.kind === "crash" || args.kind === "sos") && positionSource === null) {
      // No fix in the crash report: fall back to the last known position, if it is recent.
      const s = await ctx.db.query("deviceStatus").withIndex("by_device", (q) => q.eq("deviceId", device._id)).unique();
      if (s && s.latitude !== undefined && s.longitude !== undefined && event!.createdAt - s.receivedAt < 30 * 60_000) {
        latitude = s.latitude;
        longitude = s.longitude;
        positionSource = "last_status";
        positionAgeMs = Math.max(0, event!.createdAt - s.receivedAt);
      }
    }
    return {
      info: {
        kind: args.kind,
        deviceName: device.displayName,
        // GPS time of the crash when the device sent one, else when it arrived.
        at: event?.deviceTime ?? event?.createdAt ?? Date.now(),
        latitude,
        longitude,
        positionSource,
        positionAgeMs,
        speedBefore: event?.speedBefore ?? null,
        speedAfter: event?.speedAfter ?? null,
        peakG: event?.peakG ?? null,
        // Medical info goes to crash and SOS alerts only, never to tests or all-clears.
        medical: args.kind === "crash" || args.kind === "sos" ? await loadMedicalInfo(ctx, device.ownerId) : null,
        timeZone: process.env.ALERT_TIME_ZONE,
      },
      recipients,
    };
  },
});

export const recordDeliveries = internalMutation({
  args: {
    deviceId: v.id("devices"),
    eventId: v.optional(v.id("emergencyEvents")),
    kind: kindV,
    results: v.array(v.object({ contactId: v.id("alertContacts"), channel: channelV, ok: v.boolean(), error: v.optional(v.string()) })),
  },
  handler: async (ctx, args) => {
    const at = Date.now();
    for (const r of args.results) {
      await ctx.db.insert("alertDeliveries", {
        deviceId: args.deviceId,
        eventId: args.eventId,
        contactId: r.contactId,
        channel: r.channel,
        kind: args.kind,
        ok: r.ok,
        error: r.error?.slice(0, 300),
        at,
      });
    }
    return null;
  },
});

/** What the confirmation email needs. Null if the contact is gone or already confirmed. */
export const pendingEmail = internalQuery({
  args: { contactId: v.id("alertContacts") },
  handler: async (ctx, args): Promise<PendingEmail> => {
    const c = await ctx.db.get(args.contactId);
    if (!c || c.status !== "pending" || !c.email) return null;
    const device = await ctx.db.get(c.deviceId);
    return { email: c.email, name: c.name ?? null, deviceName: device?.displayName ?? "SafeRide device" };
  },
});

/** Remember how the confirmation email went, so the owner sees a failure and can resend. */
export const recordConfirmation = internalMutation({
  args: { contactId: v.id("alertContacts"), ok: v.boolean(), error: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const c = await ctx.db.get(args.contactId);
    if (!c || c.status !== "pending") return null;
    await ctx.db.patch(c._id, {
      confirmSentAt: Date.now(),
      confirmError: args.ok ? undefined : (args.error ?? "The confirmation email could not be sent.").slice(0, 300),
    });
    return null;
  },
});

/** Activate the pending contact a link code belongs to. */
async function activate(ctx: MutationCtx, codeHash: string, channel: "email" | "telegram") {
  const c = await ctx.db.query("alertContacts").withIndex("by_link_hash", (q) => q.eq("linkHash", codeHash)).unique();
  if (!c || c.channel !== channel || c.status !== "pending" || (c.linkExpiresAt ?? 0) < Date.now()) return null;
  return c;
}

export const confirmEmail = internalMutation({
  args: { codeHash: v.string() },
  handler: async (ctx, args) => {
    const c = await activate(ctx, args.codeHash, "email");
    if (!c) return { ok: false as const };
    await ctx.db.patch(c._id, {
      status: "active",
      linkHash: undefined,
      linkExpiresAt: undefined,
      confirmError: undefined,
      confirmedAt: Date.now(),
    });
    const device = await ctx.db.get(c.deviceId);
    return { ok: true as const, deviceName: device?.displayName ?? "SafeRide device" };
  },
});

export const linkTelegram = internalMutation({
  args: { codeHash: v.string(), chatId: v.string() },
  handler: async (ctx, args) => {
    const c = await activate(ctx, args.codeHash, "telegram");
    if (!c) return { ok: false as const };
    const device = await ctx.db.get(c.deviceId);
    const deviceName = device?.displayName ?? "SafeRide device";
    // The same chat already gets this device's alerts: drop the duplicate invitation.
    const dup = (await ctx.db.query("alertContacts").withIndex("by_telegram_chat", (q) => q.eq("telegramChatId", args.chatId)).collect())
      .find((x) => x.deviceId === c.deviceId && x.status === "active");
    if (dup) {
      await ctx.db.delete(c._id);
      return { ok: true as const, deviceName };
    }
    await ctx.db.patch(c._id, {
      status: "active",
      telegramChatId: args.chatId,
      linkHash: undefined,
      linkExpiresAt: undefined,
      confirmedAt: Date.now(),
    });
    return { ok: true as const, deviceName };
  },
});

/** Remove the contact an unsubscribe token belongs to. */
export const unsubscribe = internalMutation({
  args: { token: v.string() },
  handler: async (ctx, args) => {
    const c = await ctx.db.query("alertContacts").withIndex("by_unsubscribe", (q) => q.eq("unsubscribeToken", args.token)).unique();
    if (!c) return { ok: false as const };
    await ctx.db.delete(c._id);
    return { ok: true as const };
  },
});

/** A Telegram chat sent /stop: remove it from every device's contacts. */
export const stopTelegram = internalMutation({
  args: { chatId: v.string() },
  handler: async (ctx, args) => {
    const rows = await ctx.db.query("alertContacts").withIndex("by_telegram_chat", (q) => q.eq("telegramChatId", args.chatId)).collect();
    for (const c of rows) await ctx.db.delete(c._id);
    return { removed: rows.length };
  },
});
