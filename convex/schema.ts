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
export const eventSource = v.union(v.literal("gps_decel"), v.literal("impact"), v.literal("simulated"));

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
    createdAt: v.number(),
    legacyId: v.optional(v.string()),
  })
    .index("by_device_event_created", ["deviceId", "deviceEventId", "createdAt"])
    .index("by_device_created", ["deviceId", "createdAt"]),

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
