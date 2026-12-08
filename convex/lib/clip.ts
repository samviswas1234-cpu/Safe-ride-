// Crash clips: the ESP32-CAM uploads the 30 s video segment it was recording when the UNO
// reported a crash, straight into Convex file storage. Three steps, all with the device token:
//
//   1. POST /device/clip-url {boot, id}               -> an upload URL for that crash
//   2. POST <upload URL> (the AVI file)               -> {storageId}   (Convex file storage)
//   3. POST /device/clip {boot, id, storage_id, ...}  -> the file is attached to the crash
//
// Only the owner can watch a clip (events.clipUrl). Clips are deleted after CLIP_RETENTION_MS
// (crons.pruneClips), when the device is released (crons.purgeDevice), and uploads that were
// never attached are swept up (crons.pruneOrphanClips).
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { fail } from "./device";
import { Invalid, MAX_EVENT_ID } from "./validate";

const DAY_MS = 864e5;
/** Clips are kept this long after upload. */
export const CLIP_RETENTION_MS = 30 * DAY_MS;
/** A clip can still be uploaded this long after its crash (the hotspot may be off for days). */
export const CLIP_MAX_EVENT_AGE_MS = 7 * DAY_MS;
/** A 30 s VGA MJPEG segment is about 9 MB; anything far larger is not a clip. */
export const CLIP_MAX_BYTES = 20 * 1024 * 1024;
/** A device may ask for an upload URL for the same crash at most this often. */
export const MIN_CLIP_URL_INTERVAL_MS = 10_000;
/** An upload that was never attached to a crash is deleted after this long. */
export const ORPHAN_CLIP_AGE_MS = 2 * 3600_000;

export const ERR_NO_CRASH = "No matching crash.";
export const ERR_TOO_OLD = "Crash is too old for a clip.";
export const ERR_HAS_CLIP = "This crash already has a clip.";

function intIn(o: Record<string, unknown>, key: string, max: number): number {
  const v = o[key];
  if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v > max) throw new Invalid(`Invalid ${key}.`);
  return v;
}

function optIntIn(o: Record<string, unknown>, key: string, max: number): number | null {
  return o[key] === undefined || o[key] === null ? null : intIn(o, key, max);
}

function body(b: unknown): Record<string, unknown> {
  if (!b || typeof b !== "object" || Array.isArray(b)) throw new Invalid("Body must be an object.");
  return b as Record<string, unknown>;
}

/** `{boot, id}`: which crash the clip belongs to. Throws Invalid. */
export function parseClipRequest(b: unknown): { boot: number; id: number } {
  const o = body(b);
  return { boot: intIn(o, "boot", MAX_EVENT_ID), id: intIn(o, "id", MAX_EVENT_ID) };
}

/** `{boot, id, storage_id, bytes, seq?, offset_ms?}`: attach an uploaded file. Throws Invalid. */
export function parseClipAttach(b: unknown) {
  const o = body(b);
  const { boot, id } = parseClipRequest(o);
  if (typeof o.storage_id !== "string" || o.storage_id.length === 0 || o.storage_id.length > 64) {
    throw new Invalid("Invalid storage_id.");
  }
  const bytes = intIn(o, "bytes", CLIP_MAX_BYTES);
  if (bytes === 0) throw new Invalid("Invalid bytes.");
  return {
    boot,
    id,
    storageId: o.storage_id,
    bytes,
    offsetMs: optIntIn(o, "offset_ms", 3600_000),
  };
}

/** The device's newest crash with this boot counter and id, or null. */
export async function crashFor(
  ctx: Pick<QueryCtx, "db">,
  deviceId: Id<"devices">,
  boot: number,
  id: number,
): Promise<Doc<"emergencyEvents"> | null> {
  return await ctx.db.query("emergencyEvents")
    .withIndex("by_device_event_created", (q) => q.eq("deviceId", deviceId).eq("deviceEventId", id))
    .order("desc")
    .filter((q) => q.and(q.eq(q.field("eventType"), "crash"), q.eq(q.field("bootId"), boot)))
    .first();
}

