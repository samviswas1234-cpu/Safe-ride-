import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

// Owners are Clerk user ids (identity.subject). All timestamps are ms since the epoch.
export const eventType = v.union(
  v.literal("manual_test"),
  v.literal("sos"),
  v.literal("impact_test"),
  v.literal("crash"),
);
export const eventStatus = v.union(
  v.literal("test"),
  v.literal("confirmed"),
  v.literal("cancelled"),
  v.literal("detected"),
);
// "app": raised by the owner in the phone app (SOS), not detected by the device.
export const eventSource = v.union(v.literal("gps_decel"), v.literal("impact"), v.literal("simulated"), v.literal("app"));

export default defineSchema({
  devices: defineTable({
    deviceCode: v.string(),
    displayName: v.string(),
    ownerId: v.optional(v.string()),
    isActive: v.boolean(),
    firmwareVersion: v.optional(v.string()),
    claimedAt: v.optional(v.number()),
    storeHistory: v.boolean(),
    historyRetentionDays: v.number(),
    createdAt: v.number(),
    legacyId: v.optional(v.string()),
    // When the owner last sent a test crash alert (rate limit).
    lastTestAlertAt: v.optional(v.number()),
    // Open challenge for the Bluetooth link check (see lib/link.ts): single use, short-lived.
    linkNonce: v.optional(v.string()),
    linkNonceExpiresAt: v.optional(v.number()),
  })
    .index("by_code", ["deviceCode"])
    .index("by_owner", ["ownerId"])
    .index("by_legacy_id", ["legacyId"]),

  // Latest state only: one row per device, overwritten on every telemetry line.
  deviceStatus: defineTable({
    deviceId: v.id("devices"),
    fix: v.boolean(),
    latitude: v.optional(v.number()),
    longitude: v.optional(v.number()),
    speedKmph: v.optional(v.number()),
    satellites: v.optional(v.number()),
    hdop: v.optional(v.number()),
    fixAgeMs: v.optional(v.number()),
    firmwareVersion: v.optional(v.string()),
    receivedAt: v.number(),
    // Health of the ESP32-CAM, from POST /device/health (all optional: older boards never send it).
    camState: v.optional(v.union(v.literal("ok"), v.literal("error"))),
    sdState: v.optional(v.union(v.literal("ok"), v.literal("missing"), v.literal("full"), v.literal("write_error"))),
    sdFreeMb: v.optional(v.number()),
    lastSegmentAgoS: v.optional(v.number()),
    unoLink: v.optional(v.boolean()),
    camFw: v.optional(v.string()),
    healthAt: v.optional(v.number()),
  }).index("by_device", ["deviceId"]),

  // History, written only when devices.storeHistory is true.
  gpsReadings: defineTable({
    deviceId: v.id("devices"),
    latitude: v.number(),
    longitude: v.number(),
    speedKmph: v.optional(v.number()),
    satellites: v.optional(v.number()),
    hdop: v.optional(v.number()),
    fixAgeMs: v.optional(v.number()),
    recordedAt: v.number(),
  }).index("by_device_recorded", ["deviceId", "recordedAt"]),

  emergencyEvents: defineTable({
    deviceId: v.id("devices"),
    eventType,
    eventStatus,
    source: v.optional(eventSource),
    deviceEventId: v.optional(v.number()),
    latitude: v.optional(v.number()),
    longitude: v.optional(v.number()),
    speedBefore: v.optional(v.number()),
    speedAfter: v.optional(v.number()),
    peakG: v.optional(v.number()),
    cancelledAt: v.optional(v.number()),
    // Set on real crashes that were queued for an alert; the per-device alert cap counts these
    // (lib/report.ts), so crashes that were stored but not alerted do not use it up.
    alertScheduled: v.optional(v.boolean()),
    // Boot counter of the device (UNO 1.3.0+). With deviceEventId it names one crash uniquely,
    // so a repeat that arrives by a second path is recognised without comparing readings.
    bootId: v.optional(v.number()),
    // How old the reported position was at the crash, and when the crash happened (GPS time).
    positionAgeMs: v.optional(v.number()),
    deviceTime: v.optional(v.number()),
    // The owner marked the event as handled (events.acknowledge).
    acknowledgedAt: v.optional(v.number()),
    // Crash clip in Convex file storage (ESP32-CAM upload; see deviceApi.ts and crons.pruneClips).
    clipRequestedAt: v.optional(v.number()),
    clipStorageId: v.optional(v.id("_storage")),
    clipBytes: v.optional(v.number()),
    clipUploadedAt: v.optional(v.number()),
    clipOffsetMs: v.optional(v.number()),
    createdAt: v.number(),
    legacyId: v.optional(v.string()),
  })
    .index("by_device_event_created", ["deviceId", "deviceEventId", "createdAt"])
    .index("by_device_created", ["deviceId", "createdAt"])
    .index("by_clip", ["clipStorageId"])
    .index("by_clip_uploaded", ["clipUploadedAt"]),

  // Pairing codes: only the SHA-256 hash is stored.
  claimCodes: defineTable({
    deviceId: v.id("devices"),
    codeHash: v.string(),
    expiresAt: v.number(),
    usedAt: v.optional(v.number()),
    createdAt: v.number(),
  })
    .index("by_hash", ["codeHash"])
    .index("by_device", ["deviceId"]),

  // Upload tokens for devices that post to the HTTP endpoints (ESP32). Only the SHA-256
  // hash is stored; the raw token is shown once when issued. One live token per device.
  deviceTokens: defineTable({
    deviceId: v.id("devices"),
    tokenHash: v.string(),
    createdAt: v.number(),
    revokedAt: v.optional(v.number()),
  })
    .index("by_hash", ["tokenHash"])
    .index("by_device", ["deviceId"]),

  // Emergency contacts that get crash alerts. A contact must opt in first: by confirming an
  // email link, or by opening the Telegram bot link. Pending rows carry the link's hash.
  alertContacts: defineTable({
    deviceId: v.id("devices"),
    channel: v.union(v.literal("email"), v.literal("telegram")),
    name: v.optional(v.string()),
    email: v.optional(v.string()),
    telegramChatId: v.optional(v.string()),
    status: v.union(v.literal("pending"), v.literal("active")),
    linkHash: v.optional(v.string()),
    linkExpiresAt: v.optional(v.number()),
    // In every email alert; it can only remove this one contact.
    unsubscribeToken: v.string(),
    createdAt: v.number(),
    confirmedAt: v.optional(v.number()),
    // Result of the last confirmation email (alertsSend.sendEmailConfirmation), so the owner can
    // see a failed send and resend it. confirmError is unset after a successful send.
    confirmSentAt: v.optional(v.number()),
    confirmError: v.optional(v.string()),
  })
    .index("by_device", ["deviceId"])
    .index("by_link_hash", ["linkHash"])
    .index("by_unsubscribe", ["unsubscribeToken"])
    .index("by_telegram_chat", ["telegramChatId"]),

  // Contact invitations sent, for rate limiting (pruned after a day).
  alertInvites: defineTable({ ownerId: v.string(), at: v.number() }).index("by_owner_time", ["ownerId", "at"]),

  // One row per alert message attempted, so the owner can see what went out.
  alertDeliveries: defineTable({
    deviceId: v.id("devices"),
    eventId: v.optional(v.id("emergencyEvents")),
    contactId: v.id("alertContacts"),
    channel: v.union(v.literal("email"), v.literal("telegram")),
    kind: v.union(v.literal("crash"), v.literal("cancelled"), v.literal("test"), v.literal("sos")),
    ok: v.boolean(),
    error: v.optional(v.string()),
    at: v.number(),
  })
    .index("by_event", ["eventId"])
    .index("by_device_at", ["deviceId", "at"]),

  // The owner's emergency medical profile. It belongs to the account, not to a device, so it
  // survives releasing or replacing a device. Included in crash and SOS alerts only.
  riderProfiles: defineTable({
    ownerId: v.string(),
    fullName: v.optional(v.string()),
    bloodGroup: v.optional(v.string()),
    allergies: v.optional(v.string()),
    conditions: v.optional(v.string()),
    medications: v.optional(v.string()),
    emergencyNotes: v.optional(v.string()),
    dateOfBirth: v.optional(v.string()),
    updatedAt: v.number(),
  }).index("by_owner", ["ownerId"]),

  // Failed pairing attempts, for rate limiting.
  pairingAttempts: defineTable({ ownerId: v.string(), attemptedAt: v.number() }).index("by_owner_time", [
    "ownerId",
    "attemptedAt",
  ]),

  // Staging area for the one-off Supabase import (see migrations.ts).
  legacyImport: defineTable({
    kind: v.union(
      v.literal("device"),
      v.literal("status"),
      v.literal("reading"),
      v.literal("event"),
      v.literal("claimCode"),
    ),
    legacyId: v.string(),
    row: v.any(),
  }).index("by_kind", ["kind"]),
});
