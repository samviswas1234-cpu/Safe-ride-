// Fixtures shared by the *.test.ts files. Type-only imports, so it is safe to bundle.
import type { TestConvex } from "convex-test";
import type { Doc, Id } from "./_generated/dataModel";
import type schema from "./schema";

export type T = TestConvex<typeof schema>;
/** What `t.withIdentity(...)` returns: can call functions, but is not the root. */
export type TI = ReturnType<T["withIdentity"]>;

export const DAY = 864e5;
export const CODE = "0123456789abcdef0123456789abcdef";
export const GPS = {
  device: "SafeRide-ESP32", fw: "1.0.0", type: "gps", fix: true,
  lat: 8.7642, lon: 78.1348, speed_kmph: 0.8, satellites: 7, hdop: 1.2, age_ms: 450,
};
export const HEAD = { device: "SafeRide-ESP32", fw: "1.2.0", type: "event" };
export const CRASH = {
  ...HEAD, event: "crash", id: 3, source: "gps_decel",
  speed_before: 62.5, speed_after: 1.2, peak_g: null, lat: 8.7642, lon: 78.1348,
};
export const CANCEL = { ...HEAD, event: "crash_cancelled", id: 3 };

/** What a client sends over the wire: `undefined` fields are dropped. */
export const wire = <X>(x: X): X => (x === undefined ? x : JSON.parse(JSON.stringify(x)));

/** Insert a device (default: active, unowned, history off). */
export function seedDevice(t: T, over: Partial<Doc<"devices">> = {}): Promise<Id<"devices">> {
  return t.run((ctx) =>
    ctx.db.insert("devices", {
      deviceCode: "SR-DEMO-001",
      displayName: "SafeRide classroom prototype",
      isActive: true,
      storeHistory: false,
      historyRetentionDays: 7,
      createdAt: Date.now(),
      ...over,
    })
  );
}

/** Insert a pairing code row for a device. */
export function seedCode(t: T, deviceId: Id<"devices">, codeHash: string, over: Partial<Doc<"claimCodes">> = {}) {
  return t.run((ctx) =>
    ctx.db.insert("claimCodes", { deviceId, codeHash, expiresAt: Date.now() + 7 * DAY, createdAt: Date.now(), ...over })
  );
}

/** A valid id for a device that no longer exists. */
export async function deletedDeviceId(t: T): Promise<Id<"devices">> {
  const id = await seedDevice(t, { deviceCode: "SR-GONE" });
  await t.run((ctx) => ctx.db.delete(id));
  return id;
}