/** Step 1: an upload URL for the device's crash (boot, id). */
export async function clipUploadUrl(ctx: MutationCtx, device: Doc<"devices">, raw: unknown) {
  let req: { boot: number; id: number };
  try {
    req = parseClipRequest(raw);
  } catch (e) {
    if (e instanceof Invalid) return fail(e.message);
    throw e;
  }
  const now = Date.now();
  const crash = await crashFor(ctx, device._id, req.boot, req.id);
  if (!crash) return fail(ERR_NO_CRASH);
  if (now - crash.createdAt > CLIP_MAX_EVENT_AGE_MS) return fail(ERR_TOO_OLD);
  if (crash.clipStorageId !== undefined) return fail(ERR_HAS_CLIP);
  if (crash.clipRequestedAt !== undefined && now - crash.clipRequestedAt < MIN_CLIP_URL_INTERVAL_MS) {
    return fail("Too many requests.");
  }
  await ctx.db.patch(crash._id, { clipRequestedAt: now });
  return { success: true as const, upload_url: await ctx.storage.generateUploadUrl() };
}

/** Step 3: attach the uploaded file to the crash, after checking it is the file that was sent. */
export async function clipAttach(ctx: MutationCtx, device: Doc<"devices">, raw: unknown) {
  let req: ReturnType<typeof parseClipAttach>;
  try {
    req = parseClipAttach(raw);
  } catch (e) {
    if (e instanceof Invalid) return fail(e.message);
    throw e;
  }
  const storageId = ctx.db.system.normalizeId("_storage", req.storageId);
  if (!storageId) return fail("Invalid storage_id.");
  const file = await ctx.db.system.get(storageId);
  if (!file) return fail("Upload not found.");

  const crash = await crashFor(ctx, device._id, req.boot, req.id);
  // The reply to an earlier attach got lost and the device retried: already done.
  if (crash && crash.clipStorageId === storageId) {
    return { success: true as const, event_id: crash._id as string, duplicate: true as const };
  }
  // A file that is already some crash's clip must never be moved or deleted from here.
  const owner = await ctx.db.query("emergencyEvents").withIndex("by_clip", (q) => q.eq("clipStorageId", storageId)).first();
  if (owner) return fail("Upload not found.");

  let error: string | null = null;
  if (!crash) error = ERR_NO_CRASH;
  else if (crash.clipStorageId !== undefined) error = ERR_HAS_CLIP;
  else if (crash.clipRequestedAt === undefined) error = "No upload was started for this crash.";
  else if (file.size > CLIP_MAX_BYTES) error = "Clip is too large.";
  else if (file.size !== req.bytes) error = "Clip size does not match.";
  if (error !== null || !crash) {
    // Nothing else can use this upload: remove it now rather than wait for the orphan sweep.
    await ctx.storage.delete(storageId);
    return fail(error ?? ERR_NO_CRASH);
  }
  await ctx.db.patch(crash._id, {
    clipStorageId: storageId,
    clipBytes: file.size,
    clipUploadedAt: Date.now(),
    clipOffsetMs: req.offsetMs ?? undefined,
  });
  return { success: true as const, event_id: crash._id as string };
}

/** Delete an event's clip file and clear its clip fields (the event itself stays). */
export async function removeClip(ctx: MutationCtx, event: Doc<"emergencyEvents">): Promise<void> {
  if (event.clipStorageId !== undefined) {
    if (await ctx.db.system.get(event.clipStorageId)) await ctx.storage.delete(event.clipStorageId);
  }
  await ctx.db.patch(event._id, {
    clipStorageId: undefined,
    clipBytes: undefined,
    clipUploadedAt: undefined,
    clipOffsetMs: undefined,
  });
}
